import * as fs from "fs/promises";
import * as path from "path";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { SecurityManager } from "../../security.js";
import { CHARACTER_LIMIT, IMAGE_SIZE_LIMIT, FILE_SNIFF_SIZE, IMAGE_EXTENSIONS, sniffImageMime, isBinaryFile } from "../../constants.js";
import { enqueueFileWrite, atomicWriteFile } from "../../utils/file-write-queue.js";
import { readDirectoryPage, readTextPage } from "./tool-pages.js";
import type { FileCore } from "./file-core.js";

const _meta = { "cc.qqxing/workspace": 1 };
const DIRECTORY_PAGE_LIMIT = 1_000;

export function registerFileTools(server: McpServer, security: SecurityManager, core?: FileCore) {
  const validateRead = async (filePath: string) => {
    const full = security.resolveAndValidatePath(filePath);
    return core ? core.validateToolPath(full) : full;
  };
  const controlledWrite = <T>(full: string, task: () => Promise<T>, missingParents = false) =>
    enqueueFileWrite(full, () => core ? core.toolWrite(full, task, missingParents) : task());
  const pathDescription = security.mode === "container"
    ? "Path relative to the workspace, or an absolute path in the container."
    : "Path relative to the workspace, or an absolute path within the allowed directories.";
  // read_file
  server.registerTool(
    "read_file",
    {
      _meta,
      description:
        "Read text or an image, or list a directory (path \".\" for the workspace). " +
        `Text and directory pages are capped at ${CHARACTER_LIMIT} UTF-16 units. ` +
        "Only unfinished text ends with [Page]: pass its fields with the same path. " +
        "Directories always end with [Page]: if hasMore, use the returned offset.",
      inputSchema: z.object({
        path: z.string().describe(pathDescription),
        maxChars: z.number().int().positive().max(CHARACTER_LIMIT).optional().describe("Maximum UTF-16 units of text. A continuation footer may shorten a full page."),
        startLine: z.number().int().positive().optional().describe("1-based line number to start reading from."),
        startColumn: z.number().int().positive().optional().describe("1-based UTF-16 column on startLine (default 1). Line length + 1 resumes just before the newline."),
        endLine: z.number().int().positive().optional().describe("1-based line number to end reading at (inclusive)."),
        limit: z.number().int().positive().max(DIRECTORY_PAGE_LIMIT).optional().describe(`Maximum directory entries per page (default ${DIRECTORY_PAGE_LIMIT}).`),
        offset: z.number().int().nonnegative().optional().describe("Number of directory entries to skip (default 0)."),
      }).strict(),
    },
    async ({ path: filePath, limit = DIRECTORY_PAGE_LIMIT, offset = 0, ...options }) => {
      try {
        const validatedPath = await validateRead(filePath);
        const fileStat = await fs.stat(validatedPath);
        if (fileStat.isDirectory()) {
          const text = await readDirectoryPage(validatedPath, offset, limit);
          return { content: [{ type: "text", text }] };
        }

        // Only the bytes can identify an image. A misleading extension must not
        // turn a download error page into either an image or a text result.
        const ext = path.extname(validatedPath).toLowerCase();
        const sample = Buffer.alloc(FILE_SNIFF_SIZE);
        const fd = await fs.open(validatedPath, "r");
        let sampleBytes: Buffer;
        try {
          const { bytesRead } = await fd.read(sample, 0, FILE_SNIFF_SIZE, 0);
          sampleBytes = sample.subarray(0, bytesRead);
        } finally {
          await fd.close();
        }

        if (sniffImageMime(sampleBytes) || IMAGE_EXTENSIONS.has(ext)) {
          // --- Image path: return as ImageContent, ignore startLine/endLine ---
          if (fileStat.size > IMAGE_SIZE_LIMIT) {
            return {
              content: [{ type: "text", text: `Error: Image file is too large (${(fileStat.size / 1024 / 1024).toFixed(1)}MB). Maximum allowed size is ${IMAGE_SIZE_LIMIT / 1024 / 1024}MB.` }],
              isError: true,
            };
          }

          const imageBuffer = await fs.readFile(validatedPath);
          // Validate the actual returned bytes, not just the earlier sample.
          const mime = sniffImageMime(imageBuffer);
          if (imageBuffer.length > IMAGE_SIZE_LIMIT) throw new Error("Image grew beyond the size limit during read.");
          if (!mime) {
            return {
              content: [{ type: "text", text: `Error: Invalid image header: ${filePath}. Check the file content or obtain a new image.` }],
              isError: true,
            };
          }
          const base64Data = imageBuffer.toString("base64");

          return {
            content: [
              {
                type: "image" as const,
                data: base64Data,
                mimeType: mime,
              },
              {
                type: "text" as const,
                text: `Image file: ${filePath} (${imageBuffer.length} bytes, ${mime})`,
              },
            ],
          };
        }

        // --- Binary file detection: reject non-text files ---
        if (isBinaryFile(validatedPath, sampleBytes)) {
          return {
            content: [{ type: "text", text: `Error: Cannot read binary file: ${filePath}. This file type is not supported for text reading.` }],
            isError: true,
          };
        }

        const text = await readTextPage(validatedPath, options);
        return { content: [{ type: "text", text }] };
      } catch (error: any) {
        return {
          content: [{ type: "text", text: `Error reading file: ${error.message}` }],
          isError: true,
        };
      }
    }
  );

  // edit_file_by_replace
  server.registerTool(
    "edit_file_by_replace",
    {
      _meta,
      description: "Replace a specific block of text in a file with new content. Use this for precise edits.",
      inputSchema: z.object({
        path: z.string().describe(pathDescription),
        oldText: z.string().describe("The exact text block to be replaced. Be as specific as possible to avoid wrong matches."),
        newText: z.string().describe("The new text content to replace with."),
      }).strict(),
    },
    async ({ path: filePath, oldText: originalOldText, newText }) => {
      try {
        const validatedPath = security.resolveAndValidatePath(filePath);

        // Serialize the whole read-modify-write cycle per file: concurrent
        // edits must not read-then-overwrite each other (see file-write-queue).
        return await controlledWrite(validatedPath, async () => {
          const content = await fs.readFile(validatedPath, "utf-8");

          let oldText = originalOldText;
          let index = content.indexOf(oldText);

          // If exact match fails, try fuzzy matching (ignoring whitespace differences)
          if (index === -1) {
            const escapedOld = originalOldText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            // Replace whitespace sequences with \s+ to match any whitespace
            const fuzzyRegex = new RegExp(escapedOld.replace(/\s+/g, '\\s+'), 'g');
            const matches = [...content.matchAll(fuzzyRegex)];

            if (matches.length === 1) {
               index = matches[0].index!;
               oldText = matches[0][0]; // Use the actual matched text for replacement
            } else if (matches.length > 1) {
               return {
                 content: [{ type: "text", text: `Error: Multiple fuzzy matches found for the provided text. Please provide more context to uniquely identify the block.` }],
                 isError: true,
               };
            }
          }

          if (index === -1) {
            return {
              content: [{ type: "text", text: `Error: Could not find the text block to replace in ${filePath}. Ensure the text matches exactly (including whitespace) or provide more surrounding context.` }],
              isError: true,
            };
          }

          const updatedContent = content.slice(0, index) + newText + content.slice(index + oldText.length);
          await atomicWriteFile(validatedPath, updatedContent);

          return {
            content: [{ type: "text", text: `Successfully updated ${filePath}` }],
          };
        });
      } catch (error: any) {
        return {
          content: [{ type: "text", text: `Error editing file: ${error.message}` }],
          isError: true,
        };
      }
    }
  );

  // write_file
  server.registerTool(
    "write_file",
    {
      _meta,
      description: "Write or overwrite a file.",
      inputSchema: z.object({
        path: z.string().describe(pathDescription),
        content: z.string().describe("Content to write into the file."),
      }).strict(),
    },
    async ({ path: filePath, content }) => {
      try {
        const validatedPath = security.resolveAndValidatePath(filePath);
        await controlledWrite(validatedPath, async () => {
          await fs.mkdir(path.dirname(validatedPath), { recursive: true });
          await atomicWriteFile(validatedPath, content);
        }, true);

        return {
          content: [{ type: "text", text: `Successfully wrote file: ${filePath}` }],
        };
      } catch (error: any) {
        return {
          content: [{ type: "text", text: `Error writing file: ${error.message}` }],
          isError: true,
        };
      }
    }
  );
}

import * as fs from "fs/promises";
import * as path from "path";
import { spawn } from "child_process";
import { once } from "events";
import * as readline from "readline";
import { createReadStream } from "fs";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { SecurityManager } from "../../security.js";
import { CHARACTER_LIMIT, SEARCH_MAX_COLUMNS, SEARCH_MAX_MATCHES, LIST_MAX_ENTRIES, IMAGE_SIZE_LIMIT, FILE_SNIFF_SIZE, IMAGE_EXTENSIONS, sniffImageMime, isBinaryFile } from "../../constants.js";
import { ensureRipgrep } from "../../utils/tool-utils.js";
import { enqueueFileWrite, atomicWriteFile } from "../../utils/file-write-queue.js";

import { readTextPage, ResultPage } from "./tool-pages.js";
import type { FileCore } from "./file-core.js";

const offsetSchema = z.number().int().nonnegative().optional().describe(
  "0-based number of results to skip. Use the returned offset and keep all other arguments unchanged."
);

// Stable order for offset pagination, independent of filesystem enumeration order.
async function entriesInOrder(directory: string) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  return entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

// rg -0 emits path\0 for files and path\0line:byte-column:context\n for matches.
// Keep just a window around the match, even when a line spans many chunks.
async function searchWithRg(rg: string, args: string[], baseDir: string, pathsOnly: boolean, page: ResultPage, empty: string) {
  const child = spawn(rg, args, { cwd: baseDir, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  const closed = once(child, "close").then(([code]) => code, () => -1);
  const window = (SEARCH_MAX_COLUMNS + 1) * 3; // at most 3 UTF-8 bytes per UTF-16 unit, plus a boundary margin
  let file = "";
  let line = "";
  let match = -1;
  let bytes = 0;
  let parts: Buffer[] = [];
  let found = false;
  try {
    for await (const chunk of child.stdout) {
      let pos = 0;
      while (pos < chunk.length) {
        const delimiter = !file ? 0 : match < 0 ? 58 : 10;
        const index = chunk.indexOf(delimiter, pos);
        const end = index < 0 ? chunk.length : index;
        if (match < 0) {
          parts.push(chunk.subarray(pos, end));
        } else {
          const from = Math.max(pos, pos + match - window - bytes);
          const to = Math.min(end, pos + match + window - bytes);
          if (to > from) parts.push(chunk.subarray(from, to));
          bytes += end - pos;
        }
        if (index < 0) break;
        pos = end + 1;
        const field = parts.length === 1 ? parts[0] : Buffer.concat(parts);
        parts = [];
        if (!file) {
          file = path.normalize(field.toString()).replace(/\\/g, '/');
          if (!pathsOnly) continue;
        } else if (!line) {
          line = field.toString();
          continue;
        } else if (match < 0) {
          match = Number(field) - 1;
          continue;
        }
        found = true;
        const accepted = pathsOnly
          ? page.add(file)
          : page.addMatch(file, line, field.toString(), field.toString("utf8", 0, Math.min(match, window)).length);
        if (!accepted) return page.render(empty);
        file = line = "";
        match = -1;
        bytes = 0;
      }
    }
    const code = await closed;
    if (code === 0 || code === 1) return page.render(empty);
    if (found) return page.render(empty, "\n... [ripgrep failed; results may be incomplete.]");
    return undefined;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}

/**
 * Registers file-related tools using the latest registerTool API.
 */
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
      description:
        "Read the content of a file. " +
        `Use maxChars for up to ${CHARACTER_LIMIT} UTF-16 units. Only unfinished text ends with a [Page] line: pass its fields with the same path. ` +
        "This tool can read image files and return them for visual analysis.",
      inputSchema: z.object({
        path: z.string().describe(pathDescription),
        maxChars: z.number().int().positive().max(CHARACTER_LIMIT).optional().describe("Maximum UTF-16 units of text. A continuation footer may shorten a full page. Ignored for images."),
        startLine: z.number().int().positive().optional().describe("1-based line number to start reading from."),
        startColumn: z.number().int().positive().optional().describe("1-based UTF-16 column on startLine (default 1). Line length + 1 resumes just before the newline."),
        endLine: z.number().int().positive().optional().describe("1-based line number to end reading at (inclusive)."),
      }).strict(),
    },
    async ({ path: filePath, ...options }) => {
      try {
        const validatedPath = await validateRead(filePath);

        // Only the bytes can identify an image. A misleading extension must not
        // turn a download error page into either an image or a text result.
        const ext = path.extname(validatedPath).toLowerCase();
        const fileStat = await fs.stat(validatedPath);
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

  // delete_file
  server.registerTool(
    "delete_file",
    {
      description: "Delete a file.",
      inputSchema: z.object({
        path: z.string().describe(pathDescription),
      }).strict(),
    },
    async ({ path: filePath }) => {
      try {
        const validatedPath = security.resolveAndValidatePath(filePath);
        // Queue with writes to the same path so a delete cannot interleave
        // with an in-flight read-modify-write.
        await controlledWrite(validatedPath, async () => {
          await fs.unlink(validatedPath);
        });

        return {
          content: [{ type: "text", text: `Successfully deleted file: ${filePath}` }],
        };
      } catch (error: any) {
        return {
          content: [{ type: "text", text: `Error deleting file: ${error.message}` }],
          isError: true,
        };
      }
    }
  );

  // list_dir
  server.registerTool(
    "list_dir",
    {
      description: `List files and directories. Set limit (up to ${LIST_MAX_ENTRIES} entries, ${CHARACTER_LIMIT} UTF-16 units). If hasMore, use the returned offset.`,
      inputSchema: z.object({
        path: z.string().default(".").describe(`${pathDescription} Defaults to the workspace root.`),
        offset: offsetSchema,
        limit: z.number().int().positive().max(LIST_MAX_ENTRIES).optional().describe("Maximum entries on this page."),
      }).strict(),
    },
    async ({ path: dirPath, offset = 0, limit = LIST_MAX_ENTRIES }) => {
      try {
        const validatedPath = await validateRead(dirPath);
        const page = new ResultPage(offset, limit);
        for (const entry of await entriesInOrder(validatedPath)) {
          if (!page.add(`${entry.isDirectory() ? "[DIR]" : "[FILE]"} ${entry.name}`)) break;
        }
        return { content: [{ type: "text", text: page.render("(Directory is empty)") }] };
      } catch (error: any) {
        return {
          content: [{ type: "text", text: `Error listing directory: ${error.message}` }],
          isError: true,
        };
      }
    }
  );

  // search_workspace
  server.registerTool(
    "search_workspace",
    {
      description: "Search project files by content (regex) or path (glob). " +
        `Set limit (up to ${SEARCH_MAX_MATCHES} results, ${CHARACTER_LIMIT} UTF-16 units). If hasMore, use the returned offset. ` +
        `For context clipped at ${SEARCH_MAX_COLUMNS} units, use read_file with startLine and endLine set to the result line.`,
      inputSchema: z.object({
        offset: offsetSchema,
        limit: z.number().int().positive().max(SEARCH_MAX_MATCHES).optional().describe("Maximum matching lines or paths on this page."),
        search_type: z.enum(["content", "path"]).describe("The type of search to perform."),
        query: z.string().describe("Content: regex. Path: workspace-relative glob (e.g. '**/*.ts' or '.staff/**/*.txt'), not regex."),
        includeGlob: z.string().optional().describe("Workspace-relative file glob for content search, e.g. src/**/*.ts. For path search put the glob in query."),
        excludeGlob: z.string().optional().describe("Glob pattern to exclude from the search (e.g. 'node_modules/**')."),
        caseSensitive: z.boolean().optional().describe("Whether the search should be case-sensitive (default: false, only applies to 'content')."),
        wholeWord: z.boolean().optional().describe("Whether to match whole words only (default: false, only applies to 'content')."),
        noIgnore: z.boolean().optional().describe("Hidden paths are included. Set true to bypass ripgrep ignore files (e.g. for ignored .staff files)."),
      }).strict(),
    },
    async ({ search_type, query, includeGlob, excludeGlob, caseSensitive = false, wholeWord = false, noIgnore = false, offset = 0, limit = SEARCH_MAX_MATCHES }) => {
      try {
        const baseDir = security.resolveAndValidatePath(".");
        const rgPath = await ensureRipgrep();
        const empty = "No matches found. Check workspace-relative globs (e.g. **/*.ts)" +
          (rgPath && !noIgnore ? "; for ignored paths try noIgnore:true." : ".");
        if (rgPath) {
          const args = ["--color", "never", "--hidden", "--sort", "path", "--null"];
          if (search_type === "content") {
            args.push("--line-number", "--column", "--no-heading", "--with-filename", "--line-buffered");
            if (!caseSensitive) args.push("--ignore-case");
            if (wholeWord) args.push("--word-regexp");
          } else {
            args.push("--files", "--glob", query);
          }
          if (noIgnore) args.push("--no-ignore");
          args.push("--glob", "!.git/**", "--glob", "!node_modules/**");
          if (includeGlob) args.push("--glob", includeGlob);
          if (excludeGlob) args.push("--glob", `!${excludeGlob}`);
          if (core) args.push("--glob", "!.staff/file-manager/**", "--glob", "!.staff-write-*/**", "--glob", "!.staff-write-*");
          args.push("--");
          if (search_type === "content") args.push(query);
          args.push("."); // Resolve globs and reserved-path exclusions against the workspace, not the host cwd.
          try {
            const text = await searchWithRg(rgPath, args, baseDir, search_type === "path", new ResultPage(offset, limit), empty);
            if (text !== undefined) return { content: [{ type: "text", text }] };
          } catch (error: any) {
            console.error("[staff-mcp] ripgrep failed, falling back to JS:", error.message);
          }
        }

        // JS Fallback
        const page = new ResultPage(offset, limit);
        function globToRegex(glob: string) {
          const escaped = glob.replace(/[.+^${()|[\]\\*?]/g, '\\$&');
          const replaced = escaped.replace(/\\\*\\\*/g, '.*').replace(/\\\*/g, '[^/]*').replace(/\\\?/g, '.');
          return new RegExp(`^${replaced}$`);
        }

        const searchRegex = search_type === "content" ? new RegExp(wholeWord ? `\\b${query}\\b` : query, caseSensitive ? "g" : "gi") : null;
        let includeRegex: RegExp | null = null;
        if (search_type === "path") {
          includeRegex = globToRegex(query);
        } else if (includeGlob) {
          includeRegex = globToRegex(includeGlob);
        }
        const excludeRegex = excludeGlob ? globToRegex(excludeGlob) : null;

        async function searchRecursively(currentDir: string): Promise<boolean> {
          for (const entry of await entriesInOrder(currentDir)) {
            const fullPath = path.join(currentDir, entry.name);
            const relPath = path.relative(baseDir, fullPath).replace(/\\/g, '/');
            if (entry.name === "node_modules" || entry.name === ".git") continue;
            if (core && (relPath === ".staff/file-manager" || entry.name.startsWith(".staff-write-"))) continue;
            if (entry.isDirectory()) {
              if (!await searchRecursively(fullPath)) return false;
              continue;
            }
            if (!entry.isFile() || (includeRegex && !includeRegex.test(relPath)) || excludeRegex?.test(relPath)) continue;
            if (!searchRegex) {
              if (!page.add(relPath)) return false;
              continue;
            }

            const input = createReadStream(fullPath, { encoding: "utf8" });
            try {
              const lines = readline.createInterface({ input, crlfDelay: Infinity });
              let lineNum = 0;
              for await (const line of lines) {
                lineNum++;
                if (line.includes("\0")) break;
                searchRegex.lastIndex = 0;
                const match = searchRegex.exec(line);
                if (match && !page.addMatch(relPath, lineNum, line, match.index)) return false;
              }
            } catch { /* Skip unreadable files. */ }
            finally { input.destroy(); }
          }
          return true;
        }

        await searchRecursively(baseDir);
        const note = rgPath ? "" : "\n\n[System Note: Used JavaScript fallback. ripgrep was not found; background installation requested.]";
        return { content: [{ type: "text", text: page.render(empty, note) }] };
      } catch (error: any) {
        return {
          content: [{ type: "text", text: `Error during search: ${error.message}` }],
          isError: true,
        };
      }
    }
  );

}

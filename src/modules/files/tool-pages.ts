import { createReadStream } from "fs";
import { readdir } from "fs/promises";
import { CHARACTER_LIMIT } from "../../constants.js";

// Decoded UTF-8 chunks never split a pair. Keep slices that way too.
function safeBoundary(text: string, index: number): number {
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff ? index - 1 : index;
}

// Match split(/\r?\n/).join("\n"), including lone CRs and a final empty line.
async function* textChunks(file: string) {
  let pending = "";
  for await (const chunk of createReadStream(file, { encoding: "utf8" })) {
    const text = pending + chunk;
    pending = text.endsWith("\r") ? "\r" : "";
    yield text.slice(0, text.length - pending.length).replaceAll("\r\n", "\n");
  }
  if (pending) yield pending;
}

export async function readTextPage(file: string, {
  startLine, endLine, startColumn, maxChars = CHARACTER_LIMIT,
}: { startLine?: number; endLine?: number; startColumn?: number; maxChars?: number }) {
  const first = startLine ?? 1;
  const firstColumn = startColumn ?? 1;
  if (endLine !== undefined && endLine < first) throw new Error("endLine must be >= startLine.");
  let skip = firstColumn - 1;
  let line = 1;
  let body = "";

  const continuation = (startLine: number, startColumn: number) =>
    `\n[Page] ${JSON.stringify({ startLine, startColumn, endLine })}`;
  const columnError = () => new Error(
    `startColumn ${firstColumn} is out of range on line ${first}. Valid UTF-16 columns: 1-${firstColumn - skip}.`,
  );

  function result() {
    if (body.length <= maxChars) return body;

    // Only non-final pages carry a footer. Never prefix the file text with labels.
    const reserve = continuation(line, firstColumn + body.length).length;
    const cut = safeBoundary(body, Math.min(maxChars, CHARACTER_LIMIT - reserve));
    if (!cut) throw new Error("Increase maxChars to at least 2 to read this character.");
    const removedLines = body.slice(cut).split("\n").length - 1;
    const nextLine = line - removedLines;
    const lf = body.lastIndexOf("\n", cut - 1);
    const nextColumn = lf < 0 ? firstColumn + cut : cut - lf;
    return body.slice(0, cut) + continuation(nextLine, nextColumn);
  }

  // Read at most one extra unit to distinguish an exact fit from overflow.
  for await (const text of textChunks(file)) {
    let pos = 0;
    while (pos < text.length) {
      const lf = text.indexOf("\n", pos);
      const end = lf < 0 ? text.length : lf;
      if (line >= first) {
        if (skip) {
          const advance = Math.min(skip, end - pos);
          pos += advance;
          skip -= advance;
          if (safeBoundary(text, pos) !== pos) throw new Error(`startColumn ${firstColumn} splits a UTF-16 pair on line ${first}. Use ${firstColumn - 1} or ${firstColumn + 1}.`);
          if (skip && lf >= 0) throw columnError();
        }
        body += text.slice(pos, Math.min(end, pos + maxChars + 1 - body.length));
        if (body.length > maxChars) return result();
      }
      if (lf < 0) break;
      if (line === endLine) return result();
      if (line >= first) body += "\n";
      line++;
      if (body.length > maxChars) return result();
      pos = lf + 1;
    }
  }
  if (first > line) throw new Error(`startLine ${first} is out of range. File has ${line} lines (1-${line}).`);
  if (skip) throw columnError();
  return result();
}

export async function readDirectoryPage(directory: string, offset: number, limit: number) {
  const entries = await readdir(directory, { withFileTypes: true });
  // Stable offsets independent of filesystem enumeration order.
  entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const rows = entries.slice(offset, offset + limit).map(entry =>
    `${entry.isDirectory() ? "[DIR]" : "[FILE]"} ${entry.name}`
  );
  const last = '[Page] {"hasMore":false}';
  if (!rows.length) return (offset ? "No more results." : "(Directory is empty)") + "\n" + last;

  // Each row needs a newline. Move whole rows to the next page to fit the footer.
  let length = rows.reduce((total, row) => total + row.length + 1, 0);
  const continuation = () => `[Page] ${JSON.stringify({ hasMore: true, offset: offset + rows.length })}`;
  let note = offset + rows.length < entries.length ? continuation() : last;
  while (length + note.length > CHARACTER_LIMIT) {
    if (rows.length === 1) throw new Error("Result row exceeds the page size.");
    length -= rows.pop()!.length + 1;
    note = continuation();
  }
  return rows.join("\n") + "\n" + note;
}

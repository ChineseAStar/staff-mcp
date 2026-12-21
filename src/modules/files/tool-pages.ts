import { createReadStream } from "fs";
import { CHARACTER_LIMIT, SEARCH_MAX_COLUMNS } from "../../constants.js";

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

// Count complete rendered rows (including separators). Only a real extra row
// triggers a continuation, and it belongs to the next page.
export class ResultPage {
  private readonly rows: string[] = [];
  private length = 0;
  private seen = 0;
  private more = false;
  private clipped = false;

  constructor(private readonly offset: number, private readonly limit: number) {}

  addMatch(file: string, line: string | number, text: string, match: number): boolean {
    const prefix = `${file}:${line} - `;
    const trimmed = text.trim();
    if (trimmed.length <= SEARCH_MAX_COLUMNS) return this.add(prefix + trimmed);

    const center = match - (text.length - text.trimStart().length);
    const start = Math.max(0, Math.min(center - Math.floor(SEARCH_MAX_COLUMNS / 2), trimmed.length - SEARCH_MAX_COLUMNS));
    const end = start + SEARCH_MAX_COLUMNS;
    const left = start > 0 ? "..." : "";
    const right = end < trimmed.length ? "..." : "";
    let from = start + left.length;
    if (safeBoundary(trimmed, from) !== from) from++;
    const snippet = trimmed.slice(from, safeBoundary(trimmed, end - right.length));
    return this.add(prefix + left + snippet + right, true);
  }

  add(row: string, clipped = false): boolean {
    if (this.seen++ < this.offset) return true;
    const length = this.length + (this.rows.length ? 1 : 0) + row.length;
    if (this.rows.length >= this.limit || length > CHARACTER_LIMIT) {
      this.more = true;
      return false;
    }
    this.clipped ||= clipped;
    this.rows.push(row);
    this.length = length;
    return true;
  }

  render(empty: string, suffix = ""): string {
    const last = '\n[Page] {"hasMore":false}';
    if (!this.rows.length) return (this.offset ? "No more results." : empty) + suffix + last;
    if (this.clipped) suffix += "\n... [For clipped lines, use read_file with the shown path and set startLine and endLine to the line number.]";
    let count = this.rows.length;
    let length = this.length + suffix.length;
    const continuation = () => `\n[Page] ${JSON.stringify({ hasMore: true, offset: this.offset + count })}`;
    let note = this.more ? continuation() : last;
    // Move whole rows to the next page rather than clipping a path or cursor.
    while (length + note.length > CHARACTER_LIMIT) {
      if (count === 1) throw new Error("Result row exceeds the page size.");
      length -= this.rows[--count].length + 1;
      note = continuation();
    }
    return this.rows.slice(0, count).join("\n") + suffix + note;
  }
}

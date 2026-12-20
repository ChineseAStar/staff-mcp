import { LOG_MAX_CHARS, LOG_MAX_CHUNKS, RESULT_MAX_CHARS } from './limits.js';

// Offsets are absolute UTF-16 positions, not indices into the rolling buffer.
export class CommandLog {
    private readonly chunks: string[] = [];
    private first = 0;
    private end = 0;

    // A cursor is scoped by the supplied taskId, not a second bearer handle.
    private readonly prefix: string;

    constructor(taskId: string) {
        this.prefix = `${taskId.slice(0, 13)}:`;
    }

    get needsPaging() {
        return this.end - this.first > RESULT_MAX_CHARS;
    }

    get cursor(): string {
        return `${this.prefix}${this.end}`;
    }

    append(text: string): void {
        if (!text) return;
        this.end += text.length;
        this.chunks.push(text);
        while (this.chunks.length > LOG_MAX_CHUNKS) {
            this.first += this.chunks.shift()!.length;
        }
        while (this.end - this.first > LOG_MAX_CHARS) {
            const excess = this.end - this.first - LOG_MAX_CHARS;
            if (excess >= this.chunks[0].length) {
                this.first += this.chunks.shift()!.length;
            } else {
                this.chunks[0] = this.chunks[0].slice(excess);
                this.first += excess;
            }
        }
    }

    offset(cursor?: string): number {
        if (cursor === undefined) return 0;
        const value = cursor.slice(this.prefix.length);
        const offset = Number(value);
        if (
            !cursor.startsWith(this.prefix) ||
            !/^(0|[1-9]\d*)$/.test(value) ||
            !Number.isSafeInteger(offset) ||
            offset > this.end
        ) {
            throw new Error('Invalid command cursor.');
        }
        return offset;
    }

    read(offset: number, tail?: number) {
        const length = this.end - offset;
        if (!length) return { output: '', nextCursor: this.cursor, truncated: false };
        let output = this.chunks.join('').slice(Math.max(0, offset - this.first));
        // Like tail(1), a final newline belongs to the last line.
        if (tail !== undefined && output) {
            let start = output.length - (output.endsWith('\n') ? 1 : 0);
            for (let n = 0; n < tail; n++) {
                start = start > 0 ? output.lastIndexOf('\n', start - 1) : -1;
                if (start < 0) break;
            }
            output = output.slice(start + 1);
        }
        // A tail deliberately skips earlier data. A forward read must never
        // advance over a page which the caller hasn't received yet.
        if (tail !== undefined) output = output.slice(-RESULT_MAX_CHARS);
        let next = this.end - output.length;
        if (/^[\uDC00-\uDFFF]/.test(output)) {
            output = output.slice(1);
            next++;
        }
        output = output.slice(0, RESULT_MAX_CHARS);
        if (/[\uD800-\uDBFF]$/.test(output)) output = output.slice(0, -1);
        next += output.length;
        return {
            output,
            nextCursor: `${this.prefix}${next}`,
            truncated: length > output.length,
            ...(next < this.end && { hasMore: true }),
        };
    }
}

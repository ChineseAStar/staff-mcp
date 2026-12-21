import { LOG_MAX_CHARS, RESULT_MAX_CHARS } from './limits.js';

const LOG_BLOCK_CHARS = 4_096;

// Offsets are absolute UTF-16 positions, not indices into the rolling buffer.
export class CommandLog {
    private readonly chunks: string[] = [];
    private readonly pending: string[] = [];
    private pendingChars = 0;
    private first = 0;
    private end = 0;

    // A cursor is scoped by the supplied taskId, not a second bearer handle.
    private readonly prefix: string;

    constructor(taskId: string) {
        this.prefix = `${taskId.slice(0, 13)}:`;
    }

    get length() {
        return this.end - this.first;
    }

    get counts() {
        return { totalChars: this.end, ...(this.first > 0 && { droppedPrefixChars: this.first }) };
    }

    get cursor(): string {
        return `${this.prefix}${this.end}`;
    }

    append(text: string): void {
        if (!text) return;
        this.end += text.length;
        // Batch tiny writes without making retention depend on pipe fragmentation.
        this.pending.push(text);
        this.pendingChars += text.length;
        if (this.pendingChars >= LOG_BLOCK_CHARS) {
            this.chunks.push(this.pending.join(''));
            this.pending.length = 0;
            this.pendingChars = 0;
        }
        while (this.length > LOG_MAX_CHARS) {
            const excess = this.length - LOG_MAX_CHARS;
            if (excess >= this.chunks[0].length) {
                this.first += this.chunks.shift()!.length;
            } else {
                const cut = excess + Number(/[\uDC00-\uDFFF]/.test(this.chunks[0][excess]));
                this.chunks[0] = this.chunks[0].slice(cut);
                this.first += cut;
            }
        }
    }

    offset(cursor?: string): number {
        if (cursor === undefined) return 0;
        const value = cursor.slice(this.prefix.length);
        const offset = Number(value);
        if (!cursor.startsWith(this.prefix) || !/^(0|[1-9]\d*)$/.test(value)) {
            throw new Error('Invalid cursor format or wrong command. Use nextCursor from this taskId.');
        }
        if (!Number.isSafeInteger(offset) || offset > this.end) {
            throw new Error('Cursor is beyond the current log end. Use the last returned nextCursor.');
        }
        if (offset < this.first) {
            throw new Error(
                `Command cursor expired: ${this.first - offset} UTF-16 units since this cursor were evicted. ` +
                'Retry read_command on the same taskId without cursor to read from the oldest retained text.',
            );
        }
        return offset;
    }

    read(offset: number, tail?: number, maxChars = RESULT_MAX_CHARS) {
        if (offset === this.end) return { ...this.counts, output: '', nextCursor: this.cursor };
        const limit = Math.min(maxChars, RESULT_MAX_CHARS);
        const retained = this.chunks.join('') + this.pending.join('');
        let output = retained.slice(Math.max(0, offset - this.first));
        // Like tail(1), a final newline belongs to the last line.
        if (tail !== undefined && output) {
            let start = output.length - (output.endsWith('\n') ? 1 : 0);
            for (let n = 0; n < tail; n++) {
                start = start > 0 ? output.lastIndexOf('\n', start - 1) : -1;
                if (start < 0) break;
            }
            output = output.slice(start + 1);
        }
        // Only clipping the requested slice counts as truncation. Eviction is
        // reported separately, and selecting the last N lines is intentional.
        const selected = output.length;
        if (tail !== undefined) {
            output = output.slice(-limit);
            if (/^[\uDC00-\uDFFF]/.test(output)) output = output.slice(1);
        } else if (/^[\uDC00-\uDFFF]/.test(output)) {
            throw new Error('Cursor splits a character. Use the returned nextCursor.');
        }
        const start = this.end - output.length;
        output = output.slice(0, limit);
        if (/[\uD800-\uDBFF]$/.test(output)) output = output.slice(0, -1);
        const next = start + output.length;
        return {
            ...this.counts,
            output,
            nextCursor: `${this.prefix}${next}`,
            ...(selected > output.length && { truncated: true }),
            ...(next < this.end && { hasMore: true }),
        };
    }
}

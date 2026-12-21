import { MESSAGE_LIMIT } from '../ControlMessages.js';

export const REVERSE_WS_PROTOCOL = 'mcp-reverse.v1';
const CHUNK = 16 * 1024;
const WINDOW = 4;
export const REVERSE_WS_FRAME_LIMIT = CHUNK + 1;
export const QUEUE_LIMIT = 32 * 1024 * 1024;

/** One FIFO in each direction. WS fragments cannot interleave; these are independent messages. */
export class ReverseWsFrames {
    private queue = Promise.resolve();
    private queued = 0;
    private outstanding = 0;
    private resume?: () => void;
    private chunks: Buffer[] = [];
    private length = 0;
    private timer?: NodeJS.Timeout;
    private stopped = false;

    constructor(
        private readonly write: (frame: Buffer | string) => void,
        private readonly fail: () => void,
    ) {}

    async send(body: string, bytes: number, probe: boolean, buffered: number) {
        if (this.stopped) throw new Error('Reverse transport closed');
        if (buffered + this.queued + bytes > QUEUE_LIMIT) {
            this.fail();
            throw new Error('Reverse control queue exceeded');
        }
        this.queued += bytes;
        try {
            // Only small, read-only liveness messages bypass the ordinary queue.
            if (probe && bytes <= CHUNK) return this.write(body);
            const op = this.queue.then(() => this.sendBody(body, bytes));
            this.queue = op.catch(() => this.fail());
            await op;
        } catch {
            this.fail();
            throw new Error('Reverse control send failed');
        } finally {
            this.queued -= bytes;
        }
    }

    private async sendBody(body: string, bytes: number) {
        if (this.stopped) throw new Error('Reverse transport closed');
        if (bytes <= CHUNK) return this.write(body);
        const data = Buffer.from(body);
        for (let offset = 0; offset < bytes; offset += CHUNK) {
            if (this.outstanding === WINDOW) {
                await new Promise<void>((resolve) => {
                    this.resume = resolve;
                });
                this.resume = undefined;
                if (this.stopped) throw new Error('Reverse transport closed');
            }
            const last = offset + CHUNK >= bytes;
            this.write(
                Buffer.concat([
                    Buffer.from([last ? 1 : 0]),
                    data.subarray(offset, offset + CHUNK),
                ]),
            );
            if (++this.outstanding === 1) this.watchProgress();
        }
    }

    /** Empty binary ACK releases one chunk of credit, not an RPC receipt. */
    receive(frame: Buffer, binary: boolean): Buffer | undefined {
        if (!binary) {
            if (!frame.length || frame.length > CHUNK)
                throw new Error('Invalid reverse text');
            return frame;
        }
        if (!frame.length) {
            if (!this.outstanding) throw new Error('Unexpected reverse ACK');
            this.outstanding--;
            this.watchProgress();
            this.resume?.();
            return;
        }
        const last = frame[0];
        if (
            last > 1 ||
            frame.length < 2 ||
            frame.length > REVERSE_WS_FRAME_LIMIT ||
            (!last && frame.length !== REVERSE_WS_FRAME_LIMIT)
        )
            throw new Error('Invalid reverse chunk');
        this.length += frame.length - 1;
        if (
            this.length > MESSAGE_LIMIT ||
            (!last && this.length === MESSAGE_LIMIT)
        )
            throw new Error('Reverse message too large');
        this.chunks.push(frame.subarray(1));
        this.write(Buffer.alloc(0));
        if (!last) return;
        const body = Buffer.concat(this.chunks, this.length);
        this.chunks = [];
        this.length = 0;
        return body;
    }

    // Keepalives alone must not leave a blocked writer waiting for credit forever.
    private watchProgress() {
        clearTimeout(this.timer);
        if (this.outstanding) this.timer = setTimeout(this.fail, 45000).unref();
    }

    close() {
        this.stopped = true;
        clearTimeout(this.timer);
        this.resume?.();
        this.chunks = [];
    }
}

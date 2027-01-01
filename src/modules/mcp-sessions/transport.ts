import { ChildProcess } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { StdioClientTransport, type StdioServerParameters } from '@modelcontextprotocol/client/stdio';

const STDERR_BYTES = 4096;

// The SDK probes subclasses in place. Never spawn a disposable copy of a user command.
export class InPlaceStdioClientTransport extends StdioClientTransport {
    private readonly closed = Promise.withResolvers<void>();
    private started = false;
    private spawned = false;
    private closing = false;
    private exit = '';
    private tail = Buffer.alloc(0);
    stderrBytes = 0;

    constructor(params: StdioServerParameters) {
        super({ ...params, stderr: 'pipe' });
        // Attach before spawn and keep draining after initialization, even for a noisy peer.
        this.stderr?.on('data', (chunk: Buffer) => {
            this.stderrBytes += chunk.length;
            this.tail = Buffer.concat([this.tail, chunk.subarray(-STDERR_BYTES)]).subarray(-STDERR_BYTES);
        });
    }

    // Both the SDK probe and Protocol.connect chain the preinstalled close callback.
    override onclose = this.closed.resolve;

    override async start(): Promise<void> {
        if (this.started) throw new Error('Cannot restart a nested MCP server.');
        this.started = true;
        // Node publishes the child before assigning its pid. Observe only the synchronous
        // spawn window, then match the SDK's public pid or omit exit diagnostics entirely.
        const children: ChildProcess[] = [];
        const observe = (event: unknown) => {
            const child = (event as { process?: unknown })?.process;
            if (child instanceof ChildProcess) children.push(child);
        };
        const events = channel('child_process');
        let starting: Promise<void>;
        events.subscribe(observe);
        try {
            starting = super.start();
        } finally {
            events.unsubscribe(observe);
        }
        const pid = this.pid;
        const child = pid ? children.find((candidate) => candidate.pid === pid) : undefined;
        child?.once('exit', (code, signal) => {
            if (this.closing) return;
            if (signal) this.exit = `Child exited with signal ${signal}.`;
            else if (code !== null) this.exit = `Child exited with code ${code}.`;
        });
        await starting;
        this.spawned = true;
    }

    override close(): Promise<void> {
        // Includes SDK-initiated teardown after a failed handshake, not just user stop.
        this.closing = true;
        return super.close();
    }

    diagnostics(since = 0): string {
        const bytes = Math.min(this.stderrBytes - since, this.tail.length);
        const stderr = this.tail.toString('utf8', this.tail.length - bytes).trim();
        return (this.exit ? `\n${this.exit}` : '') + (stderr ? `\nChild stderr (tail):\n${stderr}` : '');
    }

    // SDK close can resolve immediately after SIGKILL, before the child actually closes.
    async waitForClose(): Promise<void> {
        if (this.spawned) await this.closed.promise;
    }
}

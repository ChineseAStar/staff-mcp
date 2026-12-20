import { randomUUID } from 'node:crypto';
import { CommandLog } from './log.js';
import { FINISHED_KEEP, FINISHED_TTL_MS, MAX_RUNNING, MAX_WAIT_MS, STOP_GRACE_MS } from './limits.js';
import { signalGroup, spawnCommand } from './process.js';

export type CommandStatus = 'running' | 'stopping' | 'exited' | 'stopped' | 'spawn_failed';
export type ReadOptions = {
    waitMs?: number;
    until?: 'exit' | 'output';
    cursor?: string;
    tail?: number;
};

export class Command {
    readonly taskId = randomUUID();
    readonly createdAt = Date.now();
    updatedAt = this.createdAt;
    private readonly log = new CommandLog(this.taskId);
    status: CommandStatus = 'running';
    // Only commands actually handed out by TasksExtension are addressable by tasks/*.
    published = false;
    detached = false;

    get retainResult() {
        return this.published || this.detached || this.log.needsPaging;
    }

    private pid?: number;
    private exitCode: number | null = null;
    private signal: string | null = null;
    private escalation?: NodeJS.Timeout;
    private readonly exitWaiters = new Set<() => void>();
    private readonly outputWaiters = new Set<() => void>();

    constructor(readonly command: string, readonly cwd: string) {}

    get finished() {
        return this.status !== 'running' && this.status !== 'stopping';
    }

    get elapsedMs() {
        return Math.max(0, (this.finished ? this.updatedAt : Date.now()) - this.createdAt);
    }

    start(onFinish: () => void) {
        const finish = (code: number | null, signal: string | null, failed = false) => {
            if (this.finished) return;
            clearTimeout(this.escalation);
            // A leader can close its pipes before a TERM-resistant grandchild exits.
            if (this.status === 'stopping' && this.pid && process.platform !== 'win32') {
                signalGroup(this.pid, 'SIGKILL');
            }
            this.pid = undefined;
            this.status = failed
                ? 'spawn_failed'
                : this.status === 'stopping'
                  ? 'stopped'
                  : 'exited';
            this.exitCode = code;
            this.signal = signal;
            this.updatedAt = Date.now();
            for (const wake of this.exitWaiters) wake();
            for (const wake of this.outputWaiters) wake();
            onFinish();
        };
        const failed = (error: unknown) => {
            if (this.finished) return;
            this.append(
                `[Process error: ${error instanceof Error ? error.message : String(error)}]`,
            );
            if (!this.pid) finish(null, null, true);
        };
        let child;
        try {
            child = spawnCommand(this.command, this.cwd);
        } catch (error) {
            failed(error);
            return;
        }
        this.pid = child.pid;
        child.on('error', failed);
        // 'exit' can precede the last pipe data. 'close' also follows a failed spawn.
        child.once('close', (code, signal) => finish(code, signal));
        child.stdout
            ?.setEncoding('utf8')
            .on('data', (text) => this.append(text))
            .on('error', failed);
        child.stderr
            ?.setEncoding('utf8')
            .on('data', (text) => this.append(`ERR: ${text}`))
            .on('error', failed);
    }

    private append(text: string) {
        if (this.finished) return;
        this.log.append(text);
        this.updatedAt = Date.now();
        for (const wake of this.outputWaiters) wake();
    }

    // Cancelling a request only releases its waiter, not the command. A lost reply
    // can be recovered with list/read, never by spawning a replacement process.
    wait(ms: number, signal?: AbortSignal, output = false): Promise<void> {
        if (this.finished || ms <= 0 || signal?.aborted) return Promise.resolve();
        return new Promise((resolve) => {
            const waiters = output ? this.outputWaiters : this.exitWaiters;
            const wake = () => {
                clearTimeout(timer);
                waiters.delete(wake);
                signal?.removeEventListener('abort', wake);
                resolve();
            };
            const timer = setTimeout(wake, Math.min(ms, MAX_WAIT_MS));
            waiters.add(wake);
            signal?.addEventListener('abort', wake, { once: true });
        });
    }

    private state() {
        return {
            status: this.status,
            exitCode: this.exitCode,
            signal: this.signal,
            elapsedMs: this.elapsedMs,
        };
    }

    summary() {
        // Listing can expose a handle during the initial wait, before Tasks publishes it.
        if (!this.finished) this.detached = true;
        return { taskId: this.taskId, command: this.command, cwd: this.cwd, ...this.state() };
    }

    snapshot(offset = 0, tail?: number) {
        const { nextCursor, ...log } = this.log.read(offset, tail);
        // Fully delivered one-shot commands have already left the manager.
        const handle = !this.finished || recent.has(this) ? { taskId: this.taskId, nextCursor } : {};
        return { ...this.state(), ...handle, ...log };
    }

    async read({ cursor, tail, until = 'output', waitMs = 0 }: ReadOptions, signal?: AbortSignal) {
        const offset = this.log.offset(cursor);
        // A cursor may already have unread output. With no cursor a positive
        // wait observes the next change, then returns the current snapshot.
        if (until === 'exit' || cursor === this.log.cursor || cursor === undefined) {
            await this.wait(waitMs, signal, until === 'output');
        }
        return this.snapshot(offset, tail);
    }

    requestStop() {
        if (this.status !== 'running') return;
        if (this.pid && !signalGroup(this.pid, 'SIGTERM')) {
            throw new Error('Unable to signal the command process group.');
        }
        this.status = 'stopping';
        this.updatedAt = Date.now();
        this.escalation = setTimeout(() => {
            if (this.pid && !signalGroup(this.pid, 'SIGKILL')) {
                this.append('[Unable to kill the command process group]');
            }
        }, STOP_GRACE_MS);
    }

    async stop(signal?: AbortSignal) {
        this.requestStop();
        await this.wait(STOP_GRACE_MS + 1_000, signal);
        return this.snapshot();
    }
}

// Limits cover the entire Staff process. Only the owning manager can look up a command.
let running = 0;
const recent = new Map<Command, () => void>();

/** One owner, one source of truth for native tools and the SDK TaskStore. */
export class CommandManager {
    readonly principal = randomUUID();
    private readonly commands = new Map<string, Command>();
    private closing?: Promise<void>;

    start(command: string, cwd: string) {
        if (this.closing) throw new Error('Command owner is closed.');
        if (running >= MAX_RUNNING) {
            throw new Error(`Limit of ${MAX_RUNNING} running commands reached. Check list_commands or wait for a command to finish.`);
        }
        const task = new Command(command, cwd);
        this.commands.set(task.taskId, task);
        running++;
        task.start(() => {
            running--;
            if (!task.retainResult) {
                this.commands.delete(task.taskId);
                return;
            }
            const expire = () => {
                clearTimeout(timer);
                recent.delete(task);
                this.commands.delete(task.taskId);
            };
            const timer = setTimeout(expire, FINISHED_TTL_MS).unref();
            recent.set(task, expire);
            if (recent.size > FINISHED_KEEP) recent.values().next().value?.();
        });
        return task;
    }

    forgetFinished(id: string) {
        const task = this.find(id);
        if (task?.finished) recent.get(task)?.();
    }

    find(id: string) {
        return this.commands.get(id);
    }

    get(id: string) {
        const command = this.find(id);
        if (!command) throw new Error('Command not found.');
        return command;
    }

    list(status: 'all' | 'running' | 'finished' = 'all') {
        return [...this.commands.values()]
            .filter((task) => status === 'all' || task.finished === (status === 'finished'))
            .map((task) => task.summary());
    }

    close() {
        this.closing ??= Promise.allSettled(
            [...this.commands.values()].map(async (task) => {
                if (task.finished) return;
                await task.stop();
                if (!task.finished) throw new Error('Command termination not confirmed.');
            }),
        ).then((results) => {
            const failures = results.filter((result) => result.status === 'rejected');
            if (failures.length)
                throw new AggregateError(
                    failures.map((f) => f.reason),
                    'Command cleanup failed',
                );
            for (const id of this.commands.keys()) this.forgetFinished(id);
        });
        return this.closing;
    }
}

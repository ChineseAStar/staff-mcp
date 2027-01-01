import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, mkdirSync, watch, type FSWatcher } from 'node:fs';
import { basename, dirname } from 'node:path';
import { createConnection, type Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import { CallToolResultSchema } from '@modelcontextprotocol/core';
import { STAFF_MCP_VERSION } from '../../package-info.js';
import { MESSAGE_LIMIT } from '../../transports/ControlMessages.js';
import type { SessionRequest } from './requests.js';

export interface SessionBroker {
    scope: string;
    maxSessions: number;
    proxy?: string;
}

// One manager per private container generation, never a workspace socket.
export function brokerPath(scope: string): string {
    if (!/^[a-f0-9]{64}$/.test(scope)) throw new Error('Invalid MCP owner.');
    const dir = `/dev/shm/staff-${process.getuid!()}`;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (
        !stat.isDirectory() ||
        stat.uid !== process.getuid!() ||
        stat.mode & 0o077
    )
        throw new Error('Unsafe MCP session directory.');
    return `${dir}/${scope}.sock`;
}

// Calls use one bounded JSON line per direction. Disconnect cancels that call only.
export function writeFrame(socket: Socket, value: unknown): void {
    const line = JSON.stringify(value);
    if (Buffer.byteLength(line) > MESSAGE_LIMIT)
        throw new Error('Session message too large.');
    socket.write(line + '\n');
}

export function readFrame(socket: Socket): Promise<unknown> {
    return new Promise((resolve, reject) => {
        const parts: Buffer[] = [];
        let size = 0;
        const close = () =>
            reject(
                new Error(
                    'Session manager disconnected. Result unknown; do not replay.',
                ),
            );
        socket.once('close', close);
        socket.on('data', function data(chunk: Buffer) {
            size += chunk.length;
            const end = chunk.indexOf(10);
            if (
                size > MESSAGE_LIMIT + 1 ||
                (end >= 0 && end !== chunk.length - 1)
            ) {
                socket.destroy();
                return;
            }
            parts.push(chunk);
            if (end < 0) return;
            socket.off('data', data);
            socket.off('close', close);
            try {
                resolve(JSON.parse(Buffer.concat(parts).toString()));
            } catch {
                reject(new Error('Invalid MCP session response.'));
            }
        });
    });
}

async function connect(path: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const socket = createConnection({ path, signal });
    socket.on('error', () => socket.destroy());
    try {
        await once(socket, 'connect', { signal });
        return socket;
    } catch (error) {
        socket.destroy();
        signal.throwIfAborted();
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
            throw new Error(
                'MCP session manager unavailable. Check the environment before restarting.',
            );
    }
}

function launch(owner: SessionBroker): Promise<void> {
    // The listener is the singleton lock. Never unlink an occupied or stale socket.
    const child = spawn(
        process.execPath,
        [fileURLToPath(new URL('./manager.js', import.meta.url))],
        {
            detached: true,
            stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
            env: { ...process.env, STAFF_MCP_BROKER: JSON.stringify(owner) },
        },
    );
    let timer: NodeJS.Timeout;
    const ready = new Promise<void>((resolve, reject) => {
        const fail = () =>
            reject(new Error('Could not start MCP session manager.'));
        timer = setTimeout(fail, 8000);
        child.once('error', fail);
        child.once('exit', fail);
        child.once('message', (message) =>
            message === 'ready' ? resolve() : fail(),
        );
        child.once('disconnect', fail);
    });
    return ready.finally(() => {
        clearTimeout(timer);
        if (child.connected) child.disconnect();
        child.unref();
    });
}

export function brokerIdentity(owner: SessionBroker) {
    return createHash('sha256')
        .update(
            JSON.stringify([
                'session-owner-v1',
                STAFF_MCP_VERSION,
                process.cwd(),
                owner.scope,
                owner.maxSessions,
                owner.proxy,
                process.env.HTTP_PROXY || process.env.http_proxy,
                process.env.HTTPS_PROXY || process.env.https_proxy,
                process.env.NO_PROXY || process.env.no_proxy,
            ]),
        )
        .digest('hex');
}

const INCOMPATIBLE_MANAGER =
    'Incompatible MCP session manager. Check the staff version and configuration. ' +
    'Stop existing sessions with the matching version and configuration or restart the container after saving your work.';

interface Lease {
    id: string;
    socket: Socket;
}

// This socket outlives all calls and SDK facades on one business connection.
// After the attach frame the manager only sends single-byte signals: '+' for
// acceptance, '!' for invalidation. Several changes can arrive in one read.
class BrokerOwner {
    private readonly lifetime = new AbortController();
    private lease?: Lease;
    private attaching?: Promise<Lease | undefined>;
    private starting?: Promise<void>;
    private changed?: () => void;
    private watcher?: FSWatcher;

    constructor(private readonly config: SessionBroker) {}

    get signal() {
        return this.lifetime.signal;
    }

    async attachExisting() {
        try {
            await this.attach();
        } catch (error) {
            // Keep unrelated staff tools available. Nested requests still
            // require a successful attach and never fall back on mismatch.
            const message =
                error instanceof Error && error.message === INCOMPATIBLE_MANAGER
                    ? INCOMPATIBLE_MANAGER
                    : 'MCP session manager unavailable. Check the environment before restarting.';
            console.error('[staff-mcp]', message);
        }
    }

    subscribe(callback: () => void) {
        this.changed = callback;
        // No socket exists until the first start. Ask the host to refresh when
        // another connection starts a manager, including after an idle exit.
        this.watcher?.close();
        try {
            const socket = brokerPath(this.config.scope);
            this.watcher = watch(
                dirname(socket),
                { persistent: false },
                (_, name) => {
                    if (!this.lease && name === basename(socket)) callback();
                },
            );
            const watcher = this.watcher;
            watcher.on('error', () => watcher.close());
        } catch {
            // Notifications are hints. Explicit list still checks the manager.
        }
        return () => {
            if (this.changed !== callback) return;
            this.changed = undefined;
            this.watcher?.close();
        };
    }

    close() {
        this.changed = undefined;
        this.watcher?.close();
        this.lifetime.abort();
        this.lease?.socket.destroy();
    }

    private async open(): Promise<Lease | undefined> {
        const socket = await connect(
            brokerPath(this.config.scope),
            this.signal,
        );
        if (!socket) return;
        const id = randomUUID();
        try {
            this.signal.throwIfAborted();
            socket.setTimeout(5000, () => socket.destroy());
            writeFrame(socket, {
                owner: brokerIdentity(this.config),
                attach: id,
            });
            await new Promise<void>((resolve, reject) => {
                const failed = () => reject(new Error(INCOMPATIBLE_MANAGER));
                socket.once('close', failed);
                socket.once('data', (chunk: Buffer) => {
                    socket.off('close', failed);
                    if (chunk[0] !== '+'.charCodeAt(0)) return failed();
                    socket.setTimeout(0);
                    socket.on('data', () => this.changed?.());
                    if (chunk.length > 1) this.changed?.();
                    resolve();
                });
            });
            this.signal.throwIfAborted();
            this.lease = { socket, id };
            socket.once('close', () => {
                if (this.lease?.socket !== socket) return;
                this.lease = undefined;
                this.changed?.();
            });
            return this.lease;
        } catch (error) {
            socket.destroy();
            throw error;
        }
    }

    async attach(start = false): Promise<Lease | undefined> {
        this.signal.throwIfAborted();
        if (this.lease && !this.lease.socket.destroyed) return this.lease;
        const lease = await (this.attaching ??= this.open().finally(() => {
            this.attaching = undefined;
        }));
        if (lease || !start) return lease;
        this.signal.throwIfAborted();
        await (this.starting ??= launch(this.config).finally(() => {
            this.starting = undefined;
        }));
        const launched = await this.attach();
        if (!launched) throw new Error('MCP session manager did not start.');
        return launched;
    }
}

const owners = new WeakMap<SessionBroker, BrokerOwner>();
export function brokerOwner(config: SessionBroker) {
    let owner = owners.get(config);
    if (!owner) {
        owner = new BrokerOwner(config);
        owners.set(config, owner);
    }
    return owner;
}

// Reserve a cold start synchronously, before the first socket connection. A stop
// can then cancel a not-yet-sent start without waiting for a handshake to finish.
const pending = new Map<string, AbortController>();

export async function invokeBroker(
    owner: SessionBroker,
    request: SessionRequest,
    signal: AbortSignal,
) {
    if (request.type !== 'manage' || !request.args.sessionId)
        return dispatch(owner, request, signal);
    const key = `${owner.scope}:${request.args.sessionId}`;
    if (request.args.action === 'stop') pending.get(key)?.abort();
    if (request.args.action !== 'start')
        return dispatch(owner, request, signal);
    if (pending.has(key)) throw new Error('MCP session start already pending.');
    const controller = new AbortController();
    pending.set(key, controller);
    try {
        return await dispatch(
            owner,
            request,
            AbortSignal.any([signal, controller.signal]),
        );
    } finally {
        pending.delete(key);
    }
}

async function dispatch(
    owner: SessionBroker,
    request: SessionRequest,
    signal: AbortSignal,
) {
    const connection = brokerOwner(owner);
    signal = AbortSignal.any([signal, connection.signal]);
    signal.throwIfAborted();
    const lease = await connection.attach(
        request.type === 'manage' && request.args.action === 'start',
    );
    signal.throwIfAborted();
    if (!lease) {
        // No listener: format an empty list / missing session without spawning.
        const { runSessionRequest } = await import('./tools.js');
        return runSessionRequest(request, owner.maxSessions, signal);
    }
    const socket = await connect(brokerPath(owner.scope), signal);
    if (!socket)
        throw new Error('MCP session manager disconnected before dispatch.');
    try {
        signal.throwIfAborted();
        if (lease.socket.destroyed)
            throw new Error('MCP session owner disconnected before dispatch.');
        // No retries after dispatch, including if the manager dies before replying.
        writeFrame(socket, {
            owner: brokerIdentity(owner),
            lease: lease.id,
            request,
        });
        const result = CallToolResultSchema.safeParse(await readFrame(socket));
        if (!result.success)
            throw new Error(
                'Invalid MCP session result. Outcome unknown; do not replay.',
            );
        return result.data;
    } finally {
        socket.destroy();
    }
}

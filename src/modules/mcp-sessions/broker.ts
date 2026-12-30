import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, mkdirSync } from 'node:fs';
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

// One business owner per private container generation, never a workspace socket.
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

// A single bounded JSON line per direction. Disconnect cancels that call only.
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
    const socket = createConnection(path);
    socket.on('error', () => socket.destroy());
    try {
        await once(socket, 'connect', { signal });
        return socket;
    } catch (error) {
        socket.destroy();
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
            throw new Error(
                'MCP session manager unavailable. Check the environment before restarting.',
            );
    }
}

let starting: Promise<void> | undefined;
function launch(owner: SessionBroker): Promise<void> {
    if (starting) return starting;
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
    starting = ready.finally(() => {
        clearTimeout(timer);
        starting = undefined;
        if (child.connected) child.disconnect();
        child.unref();
    });
    return starting;
}

export function brokerIdentity(owner: SessionBroker) {
    return createHash('sha256')
        .update(
            JSON.stringify([
                STAFF_MCP_VERSION,
                process.cwd(),
                owner.scope,
                owner.maxSessions,
                owner.proxy,
            ]),
        )
        .digest('hex');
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
    const path = brokerPath(owner.scope);
    let socket = await connect(path, signal);
    if (!socket) {
        if (request.type !== 'manage' || request.args.action !== 'start') {
            // No listener: format an empty list / missing session without spawning.
            const { runSessionRequest } = await import('./tools.js');
            return runSessionRequest(request, owner.maxSessions, signal);
        }
        await launch(owner);
        socket = await connect(path, signal);
        if (!socket) throw new Error('MCP session manager did not start.');
    }
    const cancel = () => socket.destroy();
    signal.addEventListener('abort', cancel, { once: true });
    try {
        signal.throwIfAborted();
        // No retries after dispatch, including if the manager dies before replying.
        writeFrame(socket, { owner: brokerIdentity(owner), request });
        return CallToolResultSchema.parse(await readFrame(socket));
    } finally {
        signal.removeEventListener('abort', cancel);
        socket.destroy();
    }
}

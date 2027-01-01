import { createServer, type Socket } from 'node:net';
import { z } from 'zod';
import { brokerIdentity, brokerPath, readFrame, writeFrame } from './broker.js';
import { requestSchema } from './requests.js';
import {
    closeSessions,
    hasSessions,
    onSessionsChanged,
    runSessionRequest,
} from './tools.js';
import { configureGlobalProxy } from '../../utils/proxy.js';

// Private child entrypoint, not a CLI or an externally reachable MCP endpoint.
const owner = z
    .object({
        scope: z.string(),
        maxSessions: z.number().int().positive(),
        proxy: z.string().optional(),
    })
    .parse(JSON.parse(process.env.STAFF_MCP_BROKER!));
delete process.env.STAFF_MCP_BROKER;
configureGlobalProxy(owner.proxy);
const identity = z.literal(brokerIdentity(owner));
const envelope = z.union([
    z.strictObject({ owner: identity, attach: z.uuid() }),
    z.strictObject({
        owner: identity,
        lease: z.uuid(),
        request: requestSchema,
    }),
]);
const sockets = new Set<Socket>();
// The notification socket also pins requests to this manager instance.
// Disconnecting it does not end established child sessions.
const subscribers = new Map<string, Socket>();
let idle: NodeJS.Timeout | undefined;
let stopping = false;

// Reservations are synchronous and emit a change before the first await.
// Subscriptions and list requests never keep an empty manager alive.
function checkIdle() {
    if (hasSessions() || stopping) {
        clearTimeout(idle);
        idle = undefined;
    } else {
        idle ??= setTimeout(stop, 1000);
    }
}

function attach(socket: Socket, id: string) {
    if (subscribers.has(id)) throw new Error('Duplicate MCP subscriber.');
    subscribers.set(id, socket);
    socket.once('close', () => subscribers.delete(id));
    socket.once('data', () => socket.destroy());
    socket.write('+');
}

const unsubscribe = onSessionsChanged(() => {
    checkIdle();
    for (const socket of subscribers.values()) {
        // A pending invalidation already covers all earlier changes.
        if (!socket.writableNeedDrain) socket.write('!');
    }
});

async function handle(socket: Socket) {
    socket.on('error', () => socket.destroy());
    if (stopping) return socket.destroy();
    sockets.add(socket);
    const controller = new AbortController();
    socket.once('close', () => {
        sockets.delete(socket);
        controller.abort();
    });
    let attached = false;
    try {
        socket.setTimeout(10000, () => socket.destroy());
        const frame = envelope.parse(await readFrame(socket));
        socket.setTimeout(0);
        if (stopping || socket.destroyed) return;
        if ('attach' in frame) {
            attach(socket, frame.attach);
            attached = true;
            return;
        }
        const subscriber = subscribers.get(frame.lease);
        if (!subscriber || subscriber.destroyed)
            throw new Error('Missing MCP subscriber.');
        const result = await runSessionRequest(
            frame.request,
            owner.maxSessions,
            controller.signal,
        );
        if (!socket.destroyed) writeFrame(socket, result);
    } catch {
        // Never include private arguments in a protocol/ownership error.
        if (!socket.destroyed)
            writeFrame(socket, {
                isError: true,
                content: [
                    {
                        type: 'text',
                        text: 'MCP session request failed. Check the manager version, configuration and session state before continuing. Do not replay.',
                    },
                ],
            });
    } finally {
        if (!attached) socket.end();
    }
}

const server = createServer((socket) => void handle(socket));
server.maxConnections = 64;
server.on('error', (error: NodeJS.ErrnoException) => {
    // A simultaneous first connection may already own this generation.
    if (server.listening) {
        void stop();
    } else if (error.code === 'EADDRINUSE' && process.connected) {
        process.send?.('ready', () => process.exit(0));
    } else process.exit(1);
});
server.listen(brokerPath(owner.scope), () => {
    checkIdle();
    if (process.connected) process.send?.('ready', () => {});
});
async function stop() {
    if (stopping) return;
    stopping = true;
    clearTimeout(idle);
    unsubscribe();
    for (const socket of sockets) socket.destroy();
    // Keep the singleton path reserved until all owned children are disposed.
    const clean = await closeSessions().catch(() => false);
    server.close(() => process.exit(clean ? 0 : 1));
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
process.on('SIGHUP', stop);

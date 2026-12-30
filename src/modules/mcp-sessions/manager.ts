import { createServer, type Socket } from 'node:net';
import { z } from 'zod';
import { brokerIdentity, brokerPath, readFrame, writeFrame } from './broker.js';
import { requestSchema } from './requests.js';
import { closeSessions, hasSessions, runSessionRequest } from './tools.js';
import { configureGlobalProxy } from '../../utils/proxy.js';

// Private child entrypoint, not a CLI or an externally reachable MCP endpoint.
const owner = z
    .object({
        scope: z.string(),
        maxSessions: z.number().int(),
        proxy: z.string().optional(),
    })
    .parse(JSON.parse(process.env.STAFF_MCP_BROKER!));
delete process.env.STAFF_MCP_BROKER;
configureGlobalProxy(owner.proxy);
const envelope = z.object({
    owner: z.literal(brokerIdentity(owner)),
    request: requestSchema,
});
let active = 0;
let idle: NodeJS.Timeout | undefined;
let stopping = false;

function checkIdle() {
    clearTimeout(idle);
    if (!active && !hasSessions() && !stopping) {
        idle = setTimeout(() => {
            if (!active && !hasSessions()) server.close(() => process.exit(0));
        }, 1000);
    }
}

async function handle(socket: Socket) {
    const controller = new AbortController();
    socket.on('error', () => socket.destroy());
    socket.once('close', () => controller.abort());
    active++;
    try {
        socket.setTimeout(10000, () => socket.destroy());
        const { request } = envelope.parse(await readFrame(socket));
        socket.setTimeout(0);
        if (stopping || socket.destroyed) return;
        const result = await runSessionRequest(
            request,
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
                        text: 'MCP session request failed. Check the session before continuing.',
                    },
                ],
            });
    } finally {
        socket.end();
        active--;
        checkIdle();
    }
}

const server = createServer((socket) => void handle(socket));
server.maxConnections = 64;
server.on('error', (error: NodeJS.ErrnoException) => {
    // A simultaneous first connection may already own this generation.
    if (error.code === 'EADDRINUSE')
        process.send?.('ready', () => process.exit(0));
    else process.exit(1);
});
server.listen(brokerPath(owner.scope), () => {
    // Parent may have gone away during startup. Still retire the empty listener.
    if (process.connected) process.send?.('ready', () => {});
    checkIdle();
});
async function stop() {
    if (stopping) return;
    stopping = true;
    clearTimeout(idle);
    const clean = await closeSessions();
    server.close();
    process.exit(clean ? 0 : 1);
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);

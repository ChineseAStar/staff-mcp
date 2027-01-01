import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import type { ServerFactory } from '../server.js';
import { z } from 'zod';
import { FifoTransport } from '../data/FifoTransport.js';
import {
    DATA_FRAME_METHOD,
    StdioDataSession,
} from '../data/StdioDataSession.js';
import { configureExtensionData } from '../extensions/runtime.js';
import { registerServerCleanup } from '../utils/server-lifecycle.js';
import { serveConnection } from './serveConnection.js';
import { STDIO_BUFFER_SIZE } from './ControlMessages.js';

export function redirectStdioLogsToStderr(): void {
    // MCP stdio reserves stdout for JSON-RPC frames.
    console.log = (...args) => console.error(...args);
}

export async function startStdioServer(serverFactory: ServerFactory) {
    // Rejoin a retained manager even if the host never invokes a nested tool.
    await serverFactory.attachSessionOwner?.();
    const transport = new FifoTransport(
        new StdioServerTransport(process.stdin, process.stdout, {
            maxBufferSize: STDIO_BUFFER_SIZE,
        }),
    );
    const connection = serveConnection(
        (context) => {
            const server = serverFactory(context);
            // Only the live stdio facade forwards invalidations. They contain
            // no session data and do not change the staff tool catalog.
            let ready = context.era === 'modern';
            const initialized = server.server.oninitialized;
            server.server.oninitialized = () => {
                initialized?.();
                ready = true;
            };
            // Bound invalidations when a slow reader stalls the shared FIFO.
            let sending = false;
            let dirty = false;
            const invalidate = () => {
                if (!ready) return;
                if (sending) {
                    dirty = true;
                    return;
                }
                sending = true;
                dirty = false;
                void server.server
                    .notification({
                        method: 'notifications/cc.qqxing/mcp-sessions/changed',
                        params: {},
                    })
                    .catch(() => {})
                    .finally(() => {
                        sending = false;
                        if (dirty) invalidate();
                    });
            };
            const unsubscribe = serverFactory.onSessionsChanged?.(invalidate);
            let session: StdioDataSession | undefined;
            server.server.setNotificationHandler(
                DATA_FRAME_METHOD,
                { params: z.unknown() },
                (params) => {
                    session?.handleNotification(params);
                },
            );
            registerServerCleanup(server, () => {
                ready = false;
                unsubscribe?.();
                server.server.removeNotificationHandler(DATA_FRAME_METHOD);
                session?.close();
                session = undefined;
            });
            configureExtensionData(
                server,
                (binding, accept, signal, _origin, supportsPurpose) => {
                    signal.throwIfAborted();
                    session = new StdioDataSession({
                        role: 'remote',
                        binding,
                        accept,
                        supportsPurpose,
                        sendNotification: (params) =>
                            server.server.notification({
                                method: DATA_FRAME_METHOD,
                                params,
                            }),
                    });
                    return { session };
                },
                'stdio',
            );
            return server;
        },
        transport,
        () => console.error('[staff-mcp] Stdio control transport error.'),
        serverFactory.validateResourceSubscription,
    );
    let stopping: Promise<void> | undefined;
    let inputError: Error | undefined;
    const stop = () => {
        stopping ??= (async () => {
            process.stdin.removeListener('end', onStdinClosed);
            process.stdin.removeListener('close', onStdinClosed);
            process.stdin.removeListener('error', onStdinError);
            const results = await Promise.allSettled([
                connection.close(),
                serverFactory.close?.(),
            ]);
            const failures = results.filter(
                (result) => result.status === 'rejected',
            );
            if (failures.length)
                throw new AggregateError(
                    failures.map((result) => result.reason),
                    'Stdio cleanup failed',
                );
            if (inputError) throw inputError;
        })();
        return stopping;
    };
    const onStdinClosed = () => {
        void stop().catch(() => {});
    };
    const onStdinError = () => {
        inputError = new Error('MCP input stream failed.');
        onStdinClosed();
    };
    process.stdin.once('end', onStdinClosed);
    process.stdin.once('close', onStdinClosed);
    process.stdin.once('error', onStdinError);
    const closed = connection.closed.then(() => stop());
    void closed.catch(() => {});
    try {
        await connection.started;
        if (process.stdin.readableEnded || process.stdin.destroyed)
            onStdinClosed();
        console.error('MCP Server (Stdio) is running.');
        return { stop, closed };
    } catch (error) {
        await stop().catch(() => {});
        throw error;
    }
}

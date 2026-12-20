import type { McpServer } from '@modelcontextprotocol/server';
import {
    declaresTasksExtension,
    type TasksExtension,
} from '@modelcontextprotocol/server/ext/tasks';
import { z } from 'zod';
import type { SecurityManager } from '../../security.js';
import { waitForCommand } from './compat/wait.js';
import { DEFAULT_WAIT_MS, MAX_WAIT_MS, QUICK_WAIT_MS } from './limits.js';
import type { CommandManager } from './manager.js';
import { commandResult } from './results.js';

const _meta = { 'cc.qqxing/commands': 1 };
const taskId = z.string().min(1);
const wait = z.number().int().min(0).max(MAX_WAIT_MS);
const status = z.enum(['running', 'stopping', 'exited', 'stopped', 'spawn_failed']);
const elapsedMs = z.number().int().nonnegative();
const outputSchema = z.object({
    taskId,
    status,
    exitCode: z.number().int().nullable(),
    signal: z.string().nullable(),
    elapsedMs,
    output: z.string(),
    nextCursor: z.string(),
    truncated: z.boolean(),
    hasMore: z.boolean().optional(),
});

export function registerCommandTools(
    server: McpServer,
    security: SecurityManager,
    manager: CommandManager,
    tasks?: TasksExtension,
) {
    server.registerTool(
        'execute_command',
        {
            _meta,
            description:
                'Start a shell command once with host/container permissions. The cwd is checked, not an OS sandbox. A wait limit never kills the process. Tasks clients receive a handle for long commands; use its taskId directly with read_command or stop_command. Never replay to check progress.',
            inputSchema: z
                .object({
                    command: z.string().min(1),
                    cwd: z
                        .string()
                        .optional()
                        .describe('Allowed starting directory, relative to workspace or absolute.'),
                    waitMs: wait
                        .default(DEFAULT_WAIT_MS)
                        .describe(
                            'Wait up to this many ms (0 backgrounds immediately; Tasks fast path at most 100 ms).',
                        ),
                })
                .strict(),
            outputSchema,
        },
        async ({ command, cwd, waitMs }, ctx) => {
            const { signal, inputResponses, droppedInputResponseKeys, requestState } = ctx.mcpReq;
            signal.throwIfAborted();
            // No command requests client input. A continuation must never rerun a side effect.
            if (
                inputResponses !== undefined ||
                droppedInputResponseKeys?.length ||
                requestState() !== undefined
            ) {
                throw new Error(
                    'Command continuations are not supported. Use list_commands and read_command.',
                );
            }
            const useTasks = tasks && declaresTasksExtension(ctx);
            const task = manager.start(command, security.validateDirectory(cwd ?? '.'));
            if (!useTasks) return waitForCommand(task, waitMs, signal);
            await task.wait(Math.min(QUICK_WAIT_MS, waitMs) - task.elapsedMs, signal);
            if (task.finished) return commandResult(task.snapshot(), true);
            return tasks.create(ctx, { context: { taskId: task.taskId } });
        },
    );

    server.registerTool(
        'read_command',
        {
            _meta,
            description:
                'Read command status and output without starting anything. Pass nextCursor as cursor to continue when hasMore is true or to read new output. waitMs: 0 polls immediately; otherwise wait for new output or exit, or only exit with until: "exit" (default).',
            inputSchema: z
                .object({
                    taskId,
                    waitMs: wait.default(0),
                    until: z.enum(['exit', 'output']).optional(),
                    cursor: z.string().optional(),
                    tail: z
                        .number()
                        .int()
                        .positive()
                        .optional()
                        .describe('Last N lines within the selected output.'),
                })
                .strict(),
            outputSchema,
        },
        async ({ taskId, ...options }, ctx) =>
            commandResult(await manager.get(taskId).read({ ...options, until: options.until ?? 'exit' }, ctx.mcpReq.signal)),
    );

    server.registerTool(
        'stop_command',
        {
            _meta,
            description:
                'Stop a command process group (TERM, then KILL). Repeated stops are safe. Output remains readable.',
            inputSchema: z.object({ taskId }).strict(),
            outputSchema,
        },
        async ({ taskId }, ctx) => commandResult(await manager.get(taskId).stop(ctx.mcpReq.signal)),
    );

    server.registerTool(
        'list_commands',
        {
            _meta,
            description:
                'List commands in this scope. Defaults to running; use all to include recent finished commands. Running includes stopping. Recover a taskId here rather than repeating a command.',
            inputSchema: z
                .object({ status: z.enum(['running', 'finished', 'all']).optional() })
                .strict(),
            outputSchema: z.object({
                commands: z.array(z.object({ taskId, status, command: z.string(), elapsedMs })),
            }),
        },
        async ({ status }) => {
            const structuredContent = { commands: manager.list(status ?? 'running') };
            return {
                content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
                structuredContent,
            };
        },
    );
}

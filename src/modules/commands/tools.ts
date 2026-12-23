import type { McpServer } from '@modelcontextprotocol/server';
import {
    declaresTasksExtension,
    type TasksExtension,
} from '@modelcontextprotocol/server/ext/tasks';
import { z } from 'zod';
import { CHARACTER_LIMIT } from '../../constants.js';
import type { SecurityManager } from '../../security.js';
import { waitForCommand } from './compat/wait.js';
import { DEFAULT_WAIT_MS, MAX_WAIT_MS, QUICK_WAIT_MS } from './limits.js';
import type { CommandManager } from './manager.js';
import { commandResult } from './results.js';

const _meta = { 'cc.qqxing/commands': 1 };
const taskId = z.string().min(1);
const wait = z.number().int().min(0).max(MAX_WAIT_MS);
const maxChars = z.number().int().positive().max(CHARACTER_LIMIT).optional()
    .describe('UTF-16 text budget for this response only.');
const status = z.enum(['running', 'stopping', 'exited', 'stopped', 'spawn_failed']);
const elapsedMs = z.number().int().nonnegative();
const state = {
    status,
    exitCode: z.number().int().nullable(),
    signal: z.string().nullable(),
    elapsedMs,
};
const outputSchema = z.object({
    ...state,
    taskId,
    output: z.string(),
    totalChars: z.number().int().nonnegative(),
    droppedPrefixChars: z.number().int().positive().optional(),
    nextCursor: z.string(),
    truncated: z.literal(true).optional(),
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
                'Start a non-interactive shell command with host/container permissions (stdin is closed). The cwd is checked, not an OS sandbox. A wait limit never kills the process. maxChars limits the first page, not the stored log. Nonzero exitCode means failure. Only retained commands return a taskId. Use read_command with that ID to check progress, not another launch. If the reply is lost, check list_commands with status "all"; do not blindly retry.',
            inputSchema: z
                .object({
                    command: z.string().min(1),
                    maxChars,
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
            outputSchema: outputSchema.partial({ taskId: true, nextCursor: true }),
        },
        async ({ command, cwd, waitMs, maxChars }, ctx) => {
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
            const task = manager.start(command, security.validateDirectory(cwd ?? '.'), maxChars);
            if (!useTasks) return waitForCommand(task, waitMs, signal);
            await task.wait(Math.min(QUICK_WAIT_MS, waitMs) - task.elapsedMs, signal);
            if (task.finished) return commandResult(task.initialSnapshot(), true);
            return tasks.create(ctx, { context: { taskId: task.taskId } });
        },
    );

    server.registerTool(
        'read_command',
        {
            _meta,
            description:
                'Read from the oldest retained text unless given cursor or tail. Pass nextCursor as cursor for more pages (hasMore) or updates. truncated means maxChars clipped the selection; droppedPrefixChars counts permanent loss. waitMs defaults to 0; positive waits end on exit or, with until:"output", new output.',
            inputSchema: z
                .object({
                    taskId,
                    waitMs: wait.default(0),
                    until: z.enum(['exit', 'output']).optional(),
                    cursor: z.string().optional(),
                    maxChars,
                    tail: z
                        .number()
                        .int()
                        .positive()
                        .optional()
                        .describe('Last N lines instead of forward reading; omit cursor.'),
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
                'Terminate a command process group, not pause it. There is no resume. Check status for confirmation. If already finished, returns status only; use read_command for logs.',
            inputSchema: z.object({ taskId }).strict(),
            outputSchema: outputSchema.partial({ nextCursor: true }).extend({
                alreadyFinished: z.literal(true).optional(),
            }),
        },
        async ({ taskId }, ctx) => commandResult(await manager.get(taskId).stop(ctx.mcpReq.signal)),
    );

    server.registerTool(
        'list_commands',
        {
            _meta,
            description:
                'List retained commands, not execution history. Defaults to running (includes stopping); finished or all includes retained results. Absence does not prove a command never ran.',
            inputSchema: z
                .object({ status: z.enum(['running', 'finished', 'all']).optional() })
                .strict(),
            outputSchema: z.object({
                commands: z.array(z.object({ taskId, command: z.string(), cwd: z.string(), ...state })),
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

import { z } from 'zod';

export const MAX_CALL_TIMEOUT_MS = 3_600_000;
const sessionId = z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/);

export const manage = z.strictObject({
    action: z.enum(['start', 'stop', 'list']),
    sessionId: sessionId
        .optional()
        .describe('Choose an unused local ID for start. Required for start and stop.'),
    command: z.string().min(1).optional().describe('Required for start. Executable of a stdio MCP server.'),
    args: z.array(z.string()).optional().describe('Arguments for the executable. Defaults to [].'),
    env: z.record(z.string(), z.string()).optional().describe('Environment overrides for start.'),
    cwd: z
        .string()
        .min(1)
        .optional()
        .describe('Start only. Workspace-relative or absolute. Omit to inherit process cwd.'),
});

export const explore = z.strictObject({
    sessionId,
    toolName: z
        .string()
        .optional()
        .describe('Exact tool name for its full input schema. Takes precedence over query.'),
    query: z.string().optional().describe('Case-insensitive substring of a tool name or description.'),
});

export const call = z.strictObject({
    sessionId,
    tool: z.string().min(1).describe('Exact name of the nested tool.'),
    arguments: z.record(z.string(), z.unknown()).optional().describe('JSON object, not an encoded string.'),
    timeoutMs: z
        .number()
        .int()
        .min(1)
        .max(MAX_CALL_TIMEOUT_MS)
        .optional()
        .describe('Timeout in ms for discovery and execution together. Default execution timeout: 1h.'),
});

export const sessionRequest = { manage, explore, call };
export const requestSchema = z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('manage'), args: manage }),
    z.strictObject({ type: z.literal('explore'), args: explore }),
    z.strictObject({ type: z.literal('call'), args: call }),
]);
export type SessionRequest = z.infer<typeof requestSchema>;

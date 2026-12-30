import { z } from 'zod';
export const manage = z
    .object({
        action: z
            .enum(['start', 'stop', 'list'])
            .describe('The action to perform on MCP sessions.'),
        sessionId: z
            .string()
            .optional()
            .describe(
                "A unique identifier for this session. Required for 'start' and 'stop'.",
            ),
        command: z
            .string()
            .optional()
            .describe(
                "Required for 'start'. The executable command to run the server.",
            ),
        args: z
            .array(z.string())
            .optional()
            .describe(
                "Required for 'start'. Arguments to pass to the command.",
            ),
        env: z
            .record(z.string(), z.string())
            .optional()
            .describe(
                "Optional for 'start'. Additional environment variables to pass to the command. They will be merged with the system environment.",
            ),
        transportType: z
            .enum(['stdio', 'http'])
            .optional()
            .describe(
                "Optional for 'start'. Transport type. Default is 'stdio'. Use 'http' for HTTP/SSE based MCP servers.",
            ),
        port: z
            .number()
            .optional()
            .describe(
                "Required for 'start' if transportType is 'http'. The port number the server is listening on.",
            ),
    })
    .strict();
export const explore = z
    .object({
        sessionId: z.string().describe('The session ID to explore'),
        toolName: z
            .string()
            .optional()
            .describe(
                'Optional. The specific tool name to get detailed argument schema for',
            ),
    })
    .strict();
export const call = z
    .object({
        sessionId: z.string().describe('The session ID'),
        method: z
            .string()
            .describe("The tool name to call (e.g., 'search_code')"),
        params: z
            .string()
            .optional()
            .describe(
                'A JSON-encoded string containing the arguments for the tool (e.g., \'{"query": "secret"}\')',
            ),
    })
    .strict();

export const sessionRequest = { manage, explore, call };
export const requestSchema = z.discriminatedUnion('type', [
    z.object({ type: z.literal('manage'), args: manage }),
    z.object({ type: z.literal('explore'), args: explore }),
    z.object({ type: z.literal('call'), args: call }),
]);
export type SessionRequest = z.infer<typeof requestSchema>;

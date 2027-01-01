import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { Client, MAX_CACHE_TTL_MS } from '@modelcontextprotocol/client';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/client/validators/ajv';
import type { CallToolResult, McpServer, ServerContext, Tool } from '@modelcontextprotocol/server';
import { STAFF_MCP_VERSION } from '../../package-info.js';
import { SecurityManager } from '../../security.js';
import { invokeBroker, type SessionBroker } from './broker.js';
import { toolSummary } from './summary.js';
import { MAX_CALL_TIMEOUT_MS, sessionRequest, type SessionRequest } from './requests.js';
import { InPlaceStdioClientTransport } from './transport.js';

const _meta = { 'cc.qqxing/mcp-sessions': 1 };
const MAX_TOOL_PAGES = 64;
const CLEANUP_WAIT_MS = 6_000; // SDK allows 2s for EOF, then another 2s for TERM.

interface McpSession {
    sessionId: string;
    state: 'starting' | 'ready' | 'stopping' | 'exited';
    client: Client;
    transport: InPlaceStdioClientTransport;
    schemaValidator: AjvJsonSchemaValidator;
    controller: AbortController;
    connecting?: Promise<void>;
    cleanup?: Promise<void>;
    tools?: { items: Tool[]; expires: number };
    toolsRevision: number;
}

const sessions = new Map<string, McpSession>();
const listeners = new Set<() => void>();
let shuttingDown = false;

export function onSessionsChanged(callback: () => void): () => void {
    listeners.add(callback);
    return () => listeners.delete(callback);
}

function sessionsChanged(): void {
    for (const listener of listeners) {
        try {
            listener();
        } catch {
            // An observer cannot roll back a reservation or prevent cleanup.
        }
    }
}

export function hasSessions(): boolean {
    return sessions.size > 0;
}

export async function closeSessions(): Promise<boolean> {
    shuttingDown = true;
    const results = await Promise.allSettled(
        Array.from(sessions.values(), (session) => cleanupSession(session)),
    );
    return results.every((result) => result.status === 'fulfilled');
}

function cleanupSession(session: McpSession, state: 'stopping' | 'exited' = 'stopping'): Promise<void> {
    if (session.cleanup) return waitForCleanup(session.cleanup);
    if (sessions.get(session.sessionId) !== session) return Promise.resolve();

    // Fence access and share a single cleanup before firing abort or change callbacks.
    const cleanup = Promise.resolve()
        .then(async () => {
            try {
                await session.client.close();
            } finally {
                // During the in-place discovery probe the SDK client doesn't yet own the transport.
                await session.transport.close();
            }
            if (session.connecting) {
                await session.connecting.catch(() => {});
                if (session.client.transport) await session.client.close();
            }
            await session.transport.waitForClose();
            if (sessions.get(session.sessionId) === session) {
                sessions.delete(session.sessionId);
                sessionsChanged();
            }
        })
        .finally(() => {
            // Failed cleanup retains the slot and can be retried by an explicit stop.
            session.cleanup = undefined;
        });
    session.cleanup = cleanup;
    session.state = state;
    const reason = state === 'exited' ? 'exited unexpectedly' : 'was stopped';
    session.controller.abort(new Error(`MCP session '${session.sessionId}' ${reason}.`));
    sessionsChanged();
    return waitForCleanup(cleanup);
}

// A descendant may hold the pipes open. Keep a single teardown, but give
// each explicit stop its own deadline instead of reusing an expired race.
function waitForCleanup(cleanup: Promise<void>): Promise<void> {
    const deadline = Promise.withResolvers<never>();
    const timer = setTimeout(
        () => deadline.reject(new Error('Child closure not confirmed.')),
        CLEANUP_WAIT_MS,
    );
    return Promise.race([cleanup, deadline.promise]).finally(() => clearTimeout(timer));
}

function message(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function text(value: string): CallToolResult {
    return { content: [{ type: 'text', text: value }] };
}

function failure(value: string): CallToolResult {
    return { ...text(value), isError: true };
}

function snapshot(limit: number, description?: string): CallToolResult {
    const occupied = Array.from(sessions.values(), ({ sessionId, state }) => ({ sessionId, state }));
    const count = `${occupied.length}/${limit}`;
    const summary =
        description ??
        (occupied.length
            ? [
                  `Active MCP Sessions (${count}):`,
                  ...occupied.map((s) => `- [${s.sessionId}] Status: ${s.state}`),
              ].join('\n')
            : `No active MCP sessions. (Active sessions: ${count})`);
    return { ...text(summary), structuredContent: { limit, sessions: occupied } };
}

type ManageArgs = Extract<SessionRequest, { type: 'manage' }>['args'];

function validateManage({ action, sessionId, command, args, env, cwd }: ManageArgs): void {
    if (action === 'list' && sessionId !== undefined) throw new Error("'sessionId' is not allowed for list.");
    if (action !== 'list' && !sessionId) throw new Error(`'sessionId' is required to ${action} a session.`);
    if (action === 'start') {
        if (!command?.trim()) throw new Error("'command' is required to start a session.");
    } else if ([command, args, env, cwd].some((value) => value !== undefined)) {
        throw new Error("'command', 'args', 'env' and 'cwd' are only allowed for start.");
    }
}

async function manage(
    { action, sessionId, command, args = [], env, cwd }: ManageArgs,
    limit: number,
    signal: AbortSignal,
): Promise<CallToolResult> {
    if (action === 'list') return snapshot(limit);
    if (!sessionId) return failure(`'sessionId' is required to ${action} a session.`);
    const existing = sessions.get(sessionId);
    if (action === 'stop') {
        if (!existing) return snapshot(limit, `Session '${sessionId}' not found.`);
        try {
            await cleanupSession(existing);
        } catch (error) {
            return failure(
                `Failed to fully stop MCP session '${sessionId}': ${message(error)}. Session retained for cleanup retry.`,
            );
        }
        return snapshot(
            limit,
            `Session '${sessionId}' successfully stopped. (Active sessions: ${sessions.size}/${limit})`,
        );
    }

    if (shuttingDown) return failure('MCP session owner is shutting down.');
    if (!command?.trim()) return failure("'command' is required to start a session.");
    if (existing)
        return failure(
            `Session '${sessionId}' already exists with status '${existing.state}'. (Active sessions: ${sessions.size}/${limit})`,
        );
    if (sessions.size >= limit)
        return failure(
            `Maximum active MCP session limit (${limit}) reached. (Active sessions: ${sessions.size}/${limit})`,
        );

    // The factory resolves and authorizes explicit paths before broker dispatch.
    // Check the actual directory at launch so a missing cwd isn't mistaken for a missing command.
    if (cwd !== undefined) {
        try {
            if (!isAbsolute(cwd) || !statSync(cwd).isDirectory())
                return failure('Invalid cwd: expected a directory.');
        } catch (error) {
            return failure(`Invalid cwd: ${message(error)}`);
        }
    }

    const schemaValidator = new AjvJsonSchemaValidator();
    const client = new Client(
        { name: 'staff-mcp-proxy', version: STAFF_MCP_VERSION },
        {
            capabilities: {},
            versionNegotiation: { mode: 'auto' },
            inputRequired: { autoFulfill: false },
            jsonSchemaValidator: schemaValidator,
        },
    );
    const transport = new InPlaceStdioClientTransport({
        command,
        args,
        cwd,
        env: { ...process.env, ...env } as Record<string, string>,
    });
    const controller = new AbortController();
    const session: McpSession = {
        sessionId,
        state: 'starting',
        client,
        transport,
        controller,
        schemaValidator,
        toolsRevision: 0,
    };
    client.setNotificationHandler('notifications/tools/list_changed', () => {
        session.tools = undefined;
        session.toolsRevision++;
    });
    client.onclose = () => {
        if (sessions.get(sessionId) === session && session.state === 'ready') {
            void cleanupSession(session, 'exited').catch(() => {});
        }
    };
    const cancel = () => void cleanupSession(session).catch(() => {});
    signal.addEventListener('abort', cancel, { once: true });
    // Reserve both ID and quota synchronously, before any startup work or observer.
    sessions.set(sessionId, session);
    sessionsChanged();
    try {
        signal.throwIfAborted();
        controller.signal.throwIfAborted();
        session.connecting = client.connect(transport, { signal: controller.signal });
        // Discovery precedes the SDK request signal, so also interrupt our startup wait.
        const cancelled = Promise.withResolvers<never>();
        controller.signal.addEventListener('abort', () => cancelled.reject(controller.signal.reason), {
            once: true,
        });
        await Promise.race([session.connecting, cancelled.promise]);
        controller.signal.throwIfAborted();
        if (!client.transport || sessions.get(sessionId) !== session)
            throw new Error('MCP connection closed during startup.');
        session.state = 'ready';
        sessionsChanged();
        return snapshot(
            limit,
            `Successfully started and connected to MCP session '${sessionId}' via stdio. (Active sessions: ${sessions.size}/${limit})`,
        );
    } catch (error) {
        const detail = controller.signal.aborted ? '' : transport.diagnostics();
        const reason = `Failed to start MCP session '${sessionId}'.${detail}\n${message(error)}`;
        try {
            await cleanupSession(session);
        } catch (cleanupError) {
            return failure(
                `${reason}; cleanup failed: ${message(cleanupError)}. Session retained for cleanup retry.`,
            );
        }
        return failure(reason);
    } finally {
        session.connecting = undefined;
        signal.removeEventListener('abort', cancel);
    }
}

function remaining(deadline: number): number {
    const ms = Math.ceil(deadline - performance.now());
    if (ms <= 0) throw new Error('Request timed out.');
    return ms;
}

async function listAllTools(session: McpSession, signal: AbortSignal, deadline?: number): Promise<Tool[]> {
    if (session.tools && session.tools.expires > Date.now()) return session.tools.items;
    const revision = session.toolsRevision;
    const items: Tool[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    // Modern change events require a separate subscription, which we don't open.
    const unobservedChanges =
        session.client.getProtocolEra() === 'modern' &&
        session.client.getServerCapabilities()?.tools?.listChanged;
    let expires = unobservedChanges ? 0 : Date.now() + MAX_CACHE_TTL_MS;
    do {
        // The SDK auto-paginator can accept repeated pages. Never publish a partial list.
        signal.throwIfAborted();
        const started = Date.now();
        const page = await session.client.request(
            { method: 'tools/list', ...(cursor === undefined ? {} : { params: { cursor } }) },
            deadline === undefined ? { signal } : { signal, timeout: remaining(deadline) },
        );
        // Reuse only for the freshness explicitly granted by every page. No TTL means rediscover.
        expires = Math.min(expires, started + (typeof page.ttlMs === 'number' ? page.ttlMs : 0));
        for (const tool of page.tools) items.push(tool);
        cursor = page.nextCursor;
        if (cursor !== undefined) {
            if (seen.has(cursor))
                throw new Error(
                    `Cannot retrieve a complete tool list: repeated pagination cursor '${cursor}'.`,
                );
            seen.add(cursor);
            if (seen.size >= MAX_TOOL_PAGES)
                throw new Error(`Cannot retrieve a complete tool list: exceeded ${MAX_TOOL_PAGES} pages.`);
        }
    } while (cursor !== undefined);

    if (session.toolsRevision !== revision) throw new Error('MCP tool list changed during discovery.');
    for (const tool of items) {
        if (tool.outputSchema) session.schemaValidator.getValidator(tool.outputSchema);
    }
    if (expires > Date.now()) session.tools = { items, expires };
    return items;
}

function missingTool(sessionId: string, tool: string, tools: Tool[]): CallToolResult {
    const list = tools.length
        ? `Available tools: ${tools.map((t) => t.name).join(', ')}`
        : 'No available tools.';
    return failure(`Tool '${tool}' not found in session '${sessionId}'. ${list}`);
}

function explore(session: McpSession, tools: Tool[], toolName?: string, query?: string): CallToolResult {
    const { sessionId, client } = session;
    if (toolName) {
        const tool = tools.find((t) => t.name === toolName);
        if (tool) {
            return text(
                `Tool: ${tool.name}\nDescription: ${tool.description || 'N/A'}\n\nArguments Schema (JSON Schema):\n${JSON.stringify(tool.inputSchema, null, 2)}`,
            );
        }
        return missingTool(sessionId, toolName, tools);
    }

    const needle = query?.trim().toLowerCase();
    let output = `Session: ${sessionId}\n`;
    if (needle) {
        tools = tools.filter(
            (t) => t.name.toLowerCase().includes(needle) || t.description?.toLowerCase().includes(needle),
        );
    } else {
        const version = client.getServerVersion();
        if (version) output += `Server: ${version.name} v${version.version}\n`;
        const caps = Object.entries(client.getServerCapabilities() ?? {})
            .filter(([, value]) => value)
            .map(([name]) => name);
        if (caps.length) output += `Capabilities: ${caps.join(', ')}\n`;
        output += '\n';
        const instructions = client.getInstructions();
        if (instructions) output += `[Server Instructions]\n${instructions}\n\n`;
    }
    output += `Tools (${tools.length}):`;
    if (tools.length) output += `\n${tools.map(toolSummary).join('\n')}\nUse toolName for full input schema.`;
    return text(output);
}

function exitDetails(session: McpSession, since: number): string {
    return session.state === 'exited' ? session.transport.diagnostics(since) : '';
}

export async function runSessionRequest(
    request: SessionRequest,
    maxSessions: number,
    signal: AbortSignal,
): Promise<CallToolResult> {
    signal.throwIfAborted();
    if (request.type === 'manage') return manage(request.args, maxSessions, signal);
    const { sessionId } = request.args;
    const session = sessions.get(sessionId);
    if (!session)
        return failure(`MCP Session '${sessionId}' not found. Check active sessions with action: "list".`);
    if (session.state !== 'ready')
        return failure(`MCP Session '${sessionId}' is not ready. Current status: ${session.state}.`);
    const since = session.transport.stderrBytes;
    const timeoutMs = request.type === 'call' ? request.args.timeoutMs : undefined;
    const deadline = timeoutMs === undefined ? undefined : performance.now() + timeoutMs;
    let calling = false;
    try {
        const tools = await listAllTools(session, signal, deadline);
        signal.throwIfAborted();
        session.controller.signal.throwIfAborted();
        if (request.type === 'explore')
            return explore(session, tools, request.args.toolName, request.args.query);
        const { tool, arguments: args = {} } = request.args;
        const definition = tools.find((t) => t.name === tool);
        if (!definition) return missingTool(sessionId, tool, tools);
        // Pin output validation to this complete listing and disable SDK header-mismatch replay.
        const timeout = deadline === undefined ? MAX_CALL_TIMEOUT_MS : remaining(deadline);
        calling = true;
        return await session.client.callTool(
            { name: tool, arguments: args },
            { toolDefinition: definition, timeout, signal },
        );
    } catch (error) {
        const context = request.type === 'explore' ? 'explore session' : `call tool '${request.args.tool}'`;
        const detail = signal.aborted ? '' : exitDetails(session, since);
        const outcome = calling ? ' Outcome unknown; do not replay.' : '';
        return failure(`Failed to ${context}: ${message(error)}${outcome}${detail}`);
    }
}

export function registerMcpClientTools(
    server: McpServer,
    options: { maxSessions: number; broker?: SessionBroker; security?: SecurityManager } = { maxSessions: 5 },
): void {
    const security = options.security ?? new SecurityManager(process.cwd());
    async function run(request: SessionRequest, { mcpReq }: ServerContext) {
        const { signal, inputResponses, droppedInputResponseKeys, requestState } = mcpReq;
        if (
            inputResponses !== undefined ||
            droppedInputResponseKeys?.length ||
            requestState() !== undefined
        ) {
            return failure(
                'MCP session continuations are not supported. Check session state before continuing.',
            );
        }
        try {
            if (request.type === 'manage') {
                validateManage(request.args);
                if (request.args.cwd !== undefined)
                    request.args.cwd = security.validateDirectory(request.args.cwd);
            }
            if (!options.broker) return runSessionRequest(request, options.maxSessions, signal);
            return await invokeBroker(options.broker, request, signal);
        } catch (error) {
            return failure(error instanceof Error ? error.message : 'Session manager unavailable.');
        }
    }
    server.registerTool(
        'manage_mcp_session',
        {
            _meta,
            description:
                'Start a stdio MCP server with a new local sessionId and command, stop by sessionId, or list occupied slots. Reuse IDs only after cleanup.',
            inputSchema: sessionRequest.manage,
        },
        (args, ctx) => run({ type: 'manage', args }, ctx),
    );
    server.registerTool(
        'explore_mcp_session',
        {
            _meta,
            description:
                'List tool signatures (? means optional), filter by query, or give an exact toolName for the full input schema.',
            inputSchema: sessionRequest.explore,
        },
        (args, ctx) => run({ type: 'explore', args }, ctx),
    );
    server.registerTool(
        'call_mcp_session_tool',
        {
            _meta,
            description:
                'Call a nested MCP tool once with a JSON arguments object. Do not replay an interrupted call.',
            inputSchema: sessionRequest.call,
        },
        (args, ctx) => run({ type: 'call', args }, ctx),
    );
}

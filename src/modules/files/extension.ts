import * as fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { z } from 'zod';
import { ProtocolError } from '@modelcontextprotocol/server';
import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import {
    FileCore,
    FileError,
    fileError,
    fail,
    mimeType,
    utf8,
    relativePath,
} from './file-core.js';
import { TransferManager } from './transfers.js';
import {
    DATA,
    FILES,
    parse as parseExtension,
    operationId,
    supports,
    isModernRequest,
} from '../../extensions/protocol.js';
import { FILE_MANAGER, readAppResource } from '../../extensions/apps.js';
import {
    TEXT_AUTO_LIMIT,
    TEXT_LIMIT,
    TEXT_PREVIEW_LIMIT,
} from './text-limits.js';
import type { SkillResources } from '../skills/index.js';

const RESOURCE_LIMIT = 256 * 1024;
// Keep escaped results below the SDK's 10 MiB stdio buffer, including envelope.
const TEXT_RESULT_WIRE_LIMIT = 10 * 1024 * 1024 - 64 * 1024;
const pathField = z.string();
const rootPath = { rootId: z.string().default('main'), path: pathField };
const expected = z.string().min(1).optional();
const archiveJob = z.object({ jobId: z.uuid() }).strict();
const noParams = z.object({}).strict();
const params = {
    archiveStart: z.object(rootPath).strict(),
    archiveStatus: archiveJob,
    archiveCancel: archiveJob,
    roots: noParams,
    initialDirectory: noParams,
    list: z
        .object({
            ...rootPath,
            path: pathField.default(''),
            cursor: z.string().optional(),
            limit: z.number().int().min(1).max(500).default(100),
        })
        .strict(),
    stat: z
        .object({ ...rootPath, includeVersion: z.boolean().default(false) })
        .strict(),
    openText: z
        .object({ ...rootPath, confirmed: z.boolean().default(false) })
        .strict(),
    readText: z
        .object({
            ...rootPath,
            maxBytes: z
                .number()
                .int()
                .min(1)
                .max(TEXT_PREVIEW_LIMIT)
                .default(TEXT_LIMIT),
        })
        .strict(),
    saveText: z
        .object({
            ...rootPath,
            text: z.string(),
            expectedVersion: z.string().min(1),
        })
        .strict(),
    createFile: z
        .object({ ...rootPath, text: z.string().default('') })
        .strict(),
    mkdir: z.object(rootPath).strict(),
    move: z
        .object({
            rootId: z.string(),
            from: pathField,
            to: pathField,
            expectedVersion: expected,
        })
        .strict(),
    delete: z
        .object({
            ...rootPath,
            recursive: z.boolean().default(false),
            expectedVersion: expected,
        })
        .strict(),
};
function parse<T extends z.ZodTypeAny>(schema: T, data: unknown): z.infer<T> {
    const parsed = schema.safeParse(data ?? {});
    if (!parsed.success)
        throw new FileError(
            'INVALID_PARAMS',
            parsed.error.issues
                .map(
                    (issue) =>
                        `${issue.path.join('.') || 'params'}: ${issue.message}`,
                )
                .join('; '),
            -32602,
        );
    return parsed.data;
}
function rpc(error: unknown) {
    if (error instanceof ProtocolError) return error;
    const e = fileError(error);
    return new ProtocolError(e.rpcCode, e.message, {
        code: e.code,
        ...(e.phase ? { phase: e.phase } : {}),
    });
}

function checkedTextResult<T extends { size: number }>(result: T): T {
    // Valid UTF-8 text can still double in size when JSON-escaped.
    // Small reads cannot reach this budget; avoid serializing them twice.
    if (
        result.size > 4 * 1024 * 1024 &&
        Buffer.byteLength(JSON.stringify(result), 'utf8') >
            TEXT_RESULT_WIRE_LIMIT
    )
        fail(
            'TOO_LARGE',
            'Escaped text exceeds the RPC response budget; download the file instead',
        );
    return result;
}

export function resourceUri(rootId: string, file: string): string {
    relativePath(file);
    return `staff-file://${rootId}/${file.split('/').map(encodeURIComponent).join('/')}`;
}
function resource(uri: string) {
    const match = /^staff-file:\/\/([a-z0-9-]+)\/(.*)$/.exec(uri);
    if (!match)
        throw new FileError(
            'INVALID_URI',
            'Invalid staff file resource URI',
            -32602,
        );
    let components: string[];
    try {
        components = match[2]
            .split('/')
            .map((component) => decodeURIComponent(component));
    } catch {
        throw new FileError('INVALID_URI', 'Invalid URI encoding', -32602);
    }
    // Decode exactly once, per component: encoded separators cannot create new
    // components. Double-encoded '%' names remain literal filesystem names.
    if (components.some((component) => component.includes('/')))
        throw new FileError(
            'INVALID_URI',
            'Encoded separators are not accepted',
            -32602,
        );
    const file = relativePath(components.join('/'));
    if (resourceUri(match[1], file) !== uri)
        throw new FileError(
            'INVALID_URI',
            'Resource URI must use canonical component encoding',
            -32602,
        );
    return { rootId: match[1], file };
}

/** The same admission boundary for legacy subscribe and pre-instance modern listen. */
export async function validateFileResourceSubscription(
    core: FileCore,
    uri: string,
) {
    try {
        const entry = resource(uri);
        await core.resolve(entry.rootId, entry.file);
    } catch (error) {
        throw rpc(error);
    }
}

/** Bind invalidation dependencies without owning protocol subscriptions or delivery. */
export function subscribeFileResourceUpdates(
    core: FileCore,
    uris: () => Iterable<string>,
    publish: (uri: string) => void,
): () => void {
    const notify = (rootId: string, changedPath: string) => {
        for (const uri of new Set(uris())) {
            const entry = resource(uri);
            if (entry.rootId !== rootId) continue;
            if (
                entry.file === changedPath ||
                entry.file.startsWith(`${changedPath}/`) ||
                entry.file === '' ||
                changedPath.startsWith(`${entry.file}/`)
            )
                publish(uri);
        }
    };
    core.listeners.add(notify);
    return () => {
        core.listeners.delete(notify);
    };
}

/** One business owner: connection-scoped DATA1 or explicitly controlled HTTP DATA2. */
export class FileManagerSession {
    readonly transfers: TransferManager;
    initialized = false;
    closed = false;
    constructor(
        core: FileCore,
        private readonly server: McpServer | undefined,
        runtimeDirectory: string,
        requireData: () => void,
    ) {
        this.transfers = new TransferManager(core, runtimeDirectory, () => {
            if (this.closed) fail('STALE_CONNECTION', 'File session closed');
            requireData();
        });
    }
    initialize() {
        if (this.closed || this.initialized) return;
        this.initialized = true;
    }
    supports(extension: string, ctx: ServerContext) {
        return (
            !this.closed &&
            this.server !== undefined &&
            (this.initialized || isModernRequest(ctx)) &&
            supports(this.server, extension, ctx)
        );
    }
    requireExtension(extension: string, ctx: ServerContext) {
        if (!this.supports(extension, ctx))
            fail(
                'CAPABILITY_UNAVAILABLE',
                'Extension version 1 is unavailable on this initialized session',
            );
    }
    close() {
        this.closed = true;
        this.initialized = false;
        return this.transfers.close();
    }
}

/** Standard MCP resources work without creating optional extension sessions. */
export function registerFileResources(
    server: McpServer,
    core: FileCore,
    readApp?: (
        uri: string,
        ctx: ServerContext,
    ) => ReturnType<typeof readAppResource>,
    resourceSubscriptions?: () => Iterable<string>,
    modern = false,
    externalResourceNotifications = false,
    skills?: SkillResources,
) {
    const protocol = server.server;
    const subscriptions = new Set<string>();
    let closed = false;
    let initialized = false;
    const previousInitialized = protocol.oninitialized;
    protocol.oninitialized = () => {
        initialized = true;
        previousInitialized?.();
    };
    const guarded =
        <T, R>(handler: (request: T, ctx: ServerContext) => Promise<R>) =>
        async (request: T, ctx: ServerContext) => {
            try {
                if (ctx.mcpReq.signal.aborted)
                    fail('STALE_CONNECTION', 'Request connection closed');
                return await handler(request, ctx);
            } catch (e) {
                throw rpc(e);
            }
        };
    protocol.setRequestHandler(
        'resources/list',
        guarded(async (request) => {
            if (request.params?.cursor !== undefined)
                fail('INVALID_CURSOR', 'Resource list has no further pages');
            // Paths are selected in the file App or addressed through the root's
            // template. Keep this standard method without scanning the filesystem.
            return { resources: [] };
        }),
    );
    protocol.setRequestHandler(
        'resources/templates/list',
        guarded(async (request) => {
            if (request.params?.cursor)
                fail(
                    'INVALID_CURSOR',
                    'Resource templates have no further pages',
                );
            return {
                resourceTemplates: [
                    ...core.roots().roots.map((root) => ({
                        uriTemplate: `staff-file://${root.rootId}/{+path}`,
                        name: `${root.name} files`,
                        description:
                            'Actual root-relative files (256 KiB maximum) or directory manifests. Encode each path component once.',
                    })),
                    ...(skills ? [skills.template] : []),
                ],
            };
        }),
    );
    protocol.setRequestHandler(
        'resources/read',
        guarded(async (request, ctx) => {
            const uri = request.params.uri;
            const app = await readApp?.(uri, ctx);
            if (app) return app;
            const skill = await skills?.readResource(uri);
            if (skill) return skill;
            const entry = resource(uri);
            const full = await core.resolve(entry.rootId, entry.file);
            if ((await fs.lstat(full)).isDirectory()) {
                const listing = await core.list(entry.rootId, entry.file);
                const text = JSON.stringify({
                    rootId: entry.rootId,
                    path: entry.file,
                    ...listing,
                });
                if (Buffer.byteLength(text) > RESOURCE_LIMIT)
                    fail('TOO_LARGE', 'Resource limit is 256 KiB');
                return {
                    contents: [{ uri, mimeType: 'application/json', text }],
                };
            }
            const bytes = await core.readBytes(
                entry.rootId,
                entry.file,
                RESOURCE_LIMIT,
            );
            const type = mimeType(entry.file);
            let text: string | undefined;
            try {
                text = utf8(bytes);
            } catch (e) {
                if (!(e instanceof FileError && e.code === 'BINARY_FILE'))
                    throw e;
            }
            const textual =
                type.startsWith('text/') ||
                ['application/json', 'image/svg+xml'].includes(type);
            if (textual && text === undefined)
                fail('BINARY_FILE', 'Text resource is not valid UTF-8');
            const binary =
                type.startsWith('image/') && type !== 'image/svg+xml';
            return {
                contents: [
                    text !== undefined && !binary
                        ? {
                              uri,
                              mimeType:
                                  type === 'application/octet-stream'
                                      ? 'text/plain'
                                      : type,
                              text,
                          }
                        : {
                              uri,
                              mimeType: type,
                              blob: bytes.toString('base64'),
                          },
                ],
            };
        }),
    );
    protocol.setRequestHandler(
        'resources/subscribe',
        guarded(async (request) => {
            await validateFileResourceSubscription(core, request.params.uri);
            if (closed)
                fail(
                    'STALE_CONNECTION',
                    'Resource subscription connection closed',
                );
            subscriptions.add(request.params.uri);
            return {};
        }),
    );
    protocol.setRequestHandler(
        'resources/unsubscribe',
        guarded(async (request) => {
            resource(request.params.uri);
            subscriptions.delete(request.params.uri);
            return {};
        }),
    );
    const connect = server.connect.bind(server);
    server.connect = async (transport) => {
        closed = false;
        initialized = false;
        // HTTP owns one long-lived factory listener; stdio/reverse keep the
        // dependency accessor on their physical connection's server instance.
        const unsubscribe = externalResourceNotifications
            ? undefined
            : subscribeFileResourceUpdates(
                  core,
                  () => {
                      if (closed || (!modern && !initialized)) return [];
                      if (modern) return resourceSubscriptions?.() ?? [];
                      return subscriptions;
                  },
                  (uri) => {
                      void protocol
                          .sendResourceUpdated({ uri })
                          .catch(() => {});
                  },
              );
        const cleanup = () => {
            closed = true;
            initialized = false;
            subscriptions.clear();
            unsubscribe?.();
        };
        const previousClose = transport.onclose;
        transport.onclose = () => {
            cleanup();
            previousClose?.();
        };
        try {
            await connect(transport);
        } catch (error) {
            cleanup();
            throw error;
        }
        if (server.server.transport !== transport) cleanup();
    };
}

export interface FileManagerRequestResolver {
    resolve(
        input: unknown,
        ctx: ServerContext,
        method: string,
        required: readonly string[],
    ): {
        session: FileManagerSession;
        params: unknown;
        run?<T>(operation: () => Promise<T>): Promise<T>;
    };
}

export function registerFileManager(
    server: McpServer,
    core: FileCore,
    runtimeDirectory: string,
    options?: FileManagerRequestResolver,
) {
    let session: FileManagerSession | undefined;
    const protocol = server.server;
    const previousInitialized = protocol.oninitialized;
    protocol.oninitialized = () => {
        session?.initialize();
        previousInitialized?.();
    };
    function current() {
        if (!session || session.closed)
            fail(
                'EXTENSION_NOT_NEGOTIATED',
                'No initialized file-manager session',
            );
        return session;
    }
    function requireExtension(ctx: ServerContext, extension = FILES) {
        current().requireExtension(extension, ctx);
    }
    function select(
        input: unknown,
        ctx: ServerContext,
        method: string,
        required: readonly string[],
    ): ReturnType<FileManagerRequestResolver['resolve']> {
        if (options) return options.resolve(input, ctx, method, required);
        for (const extension of required) requireExtension(ctx, extension);
        return { session: current(), params: input };
    }
    const guarded =
        <T, R>(handler: (request: T, ctx: ServerContext) => Promise<R>) =>
        async (request: T, ctx: ServerContext) => {
            try {
                if (ctx.mcpReq.signal.aborted)
                    fail('STALE_CONNECTION', 'Request connection closed');
                return await handler(request, ctx);
            } catch (e) {
                throw rpc(e);
            }
        };
    async function extensionCall(
        method: keyof typeof params,
        input: unknown,
        transfers: TransferManager,
    ) {
        // Separate parse calls preserve the exact shape/types for every public method.
        switch (method) {
            case 'archiveStart': {
                const p = parse(params.archiveStart, input);
                return transfers.archiveStart(p.rootId, p.path);
            }
            case 'archiveStatus':
                return transfers.archiveStatus(parse(archiveJob, input).jobId);
            case 'archiveCancel':
                return transfers.archiveCancel(parse(archiveJob, input).jobId);
            case 'roots':
                parse(params.roots, input);
                return core.roots();
            case 'initialDirectory': {
                parse(params.initialDirectory, input);
                const { roots } = core.roots();
                if (!roots.length) return { roots };
                const { rootId } = roots[0];
                try {
                    const page = await core.list(rootId, '');
                    return { roots, initialPage: { rootId, ...page } };
                } catch (error) {
                    // A failed first listing must not hide the other roots.
                    const { code, message } = fileError(error);
                    return {
                        roots,
                        initialPage: { rootId, error: { code, message } },
                    };
                }
            }
            case 'list': {
                const p = parse(params.list, input);
                return core.list(p.rootId, p.path, p.cursor, p.limit);
            }
            case 'stat': {
                const p = parse(params.stat, input);
                return core.stat(p.rootId, p.path, p.includeVersion);
            }
            case 'openText': {
                const { rootId, path, confirmed } = parse(
                    params.openText,
                    input,
                );
                const maxBytes = confirmed
                    ? TEXT_PREVIEW_LIMIT
                    : TEXT_AUTO_LIMIT;
                const metadata = async () => {
                    const stat = await core.stat(rootId, path);
                    if (!stat.operations.read)
                        fail('NOT_FILE', 'Expected a regular file');
                    return { size: stat.size, readOnly: stat.readOnly };
                };
                const stat = await metadata();
                if (stat.size > maxBytes) return stat;
                let content;
                try {
                    content = await core.readText(rootId, path, maxBytes);
                } catch (error) {
                    // The opened file may have grown after stat. Never retry the read.
                    if (
                        error instanceof FileError &&
                        error.code === 'TOO_LARGE'
                    )
                        return metadata();
                    throw error;
                }
                return checkedTextResult({
                    ...content,
                    readOnly: stat.readOnly,
                });
            }
            case 'readText': {
                const p = parse(params.readText, input);
                return checkedTextResult(
                    await core.readText(p.rootId, p.path, p.maxBytes),
                );
            }
            case 'saveText': {
                const p = parse(params.saveText, input);
                return core.saveText(
                    p.rootId,
                    p.path,
                    p.text,
                    p.expectedVersion,
                );
            }
            case 'createFile': {
                const p = parse(params.createFile, input);
                return core.createFile(p.rootId, p.path, p.text);
            }
            case 'mkdir': {
                const p = parse(params.mkdir, input);
                return core.mkdir(p.rootId, p.path);
            }
            case 'move': {
                const p = parse(params.move, input);
                return core.move(p.rootId, p.from, p.to, p.expectedVersion);
            }
            case 'delete': {
                const p = parse(params.delete, input);
                return core.delete(
                    p.rootId,
                    p.path,
                    p.recursive,
                    p.expectedVersion,
                );
            }
        }
    }
    for (const method of Object.keys(params) as (keyof typeof params)[]) {
        protocol.setRequestHandler(
            `${FILE_MANAGER}/${method}`,
            { params: z.unknown().optional() },
            guarded(async (input, ctx) => {
                const required = method.startsWith('archive')
                    ? [FILES, DATA]
                    : [FILES];
                const selected = select(input, ctx, method, required);
                const operation = () =>
                    extensionCall(
                        method,
                        selected.params,
                        selected.session.transfers,
                    );
                return selected.run ? selected.run(operation) : operation();
            }),
        );
    }
    const digest = z.string().regex(/^[a-f0-9]{64}$/);
    const transferParams = {
        roots: z.object({}).strict(),
        resolve: z.object({ uri: z.string().min(1).max(8192) }).strict(),
        stat: z
            .object({
                rootId: z.string().min(1),
                path: z.string().min(1),
            })
            .strict(),
        prepare: z
            .object({
                operationId,
                mode: z.enum(['read', 'write']),
                archive: z.literal('zip').optional(),
                archiveJobId: z.uuid().optional(),
                rootId: z.string().min(1),
                path: z.string().min(1),
                size: z.number().int().nonnegative().safe().optional(),
                sha256: digest.optional(),
                overwrite: z.boolean().optional(),
                expectedVersion: expected,
            })
            .strict(),
        status: z.object({ operationId }).strict(),
        commit: z
            .object({
                operationId,
                transferId: z.string().min(1),
                sha256: digest,
            })
            .strict(),
        cancel: z.object({ operationId }).strict(),
        release: z.object({ operationId }).strict(),
        renew: z.object({ operationId }).strict(),
    };
    async function resolveUri(uri: string) {
        let url: URL;
        let full: string;
        try {
            url = new URL(uri);
            if (
                url.protocol !== 'file:' ||
                (url.hostname && url.hostname !== 'localhost') ||
                url.search ||
                url.hash ||
                url.username ||
                url.password ||
                url.port
            )
                fail('INVALID_PARAMS', 'Expected a local file URI');
            full = fileURLToPath(url);
        } catch {
            return fail('INVALID_PARAMS', 'Expected a local file URI');
        }
        // Longest matching root is deterministic for overlapping allowed directories.
        const roots = core
            .roots()
            .roots.map((root) => core.root(root.rootId))
            .sort((a, b) => b.directory.length - a.directory.length);
        for (const root of roots) {
            const relative = path.relative(root.directory, full);
            if (
                path.isAbsolute(relative) ||
                relative === '..' ||
                relative.startsWith(`..${path.sep}`)
            )
                continue;
            const file = relative.split(path.sep).join('/');
            // Resolve again through FileCore: no relaxation of symlink/private-area checks.
            await core.resolve(root.rootId, file, { missing: true });
            return { rootId: root.rootId, path: file };
        }
        return fail('OUTSIDE_ROOT', 'File URI is outside allowed roots');
    }
    for (const method of Object.keys(
        transferParams,
    ) as (keyof typeof transferParams)[]) {
        protocol.setRequestHandler(
            `${FILES}/v1/${method}`,
            { params: z.unknown().optional() },
            guarded(async (input, ctx) => {
                const required =
                    method === 'prepare' ||
                    method === 'commit' ||
                    method === 'renew'
                        ? [FILES, DATA]
                        : [FILES];
                const selected = select(input, ctx, method, required);
                input = selected.params;
                const transfers = selected.session.transfers;
                switch (method) {
                    case 'roots':
                        parseExtension(transferParams.roots, input);
                        return core.roots();
                    case 'resolve':
                        return resolveUri(
                            parseExtension(transferParams.resolve, input).uri,
                        );
                    case 'stat': {
                        const p = parseExtension(transferParams.stat, input);
                        const stat = await core.stat(p.rootId, p.path, true);
                        if (!stat.operations.read || stat.version === undefined)
                            fail('NOT_FILE', 'Expected a regular file');
                        return { version: stat.version };
                    }
                    case 'prepare':
                        return transfers.prepare(
                            parseExtension(transferParams.prepare, input),
                        );
                    case 'status':
                        return transfers.status(
                            parseExtension(transferParams.status, input)
                                .operationId,
                        );
                    case 'commit': {
                        const p = parseExtension(transferParams.commit, input);
                        return transfers.commit(
                            p.operationId,
                            p.transferId,
                            p.sha256,
                        );
                    }
                    case 'renew':
                        return transfers.renew(
                            parseExtension(transferParams.renew, input)
                                .operationId,
                        );
                    case 'cancel':
                        return transfers.release(
                            parseExtension(transferParams.cancel, input)
                                .operationId,
                        );
                    case 'release':
                        return transfers.release(
                            parseExtension(transferParams.release, input)
                                .operationId,
                        );
                }
            }),
        );
    }
    return (requireData: () => void) => {
        if (session && !session.closed)
            throw new Error(
                'Previous file-manager transport is still connected',
            );
        session = new FileManagerSession(
            core,
            server,
            runtimeDirectory,
            requireData,
        );
        return session;
    };
}

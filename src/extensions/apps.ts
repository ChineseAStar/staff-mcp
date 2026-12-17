import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
    APPS,
    DATA,
    FILES,
    TERMINAL,
    STREAMS,
    parse,
    extensionError,
    supportsStreamReuse,
} from './protocol.js';

export const FILE_UI_URI = 'ui://staff-file-manager/v1/index.html';
export const TERMINAL_UI_URI = 'ui://staff-mcp/terminal';
export const FILE_MANAGER = 'cc.qqxing/file-manager';

const APP_HTML_LIMIT = 16 * 1024 * 1024;
// Reserve space for the resources/read envelope in a 4 MiB reverse POST.
const APP_TEXT_WIRE_LIMIT = 4 * 1024 * 1024 - 64 * 1024;
const readChunkParams = z
    .object({
        uri: z.string(),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
        offset: z.number().int().nonnegative(),
        length: z
            .number()
            .int()
            .min(1)
            .max(384 * 1024),
    })
    .strict();

type RequireExtension = (extension: string, ctx: ServerContext) => void;

const files = {
    id: 'files',
    scope: 'workspace',
    title: '文件管理器',
    icon: 'folder',
    resourceUri: FILE_UI_URI,
    mimeType: 'text/html',
    bridgeVersion: 1,
    requiredExtensions: { [FILES]: 1, [DATA]: 1 },
    methods: [
        'initialDirectory',
        'openText',
        'roots',
        'list',
        'stat',
        'readText',
        'saveText',
        'createFile',
        'mkdir',
        'move',
        'delete',
        'archiveStart',
        'archiveStatus',
        'archiveCancel',
    ].map((method) => `${FILE_MANAGER}/${method}`),
    capabilities: {
        files: { version: 1, upload: true, download: true },
    },
};
const terminal = {
    id: 'terminal',
    title: '终端',
    icon: 'terminal',
    resourceUri: TERMINAL_UI_URI,
    mimeType: 'text/html',
    bridgeVersion: 1,
    scope: 'chat',
    methods: [],
    requiredExtensions: { [STREAMS]: 1, [DATA]: 1 },
    capabilities: {
        streams: {
            version: 1,
            purpose: TERMINAL,
            create: `${TERMINAL}/v1/create`,
            renew: `${TERMINAL}/v1/renew`,
            status: `${TERMINAL}/v1/status`,
            close: `${TERMINAL}/v1/close`,
            commands: {
                resize: `${TERMINAL}/v1/resize`,
                terminate: `${TERMINAL}/v1/terminate`,
            },
        },
    },
};

// Only the two bundled immutable documents are shared, never workspace data.
async function loadDocument(name: 'file-manager' | 'terminal') {
    const bytes = await fs.readFile(
        new URL(`../${name}/ui/index.html`, import.meta.url),
    );
    if (bytes.length > APP_HTML_LIMIT)
        extensionError('TOO_LARGE', 'App HTML exceeds 16 MiB');
    if (!isUtf8(bytes))
        extensionError('INVALID_UTF8', 'App HTML must be UTF-8');

    const resourceSha256 = createHash('sha256').update(bytes).digest('hex');
    if (bytes.length <= APP_TEXT_WIRE_LIMIT) {
        const text = bytes.toString('utf8');
        if (Buffer.byteLength(JSON.stringify(text)) <= APP_TEXT_WIRE_LIMIT)
            return { metadata: { resourceSha256 }, text };
    }
    return {
        metadata: {
            resourceSha256,
            resourceChunks: { version: 1, bytes: bytes.length },
        },
        bytes,
    };
}

const documents = new Map<string, ReturnType<typeof loadDocument>>();
function appDocument(name: 'file-manager' | 'terminal') {
    let document = documents.get(name);
    if (!document) {
        document = loadDocument(name).catch((error) => {
            documents.delete(name);
            throw error;
        });
        documents.set(name, document);
    }
    return document;
}

// A missing document must not take the other App out of the catalog.
async function resourceMetadata(name: 'file-manager' | 'terminal') {
    return (await appDocument(name).catch(() => undefined))?.metadata;
}

export function registerApps(
    server: McpServer,
    requireExtension: RequireExtension,
    terminalAvailable: () => boolean,
    negotiated: (extension: string, ctx: ServerContext) => boolean,
    dataVersion = 1,
) {
    function checkConnection(ctx: ServerContext) {
        if (ctx.mcpReq.signal.aborted)
            extensionError(
                'STALE_CONNECTION',
                'Apps request connection closed',
            );
    }

    server.server.setRequestHandler(
        `${APPS}/v1/list`,
        { params: z.unknown().optional() },
        async (input, ctx) => {
            checkConnection(ctx);
            parse(z.object({}).strict(), input);
            requireExtension(APPS, ctx);
            return {
                apps: [
                    ...(negotiated(FILES, ctx)
                        ? [
                              {
                                  ...files,
                                  ...(await resourceMetadata('file-manager')),
                                  requiredExtensions: {
                                      [FILES]: 1,
                                      [DATA]: dataVersion,
                                  },
                              },
                          ]
                        : []),
                    ...(terminalAvailable() && negotiated(STREAMS, ctx)
                        ? [
                              {
                                  ...terminal,
                                  ...(await resourceMetadata('terminal')),
                                  capabilities: {
                                      streams: {
                                          ...terminal.capabilities.streams,
                                          ...(supportsStreamReuse(server, ctx)
                                              ? { reuse: true }
                                              : {}),
                                      },
                                  },
                                  requiredExtensions: {
                                      [STREAMS]: 1,
                                      [DATA]: dataVersion,
                                  },
                              },
                          ]
                        : []),
                ],
            };
        },
    );
    server.server.setRequestHandler(
        `${APPS}/v1/readChunk`,
        { params: z.unknown().optional() },
        async (input, ctx) => {
            checkConnection(ctx);
            const { uri, sha256, offset, length } = parse(
                readChunkParams,
                input,
            );
            const document = await authorizedDocument(
                uri,
                requireExtension,
                terminalAvailable(),
                ctx,
            );
            if (!document?.bytes)
                extensionError(
                    'CAPABILITY_UNAVAILABLE',
                    'App resource is not available for chunked reads',
                );
            if (sha256 !== document.metadata.resourceSha256)
                extensionError('HASH_MISMATCH', 'App resource digest differs');
            if (offset + length > document.bytes.length)
                extensionError(
                    'INVALID_RANGE',
                    'Chunk exceeds App resource size',
                );
            return {
                offset,
                data: document.bytes.toString(
                    'base64',
                    offset,
                    offset + length,
                ),
            };
        },
    );
}

async function authorizedDocument(
    uri: string,
    requireExtension: RequireExtension,
    terminalAvailable: boolean,
    ctx: ServerContext,
) {
    if (uri !== FILE_UI_URI && uri !== TERMINAL_UI_URI) return undefined;
    requireExtension(APPS, ctx);
    const terminal = uri === TERMINAL_UI_URI;
    requireExtension(terminal ? STREAMS : FILES, ctx);
    if (terminal && !terminalAvailable) return undefined;
    return appDocument(terminal ? 'terminal' : 'file-manager');
}

export async function readAppResource(
    uri: string,
    requireExtension: RequireExtension,
    terminalAvailable: boolean,
    ctx: ServerContext,
) {
    const document = await authorizedDocument(
        uri,
        requireExtension,
        terminalAvailable,
        ctx,
    );
    if (!document) return undefined;
    if (document.bytes)
        extensionError(
            'TOO_LARGE',
            `App resource requires ${APPS}/v1/readChunk`,
        );
    return { contents: [{ uri, mimeType: 'text/html', text: document.text }] };
}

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

const files = {
    id: 'files',
    scope: 'workspace',
    title: '文件管理器',
    icon: 'folder',
    resourceUri: FILE_UI_URI,
    mimeType: 'text/html',
    bridgeVersion: 1,
    deepLink: { version: 1, routes: ['/main/{+path}'] },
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
    const text = await fs.readFile(
        new URL(`../${name}/ui/index.html`, import.meta.url),
        'utf8',
    );
    return {
        text,
        resourceSha256: createHash('sha256').update(text).digest('hex'),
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
async function resourceDigest(name: 'file-manager' | 'terminal') {
    return (await appDocument(name).catch(() => undefined))?.resourceSha256;
}

export function registerApps(
    server: McpServer,
    requireExtension: (extension: string, ctx: ServerContext) => void,
    terminalAvailable: () => boolean,
    negotiated: (extension: string, ctx: ServerContext) => boolean,
    dataVersion = 1,
) {
    server.server.setRequestHandler(
        `${APPS}/v1/list`,
        { params: z.unknown().optional() },
        async (input, ctx) => {
            if (ctx.mcpReq.signal.aborted)
                extensionError(
                    'STALE_CONNECTION',
                    'Apps request connection closed',
                );
            parse(z.object({}).strict(), input);
            requireExtension(APPS, ctx);
            return {
                apps: [
                    ...(negotiated(FILES, ctx)
                        ? [
                              {
                                  ...files,
                                  resourceSha256:
                                      await resourceDigest('file-manager'),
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
                                  resourceSha256:
                                      await resourceDigest('terminal'),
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
}

export async function readAppResource(
    uri: string,
    requireExtension: (extension: string, ctx: ServerContext) => void,
    terminalAvailable: boolean,
    ctx: ServerContext,
) {
    if (uri !== FILE_UI_URI && uri !== TERMINAL_UI_URI) return undefined;
    requireExtension(APPS, ctx);
    const terminal = uri === TERMINAL_UI_URI;
    requireExtension(terminal ? STREAMS : FILES, ctx);
    if (terminal && !terminalAvailable) return undefined;
    const { text } = await appDocument(terminal ? 'terminal' : 'file-manager');
    return { contents: [{ uri, mimeType: 'text/html', text }] };
}

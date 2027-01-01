import { McpServer } from '@modelcontextprotocol/server';
import type {
    McpRequestContext,
    ServerNotifier,
} from '@modelcontextprotocol/server';
import { SecurityManager } from './security.js';
import { registerFileTools } from './modules/files/tools.js';
import { CommandOwners } from './modules/commands/index.js';
import { registerSkills, watchProjectSkills } from './modules/skills/index.js';
import { registerTeams } from './modules/teams/extension.js';
import {
    brokerOwner,
    type SessionBroker,
} from './modules/mcp-sessions/broker.js';
import {
    closeSessions,
    onSessionsChanged,
    registerMcpClientTools,
} from './modules/mcp-sessions/tools.js';
import { getMcpInstructions } from './modules/system/instructions.js';
import * as path from 'node:path';
import { accessSync, constants, statSync } from 'node:fs';
import { FileCore } from './modules/files/file-core.js';
import { EXTENSIONS, manifest } from './extensions/protocol.js';
import { installExtensions } from './extensions/runtime.js';
import type { HttpDataBindings } from './extensions/HttpDataBindings.js';
import { loadTerminalRuntime } from './modules/terminal/pty.js';
import { TerminalStore } from './modules/terminal/store.js';
import {
    registerFileResources,
    subscribeFileResourceUpdates,
    validateFileResourceSubscription,
} from './modules/files/extension.js';
import { readAppResource } from './extensions/apps.js';
import { resolveExtensionOptions } from './extensions/config.js';
import type { ExtensionOptions } from './extensions/config.js';
export type { ExtensionOptions } from './extensions/config.js';

export interface ServerFactoryContext extends McpRequestContext {
    notify?: ServerNotifier;
    resourceSubscriptions?: () => Iterable<string>;
    externalResourceNotifications?: boolean;
    httpDataBindings?: HttpDataBindings;
}

export interface ServerFactory {
    (context?: ServerFactoryContext): McpServer;
    close?: () => Promise<void>;
    attachSessionOwner?: () => Promise<void>;
    onSessionsChanged?: (callback: () => void) => () => void;
    // Optional for minimal/non-file factories used by connection owners.
    validateResourceSubscription?: (uri: string) => Promise<void>;
    subscribeCatalogUpdates?: (notify: ServerNotifier) => () => void;
    subscribeResourceUpdates?: (
        uris: () => Iterable<string>,
        publish: (uri: string) => void,
    ) => () => void;
}

/**
 * Creates and initializes a new McpServer with all functional tools.
 * @param name The server's identification name.
 * @param version The server's version.
 * @param workingDir The working directory for the server.
 * @param allowedDirs Additional directories for the SecurityManager.
 * @param profile The active profile for skills and instructions.
 * @param maxMcpSessions Maximum concurrent MCP sessions allowed.
 * @returns An initialized McpServer instance.
 */
export function createServerFactory(
    name: string,
    version: string,
    workingDir: string,
    allowedDirs: string[],
    profile: string = 'default',
    maxMcpSessions: number = 5,
    extensions: ExtensionOptions = {},
    privateDirectoryAliases: string[] = [],
    broker?: SessionBroker,
): ServerFactory {
    const options = resolveExtensionOptions(extensions);
    const security = new SecurityManager(workingDir, allowedDirs);
    const sandbox = security.getAllowedDirs();
    const runtimeDirectory = path.join(
        security.getWorkingDir(),
        '.staff',
        'file-manager',
    );
    // Shared across all sessions from this factory, including ordinary tool writes.
    const standardCore = new FileCore(
        sandbox.map((directory, index) => ({
            rootId: index === 0 ? 'main' : `allowed-${index}`,
            name:
                index === 0
                    ? 'Workspace'
                    : path.basename(directory) || directory,
            readOnly: false,
            directory,
        })),
        runtimeDirectory,
        undefined,
        privateDirectoryAliases,
        security.mode === 'container' ? 'container' : 'roots',
    );

    // Generate instructions with system-specific details (OS, shell, etc.)
    const instructions = getMcpInstructions(workingDir, security);

    let filesCore: FileCore | undefined;
    if (options.enabled.includes('files')) {
        let rootsAvailable = true;
        const fileRoots = sandbox.map((directory, index) => ({
            rootId: index === 0 ? 'main' : `extra${index}`,
            directory,
        }));
        for (const root of fileRoots) {
            try {
                if (!statSync(root.directory).isDirectory()) {
                    console.error(
                        `[staff-mcp] Warning: Files extension unavailable: root "${root.rootId}" is not a directory.`,
                    );
                    rootsAvailable = false;
                    break;
                }
                accessSync(root.directory, constants.R_OK | constants.X_OK);
            } catch (error) {
                // Only optional root I/O is recoverable. Parameter validation and
                // required standardCore construction stay outside this boundary.
                const code = (error as NodeJS.ErrnoException)?.code;
                if (!code) throw error;
                console.error(
                    `[staff-mcp] Warning: Files extension unavailable: root "${root.rootId}" cannot be accessed (${code}).`,
                );
                rootsAvailable = false;
                break;
            }
        }
        if (rootsAvailable)
            filesCore = new FileCore(
                fileRoots.map((root) => ({
                    ...root,
                    name: root.rootId === 'main' ? 'Workspace' : root.rootId,
                    readOnly: false,
                })),
                runtimeDirectory,
                standardCore,
            );
    }
    const terminalRuntime = options.enabled.includes('terminal')
        ? loadTerminalRuntime(true)
        : undefined;
    const terminalStore = terminalRuntime
        ? new TerminalStore(terminalRuntime)
        : undefined;
    const features = { files: !!filesCore, terminal: !!terminalRuntime };

    const commandOwners = new CommandOwners();
    const factory: ServerFactory = (context) => {
        const modernHttp =
            context?.era === 'modern' && !!context.httpDataBindings;
        const commands = commandOwners.bind(
            context?.era === 'modern',
            modernHttp ? context.httpDataBindings : undefined,
            context?.authInfo,
        );
        const discovery = manifest(features, modernHttp ? 2 : 1);
        const server = new McpServer(
            {
                name,
                version,
            },
            {
                // Pass the instruction string to the initialize response
                instructions,
                extensions: commands.extensions,
                capabilities: {
                    resources: { subscribe: true },
                    ...(features.files || features.terminal
                        ? {
                              extensions: { [EXTENSIONS]: discovery },
                              experimental: { [EXTENSIONS]: discovery },
                          }
                        : {}),
                },
            },
        );

        registerTeams(server, standardCore);

        // Register all functional tool modules
        registerFileTools(server, security, standardCore);
        commands.register(server, security);

        const skills = registerSkills(server, workingDir, profile, !modernHttp);
        registerMcpClientTools(server, {
            maxSessions: maxMcpSessions,
            broker,
            security,
        });

        const requireExtension =
            features.files || features.terminal
                ? installExtensions(
                      server,
                      filesCore,
                      path.join(runtimeDirectory, 'transfers'),
                      standardCore,
                      terminalRuntime,
                      modernHttp
                          ? {
                                mode: 'modern-http',
                                bindings: context.httpDataBindings!,
                            }
                          : undefined,
                      terminalStore,
                  )
                : undefined;
        registerFileResources(
            server,
            filesCore ?? standardCore,
            requireExtension
                ? (uri, ctx) =>
                      readAppResource(
                          uri,
                          requireExtension,
                          features.terminal,
                          ctx,
                      )
                : undefined,
            context?.resourceSubscriptions,
            context?.era === 'modern',
            context?.externalResourceNotifications,
            skills,
        );

        if (context?.era === 'modern' && context.notify) {
            const notify = context.notify;
            // Do not publish initial registration as a change. SDK updates/removes
            // continue to call these methods, including the skills watcher.
            server.sendToolListChanged = () => notify.toolsChanged();
            server.sendPromptListChanged = () => notify.promptsChanged();
            server.sendResourceListChanged = () => notify.resourcesChanged();
        }
        return server;
    };
    // Child sessions belong to the service, not to a request facade, a
    // discarded stdio probe, or one reverse connection attempt.
    const owner = broker && brokerOwner(broker);
    if (owner) {
        factory.attachSessionOwner = () => owner.attachExisting();
        factory.onSessionsChanged = (callback) => owner.subscribe(callback);
    } else {
        factory.onSessionsChanged = onSessionsChanged;
    }
    const closeChildren = async () => {
        if (owner) return owner.close();
        if (!(await closeSessions()))
            throw new Error('MCP session cleanup failed.');
    };
    factory.close = async () => {
        const results = await Promise.allSettled([
            closeChildren(),
            commandOwners.close(),
            terminalStore?.close(),
        ]);
        const failures = results.filter(
            (result) => result.status === 'rejected',
        );
        if (failures.length)
            throw new AggregateError(
                failures.map((f) => f.reason),
                'Factory cleanup failed',
            );
    };
    factory.subscribeCatalogUpdates = (notify) =>
        watchProjectSkills(workingDir, () => {
            notify.toolsChanged();
            notify.promptsChanged();
            notify.resourcesChanged();
        });
    factory.validateResourceSubscription = (uri) =>
        validateFileResourceSubscription(filesCore ?? standardCore, uri);
    factory.subscribeResourceUpdates = (uris, publish) =>
        subscribeFileResourceUpdates(filesCore ?? standardCore, uris, publish);
    return factory;
}

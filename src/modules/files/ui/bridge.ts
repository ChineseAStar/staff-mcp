import {
    applyTheme,
    loadThemeFonts,
    watchFontSlices,
} from '../../../apps/ui/theme';
import type { HostDropEvent } from './host-file-drop';

export interface Lifecycle {
    enabled: boolean;
    connected: boolean;
    visible: boolean;
    message?: string;
}

export interface TransferProgress {
    type: 'transfer-progress';
    transferId: string;
    name: string;
    direction: 'upload' | 'download';
    loaded: number;
    total: number;
    status: string;
    error?: string;
    // Only the host can confirm that no native GET consumed this handle.
    manualStart?: boolean;
}

interface WireError {
    code: number | string;
    message: string;
    data?: { code?: string };
}

export class BridgeError extends Error {
    readonly code: string;

    constructor(error: WireError) {
        super(error.message);
        this.name = 'BridgeError';
        this.code = error.data?.code ?? String(error.code);
    }
}

export function errorMessage(error: unknown): string {
    if (error instanceof BridgeError) {
        const hints: Record<string, string> = {
            READ_ONLY: '此位置为只读，不能修改。',
            VERSION_CONFLICT:
                '文件已被其他操作修改。请重新读取，或先复制当前草稿。',
            NOT_FOUND: '文件或目录不存在，请刷新目录。',
            ALREADY_EXISTS: '目标已存在；不会自动覆盖。',
            TOO_LARGE: '文件超过此操作的大小限制，请使用下载。',
            OUTSIDE_ROOT: '路径不在允许的根目录内。',
            EXTENSION_NOT_NEGOTIATED:
                '连接未启用文件管理扩展，请在宿主重新打开应用。',
            DIRECTORY_NOT_EMPTY:
                '目录非空；如需删除全部内容，请明确勾选递归删除。',
            NOT_EMPTY: '目录非空；如需删除全部内容，请明确勾选递归删除。',
        };
        const hint = hints[error.code];
        return `${hint ? `${hint} ` : ''}${error.message} [${error.code}]`;
    }
    return error instanceof Error ? error.message : String(error);
}

const mutations = new Set([
    'saveText',
    'createFile',
    'mkdir',
    'move',
    'delete',
    'uploadStart',
    'uploadStream',
    'uploadFinish',
]);

const fileMethods = new Set([
    'archiveStart',
    'archiveStatus',
    'archiveCancel',
    'roots',
    'initialDirectory',
    'list',
    'stat',
    'openText',
    'readText',
    'saveText',
    'createFile',
    'mkdir',
    'move',
    'delete',
]);

export interface FileNavigation {
    path: string;
    signal: AbortSignal;
}

function navigationPath(route: unknown): string | undefined {
    const prefix = '/main/';
    if (
        typeof route !== 'string' ||
        route.length > 8192 ||
        !route.startsWith(prefix)
    )
        return;
    const parts = route.slice(prefix.length).split('/');
    if (parts.at(-1) === '') parts.pop(); // Root or one trailing slash.
    // Split before decoding. RPC paths are literal, including names like '%2F'.
    try {
        for (const [index, part] of parts.entries()) {
            if (!/^[A-Za-z0-9._~!$&'()*+,;=:@%-]+$/.test(part)) return;
            const decoded = decodeURIComponent(part);
            if (
                decoded === '.' ||
                decoded === '..' ||
                /[/\\\p{Cc}]/u.test(decoded) ||
                (index === 0 && /^[a-zA-Z]:/.test(decoded))
            )
                return;
            parts[index] = decoded;
        }
        return parts.join('/');
    } catch {
        return; // Malformed percent escape or UTF-8.
    }
}

// File semantics belong to this app, not to the generic host bridge.
class FileManagerBridge {
    private port?: MessagePort;
    private navigation?: AbortController;
    private pendingNavigation?: FileNavigation;
    private navigationListener?: (navigation: FileNavigation) => void;
    private sequence = 0;
    private pending = new Map<
        string,
        {
            resolve: (value: unknown) => void;
            reject: (error: Error) => void;
            timer?: ReturnType<typeof setTimeout>;
            method: string;
            batchId?: string;
            cancelled?: boolean;
        }
    >();
    // At most one unresolved create, including a timed-out/cancelled receipt.
    // Keep its original correlation until it replies; never replay an unknown open.
    private streamOpening = false;
    private listeners = new Set<() => void>();
    private progressListeners = new Set<(progress: TransferProgress) => void>();
    private relayEnabled = false;
    private directoryRelayEnabled = false;
    private clipboardAvailable = false;
    private clipboardListeners = new Set<(available: boolean) => void>();
    private savedListeners = new Set<
        (rootId: string, directory: string) => void
    >();
    private hostDropListeners = new Set<(event: HostDropEvent) => void>();
    private state: Lifecycle = {
        enabled: false,
        connected: false,
        visible: false,
        message: '等待宿主建立安全连接…',
    };
    private readyTimer: ReturnType<typeof setInterval>;

    constructor() {
        // Install the listener before announcing readiness. Re-announcing also
        // tolerates the host installing its own load listener a little later.
        window.addEventListener('message', this.connect);
        window.addEventListener('pagehide', this.pagehide);
        this.readyTimer = setInterval(() => this.ready(), 700);
        this.ready();
    }

    private ready() {
        if (!this.port && window.parent !== window) {
            window.parent.postMessage(
                {
                    type: 'mcp-app-ready',
                    themeFonts: true,
                    themeFontSlices: true,
                },
                '*',
            );
        }
    }

    private connect = (event: MessageEvent) => {
        const data = event.data;
        if (
            this.port ||
            event.source !== window.parent ||
            window.parent === window ||
            data?.type !== 'mcp-app-connect' ||
            data.version !== 1 ||
            typeof data.nonce !== 'string' ||
            !data.nonce ||
            typeof data.instanceId !== 'string' ||
            !data.instanceId ||
            event.ports.length !== 1
        ) {
            return;
        }
        clearInterval(this.readyTimer);
        window.removeEventListener('message', this.connect);
        this.relayEnabled = data.fileRelay === true;
        this.directoryRelayEnabled =
            this.relayEnabled && data.directoryRelay === true;
        this.port = event.ports[0];
        this.port.onmessage = this.receive;
        this.port.onmessageerror = () => {
            this.setLifecycle({
                connected: false,
                enabled: false,
                visible: false,
                message: '安全通道异常；草稿仍保留，请在宿主重新打开应用。',
            });
        };
        this.port.start();
        // Only the host lifecycle can make this instance interactive.
        this.setLifecycle({ connected: true, enabled: true, visible: false });
    };

    private receive = (event: MessageEvent) => {
        const data = event.data;
        if (!data || typeof data !== 'object') return;
        if (data.type === 'navigation-reset') {
            this.resetNavigation();
            return;
        }
        if (data.type === 'navigate') {
            if (!this.state.connected || !this.state.enabled) return;
            const path = navigationPath(data.route);
            if (path === undefined) return;
            this.resetNavigation();
            this.navigation = new AbortController();
            const request = { path, signal: this.navigation.signal };
            if (this.navigationListener) this.navigationListener(request);
            else this.pendingNavigation = request;
            return;
        }
        if (data.type === 'file-clipboard') {
            if (this.relayEnabled && typeof data.available === 'boolean') {
                this.clipboardAvailable = data.available;
                for (const listener of this.clipboardListeners)
                    listener(data.available);
            }
            return;
        }
        if (data.type === 'file-saved') {
            if (
                this.relayEnabled &&
                typeof data.rootId === 'string' &&
                data.rootId &&
                typeof data.path === 'string'
            ) {
                for (const listener of this.savedListeners)
                    listener(data.rootId, data.path);
            }
            return;
        }
        if (data.type === 'theme-font-ranges') {
            watchFontSlices(data.ranges, (indices) => {
                this.port?.postMessage({
                    type: 'theme-font-slices',
                    revision: data.revision,
                    indices,
                });
            });
            return;
        }
        if (data.type === 'theme-fonts') {
            void loadThemeFonts(data.faces);
            return;
        }
        if (data.type === 'theme') {
            applyTheme(data);
            return;
        }
        if (data.type === 'lifecycle') {
            this.setLifecycle({
                connected: data.connected === true,
                enabled: data.enabled === true,
                visible: data.visible === true,
                message:
                    typeof data.message === 'string' ? data.message : undefined,
            });
            return;
        }
        if (
            data.type === 'transfer-progress' &&
            typeof data.transferId === 'string'
        ) {
            for (const listener of this.progressListeners) listener(data);
            return;
        }
        if (
            (data.type === 'file-drop-error' &&
                typeof data.message === 'string') ||
            (['file-drop-start', 'file-drop-hover'].includes(data.type) &&
                typeof data.epoch === 'string' &&
                Number.isSafeInteger(data.revision) &&
                data.revision >= 0 &&
                (data.type === 'file-drop-start'
                    ? typeof data.batchId === 'string' &&
                      !!data.batchId &&
                      typeof data.token === 'string'
                    : data.token === null || typeof data.token === 'string'))
        ) {
            for (const listener of this.hostDropListeners) listener(data);
            return;
        }
        if (
            data.type === 'file-drop-start' &&
            typeof data.batchId === 'string'
        ) {
            void this.request('fileDropCancel', {
                batchId: data.batchId,
            }).catch(() => {});
            for (const listener of this.hostDropListeners)
                listener({
                    type: 'file-drop-error',
                    message: '宿主拖放事件无效，此批次未开始上传，请重新拖入。',
                });
            return;
        }
        if (data.version !== 1 || typeof data.id !== 'string') return;
        const pending = this.pending.get(data.id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(data.id);
        if (pending.method === 'streamOpen') {
            if (pending.cancelled) {
                // This port is never replaced. Only the original bridge may clean
                // a late handle, even after its lifecycle became unavailable.
                const result = data.result;
                if (
                    !data.error &&
                    result &&
                    typeof result.streamId === 'string' &&
                    result.streamId &&
                    Number.isFinite(result.leaseMs) &&
                    result.leaseMs > 0
                ) {
                    void this.request('streamClose', {
                        streamId: result.streamId,
                    })
                        .catch(() => {})
                        .finally(() => {
                            this.streamOpening = false;
                        });
                } else this.streamOpening = false;
                return;
            }
            this.streamOpening = false;
        }
        if (data.error) pending.reject(new BridgeError(data.error));
        else pending.resolve(data.result);
    };

    private setLifecycle(state: Lifecycle) {
        this.state = state;
        if (!state.connected || !state.enabled) {
            this.resetNavigation();
            for (const [id, pending] of this.pending) {
                if (
                    [
                        'transferCancel',
                        'transferStatus',
                        'fileDropCancel',
                    ].includes(pending.method) &&
                    state.connected
                )
                    continue;
                clearTimeout(pending.timer);
                if (pending.method === 'streamOpen') {
                    pending.cancelled = true;
                    pending.timer = undefined;
                }
                pending.reject(
                    pending.method.startsWith('stream')
                        ? new BridgeError({
                              code: 'APP_UNAVAILABLE',
                              message: '应用不可用；请从工作区重新打开。',
                          })
                        : new Error(
                              mutations.has(pending.method)
                                  ? '连接已暂停或断开，写入结果待核实。请重新读取目标后再决定是否重试。'
                                  : '连接已暂停或断开；当前操作未能取得结果。',
                          ),
                );
                if (pending.method !== 'streamOpen') this.pending.delete(id);
            }
        }
        for (const listener of this.listeners) listener();
    }

    private pagehide = (event: PageTransitionEvent) => {
        // BFCache preserves the reader and its consumption acknowledgements.
        if (event.persisted) return;
        // Leave the port usable for the app to send streamClose.
        for (const [id, pending] of this.pending) {
            if (!['streamRead', 'streamOpen'].includes(pending.method))
                continue;
            clearTimeout(pending.timer);
            if (pending.method === 'streamOpen') {
                pending.cancelled = true;
                pending.timer = undefined;
            } else this.pending.delete(id);
            pending.reject(
                new BridgeError({
                    code: 'APP_UNAVAILABLE',
                    message: '页面已关闭；流操作已取消。',
                }),
            );
        }
    };

    snapshot = () => this.state;

    subscribe = (listener: () => void) => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    };

    private resetNavigation() {
        this.navigation?.abort();
        this.navigation = undefined;
        this.pendingNavigation = undefined;
    }

    onNavigate(listener: (navigation: FileNavigation) => void) {
        this.navigationListener = listener;
        // The port can deliver the first route before React's first effect.
        if (this.pendingNavigation) {
            listener(this.pendingNavigation);
            this.pendingNavigation = undefined;
        }
        return () => {
            this.navigationListener = undefined;
            this.resetNavigation();
        };
    }

    onProgress(listener: (progress: TransferProgress) => void) {
        this.progressListeners.add(listener);
        return () => {
            this.progressListeners.delete(listener);
        };
    }

    get fileRelay() {
        return this.relayEnabled;
    }

    get directoryRelay() {
        return this.directoryRelayEnabled;
    }

    onFileClipboard(listener: (available: boolean) => void) {
        this.clipboardListeners.add(listener);
        // The initial push can precede the first React effect.
        listener(this.clipboardAvailable);
        return () => {
            this.clipboardListeners.delete(listener);
        };
    }

    onFileSaved(listener: (rootId: string, directory: string) => void) {
        this.savedListeners.add(listener);
        return () => {
            this.savedListeners.delete(listener);
        };
    }

    onHostDrop(listener: (event: HostDropEvent) => void) {
        this.hostDropListeners.add(listener);
        return () => {
            this.hostDropListeners.delete(listener);
        };
    }

    readHostDrop(batchId: string, signal: AbortSignal): Promise<unknown> {
        // prepareDrop owns the host cancellation for every failure path.
        // Here only retire the outstanding local read so it cannot resolve late.
        if (signal.aborted) return Promise.reject(signal.reason);
        const read = this.request<unknown>('fileDropRead', { batchId });
        const abort = () => {
            for (const [id, pending] of this.pending) {
                if (
                    pending.method !== 'fileDropRead' ||
                    pending.batchId !== batchId
                )
                    continue;
                clearTimeout(pending.timer);
                this.pending.delete(id);
                pending.reject(signal.reason);
            }
        };
        signal.addEventListener('abort', abort, { once: true });
        return read.finally(() => signal.removeEventListener('abort', abort));
    }

    post(message: { type: 'app-state'; dirty: boolean }) {
        this.port?.postMessage(message);
    }

    request<T>(
        method: string,
        params: Record<string, unknown> = {},
        transfer: Transferable[] = [],
    ): Promise<T> {
        const localHostMethod =
            method === 'copy' ||
            method === 'transferCancel' ||
            method === 'transferStatus' ||
            method === 'fileDropCancel' ||
            method === 'streamClose';
        if (
            !this.port ||
            (!localHostMethod && (!this.state.connected || !this.state.enabled))
        ) {
            return Promise.reject(
                method.startsWith('stream')
                    ? new BridgeError({
                          code: 'APP_UNAVAILABLE',
                          message: '应用不可用；请从工作区重新打开。',
                      })
                    : new Error('应用当前不可操作；草稿仍保留在此页面。'),
            );
        }
        if (
            method === 'streamRead' &&
            [...this.pending.values()].some(
                (pending) => pending.method === 'streamRead',
            )
        ) {
            return Promise.reject(new Error('流只允许一个读取请求。'));
        }
        if (method === 'streamOpen' && this.streamOpening) {
            return Promise.reject(
                new BridgeError({
                    code: 'STREAM_OPEN_PENDING',
                    message: '上次创建或清理结果未确认；不会重发创建请求。',
                }),
            );
        }
        if (method === 'streamOpen') this.streamOpening = true;
        const id = `file-ui-${++this.sequence}`;
        return new Promise<T>((resolve, reject) => {
            // Sustained output waits for data, not an idle deadline. Lifecycle /
            // pagehide still reject it, and the single-reader guard bounds pending.
            const timer =
                method === 'streamRead'
                    ? undefined
                    : setTimeout(
                          () => {
                              if (method === 'streamOpen') {
                                  const pending = this.pending.get(id)!;
                                  pending.cancelled = true;
                                  pending.timer = undefined;
                              } else this.pending.delete(id);
                              reject(
                                  method.startsWith('stream')
                                      ? new BridgeError({
                                            code:
                                                method === 'streamOpen'
                                                    ? 'STREAM_OPEN_UNCONFIRMED'
                                                    : 'STREAM_REQUEST_TIMEOUT',
                                            message:
                                                '流请求结果未确认；不会自动重发。',
                                        })
                                      : new Error(
                                            mutations.has(method)
                                                ? '请求超时，写入结果待核实。不要直接重放，请刷新或重新读取目标。'
                                                : '请求超时，请检查宿主连接后重试。',
                                        ),
                              );
                          },
                          ['uploadStream', 'download', 'fileDropRead'].includes(
                              method,
                          )
                              ? 15 * 60_000
                              : 90_000,
                      );
            this.pending.set(id, {
                resolve: (value) => resolve(value as T),
                reject,
                timer,
                method,
                batchId:
                    method === 'fileDropRead'
                        ? String(params.batchId)
                        : undefined,
            });
            try {
                this.port!.postMessage(
                    {
                        version: 1,
                        id,
                        method: fileMethods.has(method) ? 'rpc' : method,
                        params: fileMethods.has(method)
                            ? {
                                  method: `cc.qqxing/file-manager/${method}`,
                                  params,
                              }
                            : params,
                    },
                    transfer,
                );
            } catch (error) {
                clearTimeout(timer);
                this.pending.delete(id);
                if (method === 'streamOpen') this.streamOpening = false;
                reject(error);
            }
        });
    }
}

export const bridge = new FileManagerBridge();

import type { Terminal } from '@xterm/xterm';
import { BridgeError } from '../../files/ui/bridge';
import type { TerminalPresentation } from './stream-adapter';

const INPUT_LIMIT = 32 * 1024;
const QUEUE_LIMIT = 256 * 1024;
const OUTPUT_LIMIT = 64 * 1024;
const RETRY_DELAYS = [500, 1000, 2000, 4000, 8000, 16_000, 30_000];
const SOCKET_ERRORS = [
    'APP_STREAM_SOCKET_FAILED',
    'APP_STREAM_SOCKET_TIMEOUT',
    'STREAM_CLOSED',
];
const encoder = new TextEncoder();
const ERROR_CODE = /^(?:[A-Z][A-Z0-9_]{0,63}|-?[0-9]{1,10})$/;

function socketLost(error: unknown): boolean {
    return error instanceof BridgeError && SOCKET_ERRORS.includes(error.code);
}

export interface SessionView {
    phase: 'idle' | 'opening' | 'running' | 'stopped';
    message: string;
    shell?: string;
    path?: string;
    error?: boolean;
    code?: string;
    recovery?: 'terminal' | 'app';
    ending?: boolean;
}

interface Instance {
    terminalId?: string;
    // An open may wait for previous cleanup, but must not start while hidden.
    opening: boolean;
    attempt: number;
    reusableSince?: number;
    retryTimer?: ReturnType<typeof setTimeout>;
    noticeTimer?: ReturnType<typeof setTimeout>;
    inputs: string[];
    inputBytes: number;
    sending: boolean;
    resizing: boolean;
    ending?: boolean;
    outputWarning?: string;
    size?: { cols: number; rows: number };
    inputTimer?: ReturnType<typeof setTimeout>;
    resizeTimer?: ReturnType<typeof setTimeout>;
}

// Bound the entire pending paste, not just each individual bridge request.
// Iterate code points so a UTF-16 surrogate pair never straddles requests.
export function inputChunks(data: string): { chunks: string[]; bytes: number } {
    const chunks: string[] = [];
    let chunk = '';
    let chunkBytes = 0;
    let bytes = 0;
    for (const point of data) {
        const code = point.codePointAt(0)!;
        let size = 4;
        if (code <= 0x7f) size = 1;
        else if (code <= 0x7ff) size = 2;
        else if (code <= 0xffff) size = 3;
        bytes += size;
        if (bytes > QUEUE_LIMIT) throw new Error('输入过长，请分批粘贴。');
        if (chunkBytes + size > INPUT_LIMIT) {
            chunks.push(chunk);
            chunk = '';
            chunkBytes = 0;
        }
        chunk += point;
        chunkBytes += size;
    }
    if (chunk) chunks.push(chunk);
    return { chunks, bytes };
}

// Fit, initial create and later resize share exactly the same remote boundary.
export function terminalSize(cols: number, rows: number) {
    if (!Number.isFinite(cols) || !Number.isFinite(rows)) return undefined;
    return {
        cols: Math.max(2, Math.min(1000, Math.floor(cols))),
        rows: Math.max(2, Math.min(1000, Math.floor(rows))),
    };
}

type TerminalSurface = Pick<
    Terminal,
    'options' | 'cols' | 'rows' | 'write' | 'focus'
>;

// One instance owns all in-flight work. Invalidating it fences every late
// receipt before it can write output, send queued input, or restart a reader.
export class TerminalSession {
    private instance?: Instance;
    // Allows a structured receipt already in flight to annotate lifecycle loss,
    // but never a subsequently opened session (or a disposed view).
    private stoppedInstance?: Instance;
    private available = false;
    private visible = true;
    private online = true;
    private disposed = false;
    private rendered: Promise<void> = Promise.resolve();
    private release?: Promise<unknown>;
    private view: SessionView = {
        phase: 'idle',
        message: '正在连接…',
    };

    constructor(
        private readonly presentation: TerminalPresentation,
        private terminal: TerminalSurface,
        private readonly update: (view: SessionView) => void,
        private readonly resetSurface: () => TerminalSurface,
    ) {}

    setAvailability(available: boolean) {
        if (this.disposed) return;
        this.available = available;
        if (!available && this.instance) {
            this.stop('请从工作区重新打开终端。', true, undefined, 'app');
        } else if (!available && this.view.phase !== 'stopped') {
            this.publish({ ...this.view, message: '正在连接…' });
        } else if (!available && this.view.recovery !== 'app') {
            this.publish({
                ...this.view,
                recovery: 'app',
                message: `${this.view.message} 请从工作区重新打开终端。`,
            });
        } else if (available && this.visible && this.view.phase === 'idle') {
            // Initial availability opens once. A stopped/failed PTY never retries itself.
            void this.open();
        }
    }

    setOnline(online: boolean) {
        this.online = online;
        const instance = this.instance;
        if (!instance?.attempt || instance.terminalId) return;
        if (online) void this.startOpen(instance);
        else clearTimeout(instance.retryTimer);
    }

    setVisible(visible: boolean) {
        if (this.disposed || this.visible === visible) return;
        this.visible = visible;
        const instance = this.instance;
        this.terminal.options.disableStdin =
            !visible ||
            !instance?.terminalId ||
            !!instance.ending ||
            this.view.phase !== 'running';
        if (!visible && instance) {
            clearTimeout(instance.retryTimer);
            clearTimeout(instance.resizeTimer);
            instance.size = undefined;
        }
        if (visible && this.available) {
            if (instance && !instance.terminalId) void this.startOpen(instance);
            else if (this.view.phase === 'idle') void this.open();
        }
    }

    private publish(view: SessionView) {
        this.view = view;
        if (!this.disposed) this.update(view);
    }

    private current(instance: Instance): boolean {
        return this.instance === instance && this.available;
    }

    private cleanup(instance: Instance) {
        clearTimeout(instance.retryTimer);
        clearTimeout(instance.noticeTimer);
        clearTimeout(instance.inputTimer);
        clearTimeout(instance.resizeTimer);
        instance.inputs.length = 0;
        instance.inputBytes = 0;
        instance.size = undefined;
    }

    private waitForExit(instance: Instance, detail = '正在等待退出…') {
        instance.ending = true;
        this.terminal.options.disableStdin = true;
        this.cleanup(instance);
        this.publish({
            ...this.view,
            message: instance.outputWarning
                ? `${instance.outputWarning} ${detail}`
                : detail,
            error: !!instance.outputWarning,
            ending: true,
        });
    }

    private closeRemote(terminalId: string) {
        // A rejected detach is never retried against a new scope. Host cleanup
        // and backend retention bound the shell lifetime when the bridge is gone.
        return this.presentation.close(terminalId);
    }

    private fail(instance: Instance, error: unknown, detail: string) {
        if (!this.current(instance) && this.stoppedInstance !== instance)
            return;
        // Never echo remote messages, URLs or payloads. Retain the first safe,
        // structured cause across read/control/close and lifecycle callbacks.
        const rawCode = error instanceof BridgeError ? error.code : undefined;
        const code = rawCode && ERROR_CODE.test(rawCode) ? rawCode : undefined;
        if (
            this.current(instance) &&
            !instance.ending &&
            !instance.outputWarning &&
            (socketLost(error) ||
                (!instance.terminalId && code === 'WRITER_CONFLICT')) &&
            this.retry(instance)
        )
            return;
        const appUnavailable =
            this.view.recovery === 'app' ||
            (code &&
                [
                    'APP_UNAVAILABLE',
                    'APP_NOT_FOUND',
                    'APP_CHANGED',
                    'STREAM_DENIED',
                    'MCP_DISABLED',
                    'CONNECTION_CLOSED',
                    'STALE_CONNECTION',
                    'CHAT_NOT_FOUND',
                    'CHAT_ARCHIVED',
                    'SETTINGS_REQUIRED',
                    'ROLE_NOT_FOUND',
                    'ORIGIN_DENIED',
                    'UNAUTHORIZED',
                    'EXTENSION_NOT_NEGOTIATED',
                ].includes(code));
        const openUnconfirmed =
            code &&
            ['STREAM_OPEN_UNCONFIRMED', 'STREAM_OPEN_PENDING'].includes(code);
        const recovery = appUnavailable || openUnconfirmed ? 'app' : 'terminal';
        const action =
            recovery === 'app'
                ? '请从工作区重新打开终端。'
                : code === 'WRITER_CONFLICT'
                  ? '终端正被占用，请关闭其他页面或稍后重试。'
                  : '请重新连接。';
        if (this.current(instance))
            this.stop(`${detail} ${action}`, true, code, recovery);
        else if (!this.view.code && code)
            this.publish({
                ...this.view,
                code,
                recovery,
                message: `${instance.outputWarning ? `${instance.outputWarning} ` : ''}${detail} ${action}`,
                error: true,
            });
    }

    private retry(instance: Instance): boolean {
        // Only a confirmed reusable attachment can start a retry chain. A brief
        // successful open followed by another disconnect spends the same budget.
        if (instance.terminalId) {
            if (instance.reusableSince === undefined) return false;
            if (performance.now() - instance.reusableSince >= 30_000)
                instance.attempt = 0;
        } else if (!instance.attempt) return false;
        const delay = RETRY_DELAYS[instance.attempt];
        if (delay === undefined) return false;
        this.cleanup(instance);
        const next = this.prepare(instance.attempt + 1);
        if (instance.terminalId) {
            this.release = this.closeRemote(instance.terminalId).catch(
                (error) => {
                    // A lost socket is expected, but a denial or protocol failure
                    // during detach must also cancel this particular retry.
                    if (this.current(next) && !socketLost(error))
                        this.fail(next, error, '连接状态未确认。');
                },
            );
        }
        if (this.visible && this.online) {
            next.retryTimer = setTimeout(
                () => void this.startOpen(next),
                delay,
            );
        }
        return true;
    }

    private stop(
        detail: string,
        error = false,
        code?: string,
        recovery: SessionView['recovery'] = 'terminal',
    ) {
        const instance = this.instance;
        if (instance?.outputWarning) {
            detail = `${instance.outputWarning} ${detail}`;
            error = true;
        }
        this.instance = undefined;
        this.stoppedInstance = instance;
        this.terminal.options.disableStdin = true;
        if (instance) this.cleanup(instance);
        const stopped: SessionView = {
            ...this.view,
            phase: 'stopped',
            message: detail,
            error,
            code: this.view.code ?? code,
            recovery,
        };
        this.publish(stopped);
        if (instance?.terminalId) {
            this.release = this.closeRemote(instance.terminalId).catch(() => {
                if (
                    this.stoppedInstance === instance &&
                    this.view === stopped
                ) {
                    this.publish({
                        ...this.view,
                        message: `${detail} 连接状态未确认。`,
                        error: true,
                    });
                }
            });
        }
    }

    async open() {
        if (
            this.instance ||
            !this.available ||
            !this.visible ||
            this.view.recovery === 'app'
        )
            return;
        await this.startOpen(this.prepare(0));
    }

    private prepare(attempt: number) {
        const instance: Instance = {
            attempt,
            opening: false,
            inputs: [],
            inputBytes: 0,
            sending: false,
            resizing: false,
        };
        this.instance = instance;
        this.stoppedInstance = undefined;
        this.terminal.options.disableStdin = true;
        this.publish({
            phase: 'opening',
            message: attempt
                ? `正在重连（${attempt}/${RETRY_DELAYS.length}）…`
                : '正在连接…',
        });
        return instance;
    }

    private async startOpen(instance: Instance) {
        const ready = () =>
            this.current(instance) &&
            this.visible &&
            (!instance.attempt || this.online);
        if (instance.opening || instance.terminalId || !ready()) return;
        clearTimeout(instance.retryTimer);
        instance.opening = true;
        try {
            // Never race the host's one-stream-per-instance ownership check.
            if (this.release) await this.release;
            if (!ready()) return;
            // Drain accepted writes before replacing the surface. xterm.reset()
            // resets the screen, but leaves partial ANSI/UTF-8 parser state alive.
            await this.rendered;
            if (!ready()) return;
            const size = terminalSize(this.terminal.cols, this.terminal.rows);
            if (!size) throw new Error('无效的终端尺寸。');
            const result = await this.presentation.open(size);
            if (!this.current(instance)) {
                // Only cleanup is allowed for a receipt from a closed instance.
                if (typeof result.terminalId === 'string' && result.terminalId)
                    void this.closeRemote(result.terminalId).catch(() => {});
                return;
            }
            if (typeof result.terminalId === 'string')
                instance.terminalId = result.terminalId;
            if (
                !instance.terminalId ||
                !Number.isFinite(result.leaseMs) ||
                result.leaseMs <= 0
            ) {
                throw new Error('宿主返回了无效的终端信息。');
            }
            this.terminal = this.resetSurface();
            const retained = result.retainedForMs ?? 0;
            if (Number.isSafeInteger(retained) && retained > 0)
                instance.reusableSince = performance.now();
            this.terminal.options.disableStdin = !this.visible;
            const message = result.resumed
                ? '已恢复原 Shell，断线期间的输出不会恢复。'
                : result.resumed === false
                  ? '已创建新会话。'
                  : '';
            this.publish({
                phase: 'running',
                message,
                shell: result.shell,
                path: result.path,
            });
            if (message) {
                instance.noticeTimer = setTimeout(() => {
                    if (this.current(instance) && this.view.message === message)
                        this.publish({ ...this.view, message: '' });
                }, 5000);
            }
            if (this.visible) this.terminal.focus();
            this.resize(this.terminal.cols, this.terminal.rows);
            void this.read(instance);
        } catch (error) {
            this.fail(
                instance,
                error,
                error instanceof BridgeError &&
                    ['STREAM_OPEN_UNCONFIRMED', 'STREAM_OPEN_PENDING'].includes(
                        error.code,
                    )
                    ? '连接结果未确认。'
                    : '打开终端失败。',
            );
        } finally {
            instance.opening = false;
        }
    }

    // Admission to the bounded queue, not confirmation of remote execution.
    input(data: string): boolean {
        const instance = this.instance;
        if (
            !instance?.terminalId ||
            !this.current(instance) ||
            !this.visible ||
            instance.ending ||
            this.view.phase !== 'running' ||
            !data
        )
            return false;
        try {
            const input = inputChunks(data);
            if (instance.inputBytes + input.bytes > QUEUE_LIMIT) {
                throw new Error('输入过长，请分批粘贴。');
            }
            for (const chunk of input.chunks) {
                const last = instance.inputs.length - 1;
                if (
                    last >= 0 &&
                    encoder.encode(instance.inputs[last]).byteLength +
                        encoder.encode(chunk).byteLength <=
                        INPUT_LIMIT
                )
                    instance.inputs[last] += chunk;
                else instance.inputs.push(chunk);
            }
            instance.inputBytes += input.bytes;
            if (!instance.sending && !instance.inputTimer) {
                // A short bounded microbatch coalesces onData events without changing
                // xterm's keyboard/composition handling or replaying uncertain input.
                instance.inputTimer = setTimeout(() => {
                    instance.inputTimer = undefined;
                    void this.send(instance);
                }, 4);
            }
            return true;
        } catch {
            // Nothing from this onData batch was admitted. Preserve both the
            // already queued inputs and the current write's receipt/order.
            this.publish({
                ...this.view,
                message: '输入过长，请分批粘贴。',
                error: true,
            });
            return false;
        }
    }

    private async send(instance: Instance) {
        if (instance.sending) return;
        instance.sending = true;
        try {
            while (
                this.current(instance) &&
                !instance.ending &&
                instance.inputs.length
            ) {
                const data = instance.inputs.shift()!;
                try {
                    await this.presentation.input(instance.terminalId!, data);
                } finally {
                    // Drain/stop may have cleared the queue during this request.
                    instance.inputBytes = Math.max(
                        0,
                        instance.inputBytes - encoder.encode(data).byteLength,
                    );
                }
                if (!this.current(instance) || instance.ending) return;
            }
        } catch (error) {
            if (
                this.current(instance) &&
                error instanceof BridgeError &&
                error.code === 'STREAM_DRAINING'
            )
                this.waitForExit(instance);
            else this.fail(instance, error, '输入结果未确认。');
        } finally {
            instance.sending = false;
        }
    }

    private async read(instance: Instance) {
        let cursor = 0;
        try {
            while (this.current(instance)) {
                const result = await this.presentation.read(
                    instance.terminalId!,
                    cursor,
                );
                if (!this.current(instance)) return;
                if (
                    !Number.isSafeInteger(result.cursor) ||
                    result.cursor < cursor ||
                    !(result.output instanceof Uint8Array) ||
                    result.output.byteLength > OUTPUT_LIMIT ||
                    !['running', 'exited', 'closed'].includes(result.state) ||
                    (result.outputIncomplete !== undefined &&
                        typeof result.outputIncomplete !== 'boolean') ||
                    (result.error !== undefined &&
                        (!result.error ||
                            typeof result.error.code !== 'string' ||
                            typeof result.error.message !== 'string'))
                )
                    throw new Error('宿主输出超限或格式无效。');
                const lostChannel =
                    result.state === 'exited' &&
                    result.exitCode == null &&
                    result.error?.code === 'STREAM_CHANNEL_CLOSED' &&
                    !instance.ending &&
                    (!this.view.code || this.view.code === result.error.code);
                if (result.outputIncomplete || result.error) {
                    instance.outputWarning = '输出可能不完整。';
                    const code = result.error?.code;
                    if (code && ERROR_CODE.test(code))
                        this.view = {
                            ...this.view,
                            code: this.view.code ?? code,
                        };
                    if (instance.ending) this.waitForExit(instance);
                    else
                        this.publish({
                            ...this.view,
                            message: instance.outputWarning,
                            error: true,
                        });
                }
                if (result.state !== 'running') {
                    // Freeze writes/renewal immediately, but retain this instance
                    // until its final output has actually rendered.
                    instance.ending = true;
                    this.terminal.options.disableStdin = true;
                    this.cleanup(instance);
                }
                if (result.output.byteLength) {
                    this.rendered = new Promise<void>((resolve) =>
                        this.terminal.write(result.output, resolve),
                    );
                    await this.rendered;
                    if (!this.current(instance)) return;
                }
                cursor = result.cursor;
                if (result.state !== 'running') {
                    if (lostChannel && this.retry(instance)) return;
                    this.stop(
                        result.state === 'exited' &&
                            typeof result.exitCode === 'number' &&
                            Number.isFinite(result.exitCode)
                            ? `进程已退出（${result.exitCode}）。`
                            : '连接已断开。',
                    );
                    return;
                }
                // The next read acknowledges the bytes only after xterm rendered them.
                // The adapter keeps raw output byte boundaries, including split UTF-8.
            }
        } catch (error) {
            this.fail(instance, error, '读取中断；输出完整性无法确认。');
        }
    }

    resize(cols: number, rows: number) {
        const instance = this.instance;
        const size = terminalSize(cols, rows);
        if (
            !instance?.terminalId ||
            !this.current(instance) ||
            !this.visible ||
            instance.ending ||
            this.view.phase !== 'running' ||
            !size
        )
            return;
        instance.size = size;
        clearTimeout(instance.resizeTimer);
        instance.resizeTimer = setTimeout(
            () => void this.sendResize(instance),
            120,
        );
    }

    private async sendResize(instance: Instance) {
        if (
            !this.current(instance) ||
            !this.visible ||
            instance.ending ||
            instance.resizing
        )
            return;
        instance.resizing = true;
        try {
            while (
                this.current(instance) &&
                this.visible &&
                !instance.ending &&
                instance.size
            ) {
                const size = instance.size;
                instance.size = undefined;
                await this.presentation.resize(
                    instance.terminalId!,
                    size.cols,
                    size.rows,
                );
            }
        } catch (error) {
            if (
                this.current(instance) &&
                error instanceof BridgeError &&
                error.code === 'STREAM_DRAINING'
            )
                this.waitForExit(instance);
            else this.fail(instance, error, '调整窗口失败。');
        } finally {
            instance.resizing = false;
        }
    }

    async terminate() {
        const instance = this.instance;
        if (
            !instance?.terminalId ||
            !this.current(instance) ||
            !this.visible ||
            instance.ending ||
            this.view.phase !== 'running'
        )
            return;
        // Fence immediately, including repeated clicks, but keep the reader/ACK
        // alive to drain real output. An uncertain termination is never replayed.
        this.waitForExit(instance, '正在结束…');
        try {
            await this.presentation.terminate(instance.terminalId);
        } catch (error) {
            if (
                this.current(instance) &&
                error instanceof BridgeError &&
                error.code === 'STREAM_DRAINING'
            )
                this.waitForExit(instance);
            else
                this.fail(
                    instance,
                    error,
                    '结束结果未确认，程序可能仍在运行。',
                );
        }
    }

    close() {
        if (this.instance) this.stop('连接已断开。');
    }

    dispose() {
        this.disposed = true;
        this.close();
        this.available = false;
        this.stoppedInstance = undefined;
    }
}

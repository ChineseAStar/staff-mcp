import type { WebSocket } from 'undici';
import { JSONRPCMessageSchema } from '@modelcontextprotocol/core';
import type { JSONRPCMessage, Transport } from '@modelcontextprotocol/server';
import { ControlMessages } from '../ControlMessages.js';
import { livenessRequest } from '../liveness.js';
import { ReverseWsFrames, QUEUE_LIMIT } from './WsFrames.js';

/** Outbound-only. The first server message pairs the existing HTTP DATA session. */
export class ReverseWsTransport implements Transport {
    onclose?: Transport['onclose'];
    onerror?: Transport['onerror'];
    onmessage?: Transport['onmessage'];
    sessionId?: string;
    failure?: { reason: string; code?: number };
    private readonly messages = new ControlMessages('reverse');
    private readonly frames = new ReverseWsFrames(
        (data) => this.write(data),
        () => this.fail('ws-send-failed'),
    );
    private socket?: WebSocket;
    private stopped = false;
    private timer?: NodeJS.Timeout;
    private rejectStart?: (error: Error) => void;
    private readonly probes = new Set<string | number>();

    constructor(
        private readonly open: () => WebSocket,
        private readonly connectTimeout = 15000,
        private readonly readTimeout = 45000,
    ) {}

    async start() {
        if (this.stopped || this.socket)
            throw new Error('Reverse transport unavailable');
        const ws = this.open();
        this.socket = ws;
        ws.binaryType = 'arraybuffer';
        await new Promise<void>((resolve, reject) => {
            this.rejectStart = reject;
            this.arm(this.connectTimeout, 'connect-timeout');
            ws.onerror = () =>
                this.fail(this.sessionId ? 'ws-error' : 'ws-handshake-failed');
            ws.onclose = (e) => this.fail('ws-closed', e.code);
            ws.onmessage = ({ data }) => {
                if (this.stopped) return;
                try {
                    if (!this.sessionId) {
                        if (
                            typeof data !== 'string' ||
                            !/^[0-9a-f]{64}$/.test(data)
                        )
                            throw new Error();
                        this.sessionId = data;
                        this.rejectStart = undefined;
                        resolve();
                    } else if (data !== '') {
                        const body = this.frames.receive(
                            Buffer.from(data),
                            typeof data !== 'string',
                        );
                        if (body) {
                            const text = new TextDecoder('utf-8', {
                                fatal: true,
                            }).decode(body);
                            this.receive(
                                JSONRPCMessageSchema.parse(JSON.parse(text)),
                            );
                        }
                    }
                    this.arm(this.readTimeout, 'read-timeout');
                } catch {
                    this.fail('ws-invalid-message');
                }
            };
        });
    }

    private receive(message: JSONRPCMessage) {
        if (
            'method' in message &&
            'id' in message &&
            message.id !== undefined
        ) {
            this.probes.delete(message.id);
            // Hosts generate short ids. Long ids still work, but do not reserve priority.
            if (
                livenessRequest(message) &&
                Buffer.byteLength(String(message.id)) <= 1024
            ) {
                if (this.probes.size >= 32) throw new Error('Too many probes');
                this.probes.add(message.id);
            }
        } else if (
            'method' in message &&
            message.method === 'notifications/cancelled'
        ) {
            const id = message.params?.requestId;
            if (typeof id === 'number' || typeof id === 'string')
                this.probes.delete(id);
        }
        this.messages.receive(message);
        this.onmessage?.(message);
    }

    async send(message: JSONRPCMessage) {
        const ws = this.socket;
        if (this.stopped || !ws || !this.sessionId)
            throw new Error('Reverse transport unavailable');
        const { body, bytes } = this.messages.encode(message);
        const probe =
            !('method' in message) &&
            message.id !== undefined &&
            this.probes.delete(message.id);
        await this.frames.send(body, bytes, probe, ws.bufferedAmount);
    }

    private write(data: string | Buffer) {
        const ws = this.socket;
        if (
            !ws ||
            this.stopped ||
            ws.readyState !== ws.OPEN ||
            ws.bufferedAmount + Buffer.byteLength(data) > QUEUE_LIMIT
        )
            throw new Error('Reverse transport unavailable');
        ws.send(data);
    }

    private arm(timeout: number, reason: string) {
        clearTimeout(this.timer);
        if (timeout > 0)
            this.timer = setTimeout(() => this.fail(reason), timeout).unref();
    }

    private fail(reason: string, code?: number) {
        if (this.stopped) return;
        this.failure = { reason, code };
        try {
            this.onerror?.(new Error(reason));
        } finally {
            void this.close();
        }
    }

    async close() {
        if (this.stopped) return;
        this.stopped = true;
        clearTimeout(this.timer);
        this.rejectStart?.(new Error('Reverse connection closed'));
        this.frames.close();
        this.probes.clear();
        this.socket?.close();
        this.onclose?.();
    }
}

import type { JSONRPCMessage } from '@modelcontextprotocol/server';

export const MESSAGE_LIMIT = 16 * 1024 * 1024;
// The SDK appends the whole read (including LF and possibly the next line)
// before splitting it. Keep a chunk of headroom outside the JSON budget.
const READ_HEADROOM = 64 * 1024;
export const STDIO_BUFFER_SIZE = MESSAGE_LIMIT + READ_HEADROOM;
const CLIENT_LIMIT = 'cc.qqxing/clientMaxMessageBytes';
const SERVER_LIMIT = 'cc.qqxing/serverMaxMessageBytes';

/** Only the existing discovery/initialize exchange can raise this connection's send limit. */
export class ControlMessages {
    private limit: number;
    private handshakeId?: string | number;

    constructor(transport: 'reverse' | 'stdio') {
        this.limit =
            transport === 'reverse'
                ? 4 * 1024 * 1024
                : 10 * 1024 * 1024 - READ_HEADROOM;
    }

    receive(message: JSONRPCMessage): void {
        if (
            'method' in message &&
            'id' in message &&
            (message.method === 'initialize' ||
                message.method === 'server/discover') &&
            message.params?._meta?.[CLIENT_LIMIT] === MESSAGE_LIMIT
        ) {
            this.limit = MESSAGE_LIMIT;
            this.handshakeId = message.id;
        }
    }

    encode(message: JSONRPCMessage) {
        if (!('method' in message) && message.id === this.handshakeId) {
            this.handshakeId = undefined;
            if ('result' in message) {
                const { result } = message;
                message = {
                    ...message,
                    result: {
                        ...result,
                        _meta: {
                            ...result._meta,
                            [SERVER_LIMIT]: MESSAGE_LIMIT,
                        },
                    },
                };
            }
        }

        return encodeBounded(message, this.limit);
    }
}

// Also check the parsed stdio message: a peer must not use read headroom as payload.
export function encodeBounded(message: JSONRPCMessage, limit = MESSAGE_LIMIT) {
    let body = JSON.stringify(message);
    let bytes = Buffer.byteLength(body);
    if (bytes > limit) {
        const reason = `MCP message too large (limit ${limit} UTF-8 bytes)`;
        if ('method' in message || message.id === undefined)
            throw new Error(reason);
        // The request may already have taken effect. Report only this ID, never retry or echo data.
        message = {
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32603, message: reason },
        };
        body = JSON.stringify(message);
        bytes = Buffer.byteLength(body);
        if (bytes > limit) throw new Error(reason);
    }
    return { message, body, bytes };
}

import { Agent, ProxyAgent, WebSocket, fetch as undiciFetch } from 'undici';
import { REVERSE_WS_FRAME_LIMIT, REVERSE_WS_PROTOCOL } from './WsFrames.js';
import type { Dispatcher } from 'undici';
import type { Duplex } from 'node:stream';
import { checkServerIdentity } from 'node:tls';
import { selectProxyForOrigin } from '../../utils/proxy.js';

export function validateReverseUrl(value: string): URL {
    const url = new URL(value);
    if (
        !['http:', 'https:'].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        url.pathname !== '/api/mcp/reverse'
    )
        throw new Error(
            'Reverse URL must be an HTTP(S) base endpoint without credentials, query or fragment.',
        );
    return url;
}

export function reverseProxyUrl(
    url: URL,
    explicit?: string,
    env = process.env,
): URL | undefined {
    const selected =
        explicit ??
        selectProxyForOrigin(url, {
            httpProxy: env.HTTP_PROXY || env.http_proxy,
            httpsProxy: env.HTTPS_PROXY || env.https_proxy,
            noProxy: env.NO_PROXY || env.no_proxy,
        });
    if (selected === null || selected === undefined) return undefined;
    try {
        const proxy = new URL(selected);
        if (
            !['http:', 'https:'].includes(proxy.protocol) ||
            proxy.search ||
            proxy.hash
        )
            throw new Error('Invalid proxy');
        decodeURIComponent(proxy.username);
        decodeURIComponent(proxy.password);
        return proxy;
    } catch {
        throw new Error('Reverse proxy must be a valid HTTP(S) proxy URL.');
    }
}

/** One attempt's outbound control/data HTTP pool; never follows redirects or logs credentials. */
export function createReverseHttp(
    url: URL,
    proxy: URL | undefined,
    signal: AbortSignal,
) {
    const tls = {
        rejectUnauthorized: true,
        checkServerIdentity: (
            _hostname: string,
            certificate: Parameters<typeof checkServerIdentity>[1],
        ) =>
            checkServerIdentity(
                url.hostname.replace(/^\[|\]$/g, ''),
                certificate,
            ),
    };
    let proxyOptions: ProxyAgent.Options | undefined;
    if (proxy) {
        const address = new URL(proxy);
        const token =
            address.username || address.password
                ? 'Basic ' +
                  Buffer.from(
                      `${decodeURIComponent(address.username)}:${decodeURIComponent(address.password)}`,
                  ).toString('base64')
                : undefined;
        address.username = '';
        address.password = '';
        proxyOptions = {
            uri: address.href,
            token,
            requestTls: tls,
            proxyTls: { rejectUnauthorized: true },
        };
    }
    const dispatcher = proxyOptions
        ? new ProxyAgent(proxyOptions)
        : new Agent({ connect: tls });
    let upgraded: Duplex | undefined;
    let wsAgent: Agent | undefined;
    // Raw data legs are leased streams, not finite HTTP messages. In
    // particular PUT responds at EOF, while a proxy may hold GET headers until
    // the first byte. The separate ready handshake bounds attachment. Keep control
    // requests on the default policy, sharing the same owned connection pool.
    const dataDispatcher = dispatcher.compose(
        (dispatch) => (options, handler) =>
            dispatch(
                options.method === 'GET' || options.method === 'PUT'
                    ? { ...options, headersTimeout: 0, bodyTimeout: 0 }
                    : options,
                handler,
            ),
    );
    const requestWith =
        (selected: Dispatcher): typeof globalThis.fetch =>
        async (input, init) => {
            const request = new Request(input, init);
            const target = new URL(request.url);
            if (
                target.origin !== url.origin ||
                target.username ||
                target.password ||
                target.hash ||
                !target.pathname.startsWith(url.pathname + '/')
            )
                throw new Error('Reverse HTTP endpoint rejected');
            const response = await undiciFetch(target, {
                method: request.method,
                headers: Object.fromEntries(request.headers),
                body: request.body,
                duplex: 'half',
                signal: AbortSignal.any([signal, request.signal]),
                redirect: 'manual',
                dispatcher: selected,
            });
            return response as unknown as Response;
        };
    return {
        openWebSocket(headers: Record<string, string>) {
            const target = new URL(url);
            target.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
            target.pathname += '/ws';
            // ProxyAgent does not expose WebSocket limits to the parser. Apply
            // them on an outer Agent, never lending it the DATA pool to close.
            wsAgent = new Agent({
                connect: tls,
                webSocket: { maxPayloadSize: REVERSE_WS_FRAME_LIMIT },
                ...(proxyOptions && {
                    factory: () => new ProxyAgent(proxyOptions),
                }),
            });
            const control = wsAgent.compose(
                (dispatch) => (options, handler) => {
                    // Upgraded sockets leave the pool. Retain ownership for this attempt
                    // even if the peer never answers a WebSocket close frame.
                    const upgrade = handler.onRequestUpgrade!.bind(handler);
                    handler.onRequestUpgrade = (
                        controller,
                        status,
                        response,
                        socket,
                    ) => {
                        upgraded = socket;
                        upgrade(controller, status, response, socket);
                        if (signal.aborted) socket.destroy();
                    };
                    return dispatch(options, handler);
                },
            );
            return new WebSocket(target, {
                headers,
                protocols: [REVERSE_WS_PROTOCOL],
                dispatcher: control,
            });
        },
        fetch: requestWith(dispatcher),
        dataFetch: requestWith(dataDispatcher),
        async close() {
            upgraded?.destroy();
            await wsAgent?.destroy();
            await dispatcher.destroy();
        },
    };
}

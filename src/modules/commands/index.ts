import { createHash } from 'node:crypto';
import type { AuthInfo, McpServer } from '@modelcontextprotocol/server';
import type { SecurityManager } from '../../security.js';
import { registerServerCleanup } from '../../utils/server-lifecycle.js';
import { CommandManager } from './manager.js';
import { commandTasks } from './tasks.js';
import { registerCommandTools } from './tools.js';

// Only use authenticated factory context, never client metadata or HTTP headers.
// Today's HTTP listener authorizes a single shared bearer (or public access),
// hence one identity per listener when no verified SDK AuthInfo is supplied.
function identity(auth?: AuthInfo): string {
    if (!auth) return 'listener';
    const sub = auth.extra?.sub;
    const principal =
        typeof sub === 'string' || typeof sub === 'number'
            ? ['subject', sub]
            : ['token', createHash('sha256').update(auth.token).digest('hex')];
    return JSON.stringify([auth.clientId, principal, auth.resource?.href, [...auth.scopes].sort()]);
}

/** Owned by one server factory. Only modern HTTP outlives an SDK facade. */
export class CommandOwners {
    private readonly listeners = new Map<object, Map<string, CommandManager>>();
    private closed = false;

    private shared(listener: object, auth?: AuthInfo) {
        let owners = this.listeners.get(listener);
        if (!owners) {
            owners = new Map();
            this.listeners.set(listener, owners);
        }
        const key = identity(auth);
        let manager = owners.get(key);
        if (!manager) {
            manager = new CommandManager();
            owners.set(key, manager);
        }
        return manager;
    }

    bind(modern: boolean, listener?: object, auth?: AuthInfo) {
        if (this.closed) throw new Error('Command service is closing.');
        const manager = listener ? this.shared(listener, auth) : new CommandManager();
        const tasks = modern ? commandTasks(manager) : undefined;
        return {
            extensions: tasks ? [tasks] : [],
            register(server: McpServer, security: SecurityManager) {
                if (!listener) registerServerCleanup(server, () => manager.close());
                registerCommandTools(server, security, manager, tasks);
            },
        };
    }

    async close() {
        this.closed = true;
        const pending = [...this.listeners.values()].flatMap((owners) =>
            [...owners.values()].map((manager) => manager.close()),
        );
        const results = await Promise.allSettled(pending);
        const failed = results.filter((result) => result.status === 'rejected');
        if (failed.length)
            throw new AggregateError(
                failed.map((f) => f.reason),
                'HTTP command cleanup failed',
            );
        this.listeners.clear();
    }
}

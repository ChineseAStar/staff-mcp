import {
    TasksExtension,
    type CreateTaskParams,
    type DetailedTask,
    type TaskAccess,
    type TaskStore,
} from '@modelcontextprotocol/server/ext/tasks';
import type { Command, CommandManager } from './manager.js';
import { commandResult } from './results.js';
import { TASK_POLL_MS } from './limits.js';

function metadata(command: Command) {
    return {
        taskId: command.taskId,
        createdAt: new Date(command.createdAt).toISOString(),
        lastUpdatedAt: new Date(command.updatedAt).toISOString(),
        ttlMs: null,
        pollIntervalMs: TASK_POLL_MS,
    };
}

// Project the command itself. No second task lifecycle, ID translation, or
// detached promise that could settle differently from read_command.
export function commandTasks(manager: CommandManager) {
    const lookup = (id: string, access?: TaskAccess) => {
        if (access?.principal !== manager.principal) return;
        const task = manager.find(id);
        return task?.published ? task : undefined;
    };
    const store: TaskStore = {
        async create({ principal, context }: CreateTaskParams) {
            const id = context?.taskId;
            const task = typeof id === 'string' ? manager.find(id) : undefined;
            if (!task || task.published || principal !== manager.principal) {
                throw new Error('Command not found.');
            }
            task.published = true;
            return { ...metadata(task), status: 'working' };
        },
        async get(id, access): Promise<DetailedTask | undefined> {
            const task = lookup(id, access);
            if (!task) return;
            const base = metadata(task);
            if (!task.finished) return { ...base, status: 'working', statusMessage: task.status };
            if (task.status === 'stopped') return { ...base, status: 'cancelled' };
            // Nonzero exit and spawn failures are tool errors, not JSON-RPC failures.
            return { ...base, status: 'completed', result: commandResult(task.initialSnapshot(), true) };
        },
        async cancel(id, access) {
            const task = lookup(id, access);
            if (!task) return false;
            task.requestStop();
            return true;
        },
        async update(id, _answers, access) {
            // No outstanding input requests; ignore unmatched answers like the SDK store.
            return !!lookup(id, access);
        },
    };
    return new TasksExtension(store, {
        principal: () => manager.principal,
        defaultTtlMs: null,
        defaultPollIntervalMs: TASK_POLL_MS,
    });
}

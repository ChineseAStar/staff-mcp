// Previous direct TypeScript API only. MCP servers never import this owner.
import { CommandManager } from '../manager.js';
import { waitForCommand } from './wait.js';

const manager = new CommandManager();
const missing = { text: 'Task not found.', isError: true };

export async function executeCommandCore(command: string, cwd: string, timeout: number) {
    const task = manager.start(command, cwd);
    const result = await waitForCommand(task, timeout);
    if (task.finished) manager.forgetFinished(task.taskId);
    const content = result.content?.[0];
    const text = content?.type === 'text' ? content.text : '';
    return {
        text: task.finished ? text : `[Process still running; NOT killed]\n${text}`,
        isError: !!result.isError,
        taskId: task.finished ? undefined : task.taskId,
    };
}

export function listTasksCore() {
    const tasks = manager.list();
    return {
        text: tasks.length ? JSON.stringify(tasks) : 'No background tasks found.',
        isError: false,
    };
}

export async function getTaskLogsCore(taskId: string, tail: number, wait: number) {
    const task = manager.find(taskId);
    if (!task) return missing;
    const result = await task.read({ tail, waitMs: wait });
    const status =
        result.status === 'stopped'
            ? 'killed by stop'
            : `${result.status} (code: ${result.exitCode})`;
    return { text: `Status: ${status}\n${result.output}`, isError: false };
}

export async function stopTaskCore(taskId: string) {
    const task = manager.find(taskId);
    if (!task) return missing;
    const already = task.finished;
    const result = await task.stop();
    return { text: `Task ${taskId} ${already ? 'already ' : ''}${result.status}.`, isError: false };
}

export function cleanupAllTasks() {
    return manager.close();
}

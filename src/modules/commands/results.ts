import type { CallToolResult } from '@modelcontextprotocol/server';
import type { Command } from './manager.js';

export function commandResult(
    snapshot: ReturnType<Command['snapshot']>,
    execution = false,
): CallToolResult {
    const { taskId, status, exitCode, signal, elapsedMs, output, nextCursor, truncated } = snapshot;
    const text = [
        `${taskId ? `Task ID: ${taskId} | ` : ''}Status: ${status} | ${elapsedMs}ms`,
        ...(exitCode !== null ? [`Exit Code: ${exitCode}`] : []),
        ...(signal ? [`Signal: ${signal}`] : []),
        ...(nextCursor ? [`Next cursor: ${nextCursor}`] : []),
        ...(truncated ? ['[Output truncated]'] : []),
        ...(snapshot.hasMore ? ['[More output available: continue with nextCursor]'] : []),
        output,
    ].join('\n');
    const failed = status === 'spawn_failed' || (status === 'exited' && exitCode !== 0);
    return {
        content: [{ type: 'text', text }],
        structuredContent: snapshot,
        ...(execution && failed ? { isError: true } : {}),
    };
}

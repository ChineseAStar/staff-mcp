import type { CallToolResult } from '@modelcontextprotocol/server';
import type { Command } from './manager.js';

export function commandResult(
    snapshot: ReturnType<Command['snapshot']> & { alreadyFinished?: boolean },
    execution = false,
): CallToolResult {
    const { taskId, status, exitCode, signal, elapsedMs, output, nextCursor, truncated } = snapshot;
    const text = [
        `${taskId ? `Task ID: ${taskId} | ` : ''}Status: ${status} | ${elapsedMs}ms`,
        ...(snapshot.alreadyFinished ? ['Already finished; no signal sent. Use read_command for logs.'] : []),
        ...(exitCode !== null ? [`Exit Code: ${exitCode}`] : []),
        ...(signal ? [`Signal: ${signal}`] : []),
        ...(taskId ? [`Log: ${snapshot.totalChars} UTF-16 units total.`] : []),
        ...(snapshot.droppedPrefixChars ? [`Permanently dropped: ${snapshot.droppedPrefixChars} UTF-16 units from start.`] : []),
        ...(nextCursor ? [`Next cursor: ${nextCursor}`] : []),
        ...(snapshot.hasMore ? ['[More command logs: continue with nextCursor]'] : truncated ? ['[Tail exceeds the page budget; earlier text omitted]'] : []),
        output,
    ].join('\n');
    const failed = status === 'spawn_failed' || (status === 'exited' && exitCode !== 0);
    return {
        content: [{ type: 'text', text }],
        structuredContent: snapshot,
        ...(execution && failed ? { isError: true } : {}),
    };
}

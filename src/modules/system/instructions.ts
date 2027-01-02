import type { SecurityManager } from '../../security.js';
import { commandShell } from '../commands/process.js';

export function getMcpInstructions(security: SecurityManager, transfers: boolean): string {
    const container = security.mode === 'container';
    const [workspace, ...extra] = security.getAllowedDirs();
    const roots = ['workspace', ...extra.map(dir => JSON.stringify(dir))].join(', ');
    const shell = commandShell === true ? process.env.ComSpec || 'cmd.exe' : commandShell;
    const lines = [
        `${container ? 'Docker' : 'Host'} ${process.platform} ${shell} | Workspace: ${workspace}`,
    ];
    if (container) {
        // Container mode alone says nothing about the lifetime of a custom launcher's workspace.
        lines[0] += process.env.STAFF_MCP_WORKSPACE_BIND === workspace
            ? ' (persistent host mount)'
            : ' (persistence unknown)';
        lines.push('File tools & cwd: container-wide; relative paths start at workspace.');
        lines.push(`MCP file resources${transfers ? ' & transfers' : ''}: ${roots} only.`);
    } else {
        lines.push(`File tools & cwd: ${roots} only. Shell not sandboxed.`);
    }
    lines.push('Internal defaults: .staff/tmp/<task>/, .staff/notes/, .staff/cache/.');
    return lines.join('\n');
}

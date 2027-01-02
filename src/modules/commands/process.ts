import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { SHELL_INIT_COMMAND, shellInitPath } from '../../shell-init.js';

const windows = process.platform === 'win32';
export const commandShell = windows ? true : existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';

// Synchronous last resort only. No command IDs, output or lookup across owners.
const liveGroups = new Set<number>();
function onExit() {
    for (const pid of liveGroups) signalGroup(pid, 'SIGKILL');
}

export function signalGroup(pid: number, signal: 'SIGTERM' | 'SIGKILL') {
    if (windows) {
        const result = spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
            timeout: 2_000,
        });
        return result.status === 0;
    }
    try {
        process.kill(-pid, signal);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ESRCH';
    }
}

export function spawnCommand(command: string, cwd: string): ChildProcess {
    // spawn reports ENOENT against the shell even when only its cwd is missing.
    // The caller has already resolved and authorized this path.
    let dir;
    try {
        dir = statSync(cwd);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') throw new Error('Invalid cwd: working directory does not exist.');
        if (code === 'ENOTDIR') throw new Error('Invalid cwd: a path component is not a directory.');
        if (code === 'EACCES' || code === 'EPERM') throw new Error('Cannot access cwd: permission denied.');
        throw error;
    }
    if (!dir.isDirectory()) throw new Error('Invalid cwd: expected a directory, got a file.');

    const init = shellInitPath();
    const options: SpawnOptions = { cwd, detached: !windows, stdio: ['ignore', 'pipe', 'pipe'] };
    const child = init
        ? spawn(
              '/bin/bash',
              ['-O', 'expand_aliases', '-c', SHELL_INIT_COMMAND, 'staff-mcp', init, command],
              {
                  ...options,
                  env: { ...process.env, BASH_ENV: undefined },
              },
          )
        : spawn(command, { ...options, shell: commandShell });
    const pid = child.pid;
    if (pid !== undefined) {
        if (!liveGroups.size) process.once('exit', onExit);
        liveGroups.add(pid);
        child.once('close', () => {
            liveGroups.delete(pid);
            if (!liveGroups.size) process.off('exit', onExit);
        });
    }
    return child;
}

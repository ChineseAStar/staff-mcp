import type { Command } from '../manager.js';
import { commandResult } from '../results.js';

/** A client without Tasks gets an ordinary result after the full requested wait. */
export async function waitForCommand(command: Command, waitMs: number, signal?: AbortSignal) {
    await command.wait(waitMs - command.elapsedMs, signal);
    if (!command.finished) command.detached = true;
    return commandResult(command.initialSnapshot(), true);
}

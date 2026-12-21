import { CHARACTER_LIMIT } from '../../constants.js';

export const DEFAULT_WAIT_MS = 10_000;
export const MAX_WAIT_MS = 1_800_000;
export const QUICK_WAIT_MS = 100;
export const STOP_GRACE_MS = 2_000;
export const MAX_RUNNING = 32;
export const FINISHED_KEEP = 100;
export const FINISHED_TTL_MS = 60 * 60 * 1_000;
export const TASK_POLL_MS = 1_000;
export const LOG_MAX_CHARS = 500_000;
export const FINISHED_LOG_MAX_CHARS = 16_000_000;
// Leave space for both Staff's text header and ChatAI's routed JSON header.
// This also sets the boundary for retaining a completed one-shot command.
export const RESULT_MAX_CHARS = CHARACTER_LIMIT - 512;

/**
 * Gets the correct command name for the current platform (e.g. npm -> npm.cmd on Windows)
 */
export function getPlatformCommand(cmd: string): string {
  if (process.platform === "win32") {
    if (cmd === "npm") return "npm.cmd";
    if (cmd === "npx") return "npx.cmd";
  }
  return cmd;
}

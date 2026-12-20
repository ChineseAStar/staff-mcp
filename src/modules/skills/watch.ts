import * as fsSync from "fs";
import * as path from "path";

/** One endpoint watcher can publish invalidations for stateless request facades. */
export function watchProjectSkills(workingDir: string, onChange: () => void): () => void {
  // Watcher logic — 仅监听项目级 .staff/skills 目录
  // 目录不存在则自动创建；被删除后自动重建并恢复监听
  // 全局目录和内置目录的 skill 变动需重启才能生效
  const projectSkillDir = path.join(workingDir, ".staff", "skills");

  let watcher: fsSync.FSWatcher | null = null;
  let watchTimeout: NodeJS.Timeout | null = null;
  let disposed = false;
  const DEBOUNCE_MS = 1000; // 1秒防抖

  const stop = () => {
    if (disposed) return;
    disposed = true;
    if (watchTimeout) {
      clearTimeout(watchTimeout);
      watchTimeout = null;
    }
    const activeWatcher = watcher;
    watcher = null;
    activeWatcher?.close();
  };

  const handleWatchEvent = () => {
    if (disposed) return;
    if (watchTimeout) {
      clearTimeout(watchTimeout);
    }

    watchTimeout = setTimeout(() => {
      watchTimeout = null;
      if (disposed) return;
      try {
        onChange();
      } catch (err) {
        console.error("[SkillTools] Error reloading skills after file change:", err);
      }
    }, DEBOUNCE_MS);
  };

  const startWatcher = () => {
    if (disposed) return;
    if (!fsSync.existsSync(projectSkillDir)) {
      fsSync.mkdirSync(projectSkillDir, { recursive: true });
      console.log(`[SkillTools] Created project skill dir: ${projectSkillDir}`);
    }
    try {
      watcher = fsSync.watch(projectSkillDir, { recursive: true }, handleWatchEvent);
      console.log(`[SkillTools] Watching project skill dir: ${projectSkillDir}`);
      watcher.on("close", () => {
        watcher = null;
        if (disposed) return;
        console.log(`[SkillTools] Watch closed, re-establishing on: ${projectSkillDir}`);
        startWatcher();
      });
    } catch (e) {
      console.error(`[SkillTools] Failed to watch ${projectSkillDir}:`, e);
    }
  };

  startWatcher();
  return stop;
}

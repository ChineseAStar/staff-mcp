import type { McpServer } from "@modelcontextprotocol/server";
import { registerSkillCompatibility } from "./compat/tools.js";
import { registerSkillResources, type SkillResources } from "./resources.js";

export { watchProjectSkills } from "./watch.js";
export type { SkillResources } from "./resources.js";

export function registerSkills(
  server: McpServer,
  workingDir: string,
  profile: string,
  watchProjectChanges: boolean,
): SkillResources {
  const resources = registerSkillResources(server, workingDir, profile);
  registerSkillCompatibility(server, workingDir, profile, watchProjectChanges);
  return resources;
}

import type { McpServer, RegisteredPrompt } from "@modelcontextprotocol/server";
import { z } from "zod";
import { SkillManager, type SkillInfo } from "../manager.js";
import { watchProjectSkills } from "../watch.js";
import * as path from "path";
import { registerServerCleanup } from "../../../utils/server-lifecycle.js";

export function registerSkillCompatibility(
  server: McpServer,
  workingDir: string,
  profile: string = "default",
  watchProjectChanges = true,
): void {
  let skillsMap = SkillManager.loadSkills(workingDir, profile);
  const promptMap = new Map<string, RegisteredPrompt>();

  const getToolDescription = (list: SkillInfo[]) => {
    return list.length === 0
      ? "Load a specialized skill that provides domain-specific instructions and workflows. No skills are currently available."
      : [
          "The following skills provide specialized sets of instructions for particular tasks",
          "Invoke this tool to load a skill when a task matches one of the available skills listed below:",
          "",
          "<available_skills>",
          ...list.flatMap((skill) => [
            `  <skill>`,
            `    <name>${skill.name}</name>`,
            `    <description>${skill.description}</description>`,
            `  </skill>`,
          ]),
          "</available_skills>",
        ].join("\n");
  };

  const skillTool = server.registerTool(
    "skill",
    {
      description: getToolDescription(Object.values(skillsMap)),
      _meta: { "chat-ai/skill-compatibility": true },
      inputSchema: z
        .object({
          name: z.string().describe(`The name of the skill from available_skills`),
        })
        .strict(),
    },
    async ({ name }) => {
      skillsMap = SkillManager.loadSkills(workingDir, profile);
      const skill = skillsMap[name];

      if (!skill) {
        const available = Object.keys(skillsMap).join(", ");
        throw new Error(`Skill "${name}" not found. Available skills: ${available || "none"}`);
      }

      return {
        content: [
          {
            type: "text",
            text: buildSkillOutput(skill),
          },
        ],
        _meta: { persistent: true },
      };
    },
  );

  // read_skill_file
  server.registerTool(
    "read_skill_file",
    {
      description: "Read the contents of a file associated with a specific loaded skill.",
      _meta: { "chat-ai/skill-compatibility": true },
      inputSchema: z
        .object({
          skillName: z.string().describe('The name of the skill (e.g., "react-component")'),
          relativePath: z
            .string()
            .describe('The relative path of the file to read (e.g., "templates/Component.tsx")'),
        })
        .strict(),
    },
    async ({ skillName, relativePath }) => {
      skillsMap = SkillManager.loadSkills(workingDir, profile);
      const skill = Object.values(skillsMap).find((item) => item.name === skillName);

      if (!skill) {
        return {
          isError: true,
          content: [{ type: "text", text: `Error: Skill "${skillName}" not found.` }],
        };
      }

      try {
        const content = (await SkillManager.readSkillFile(skill, relativePath)).toString("utf-8");
        return {
          content: [
            {
              type: "text",
              text: content,
            },
          ],
          _meta: { persistent: true },
        };
      } catch (e: any) {
        return {
          isError: true,
          content: [{ type: "text", text: `Failed to read skill file: ${e.message}` }],
        };
      }
    },
  );

  const promptDescMap = new Map<string, string>();
  let currentToolDescription = getToolDescription(Object.values(skillsMap));

  const refreshPrompts = () => {
    const list = Object.values(skillsMap);

    const newToolDescription = getToolDescription(list);
    if (newToolDescription !== currentToolDescription) {
      currentToolDescription = newToolDescription;
      skillTool.update({ description: currentToolDescription });
    }

    // Intercept sendPromptListChanged to batch notifications
    let promptsChanged = false;
    const originalSendPromptListChanged = server.sendPromptListChanged;

    if (typeof originalSendPromptListChanged === "function") {
      server.sendPromptListChanged = () => {
        promptsChanged = true;
      };
    }

    try {
      // Remove old prompts that are no longer in skillsMap
      for (const name of promptMap.keys()) {
        if (!skillsMap[name]) {
          const registered = promptMap.get(name)!;
          registered.remove();
          promptMap.delete(name);
          promptDescMap.delete(name);
        }
      }

      // Add or update prompts
      for (const skill of list) {
        const oldDesc = promptDescMap.get(skill.name);

        const callbackFn = () => {
          const latestSkill = skillsMap[skill.name];
          return {
            messages: [
              {
                role: "user" as const,
                content: {
                  type: "text" as const,
                  text: latestSkill ? buildSkillOutput(latestSkill) : "Skill not found",
                },
              },
            ],
          };
        };

        if (promptMap.has(skill.name)) {
          if (oldDesc !== skill.description) {
            promptMap.get(skill.name)!.update({
              description: skill.description,
              callback: callbackFn,
            });
            promptDescMap.set(skill.name, skill.description);
          }
        } else {
          // The SDK stores prompts in a plain object and rejects inherited names.
          // These skills were previously lost by the manager's own plain object;
          // keep them available to tools/standard skills without breaking startup.
          if (Object.hasOwn(Object.prototype, skill.name)) {
            console.warn(
              "[SkillTools] Skill prompt omitted: name unsupported by the SDK prompt registry.",
            );
            continue;
          }
          const registered = server.registerPrompt(
            skill.name,
            {
              description: skill.description,
              argsSchema: z.object({}),
            },
            callbackFn,
          );
          promptMap.set(skill.name, registered);
          promptDescMap.set(skill.name, skill.description);
        }
      }
    } finally {
      // Restore and trigger one final notification if anything changed
      if (typeof originalSendPromptListChanged === "function") {
        server.sendPromptListChanged = originalSendPromptListChanged;
        if (promptsChanged) {
          server.sendPromptListChanged();
        }
      }
    }
  };

  refreshPrompts();

  // Ensure prompt capabilities are registered even if the initial skillsMap is empty
  if (promptMap.size === 0) {
    const dummy = server.registerPrompt("_dummy_", { description: "dummy" }, () => ({
      messages: [],
    }));
    dummy.remove();
  }

  if (watchProjectChanges) {
    registerServerCleanup(
      server,
      watchProjectSkills(workingDir, () => {
        skillsMap = SkillManager.loadSkills(workingDir, profile);
        refreshPrompts();
        server.sendResourceListChanged();
      }),
    );
  }
}

function buildSkillOutput(skill: SkillInfo): string {
  const dir = path.dirname(skill.location);

  return [
    `<skill_content name="${skill.name}">`,
    `# Skill: ${skill.name}`,
    "",
    skill.content.trim(),
    "",
    `Base directory: ${dir}`,
    "Relative paths in this skill are relative to this base directory.",
    "</skill_content>",
  ].join("\n");
}

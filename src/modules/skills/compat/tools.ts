import type { McpServer } from "@modelcontextprotocol/server";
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
  const getToolDescription = () => {
    const list = Object.values(SkillManager.loadSkills(workingDir, profile));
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
      description: getToolDescription(),
      _meta: { "chat-ai/skill-compatibility": true },
      inputSchema: z
        .object({
          name: z.string().describe(`The name of the skill from available_skills`),
        })
        .strict(),
    },
    async ({ name }) => {
      const skillsMap = SkillManager.loadSkills(workingDir, profile);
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
      const skill = SkillManager.loadSkills(workingDir, profile)[skillName];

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

  if (watchProjectChanges) {
    registerServerCleanup(
      server,
      watchProjectSkills(workingDir, () => {
        const description = getToolDescription();
        if (description !== skillTool.description) {
          skillTool.update({ description });
        }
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

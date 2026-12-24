import { load } from 'js-yaml';
import { z } from 'zod';

export const MAX_BYTES = 256 * 1024;
export const teamId = z.uuid();
const description = z.string().max(500);
const prompt = z.string().max(32_000);
const member = z.strictObject({
    id: z.uuid(),
    name: z
        .string()
        .min(1)
        .max(48)
        .regex(/^[\p{L}\p{N}_-]+$/u),
    mode: z.enum(['primary', 'subagent']),
    description,
    system_prompt: prompt,
});

// The same portable format is required on disk and on the wire. In particular
// neither member bindings nor the revision are part of a team.
export const team = z.strictObject({
    version: z.literal(1),
    id: teamId,
    name: z.string().trim().min(1).max(80),
    description,
    allowFork: z.boolean(),
    members: z
        .array(member)
        .min(1)
        .max(32)
        .refine((members) => {
            const names = new Set(['FORK', 'PARENT']);
            const ids = new Set<string>();
            let primary = 0;
            for (const member of members) {
                const name = member.name.toLowerCase().toUpperCase();
                const id = member.id.toLowerCase();
                if (names.has(name) || ids.has(id)) return false;
                names.add(name);
                ids.add(id);
                if (member.mode === 'primary') primary++;
            }
            return primary === 1;
        }),
});

// Agent metadata is a projection, not a binding or a member. Never forward
// arbitrary frontmatter (including a prompt that could override the body).
const agent = z.object({
    name: z.string().min(1).max(256),
    description,
    mode: z.enum(['primary', 'subagent', 'all']),
});

export function parseAgent(text: string) {
    const match =
        /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/.exec(
            text,
        );
    if (!match) throw new Error('Missing agent frontmatter');
    const metadata = load(match[1], { maxAliases: 0, maxDepth: 8 });
    return {
        ...agent.parse(metadata),
        system_prompt: prompt.parse(match[2].trim()),
    };
}

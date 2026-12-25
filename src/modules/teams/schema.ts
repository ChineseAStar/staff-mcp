import { constructFromEvents, dump, EVENT_ID, parseEvents } from 'js-yaml';
import { z } from 'zod';

export const MAX_BYTES = 256 * 1024;
export const teamId = z.uuid();
const description = z.string().max(500);
const prompt = z.string().max(32_000);
const memberName = z
    .string()
    .min(1)
    .max(48)
    .regex(/^[\p{L}\p{N}_-]+$/u)
    .refine((name) => !['fork', 'parent'].includes(name.toLowerCase()));
const member = z.strictObject({
    id: z.uuid(),
    name: memberName,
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
            const names = new Set<string>();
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

// Keep safe existing basenames (including embedded spaces and dots) verbatim.
// Never interpret an id as a path, Windows device/stream or temporary file.
export const agentId = z
    .string()
    .min(1)
    .refine(
        (id) =>
            Buffer.byteLength(id) <= 252 &&
            id === id.trim() &&
            !/^[.]|[.]$|[<>:"/\\|?*\p{Cc}\p{Cs}]/u.test(id) &&
            !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$) *(?:\.|$)/i.test(
                id,
            ),
    );

// Legacy templates are a projection: never forward arbitrary frontmatter
// (including a system_prompt that could override the Markdown body).
const metadata = z.object({
    name: z.string().min(1).max(256),
    description,
    mode: z.enum(['primary', 'subagent', 'all']),
});
const writableMetadata = z.strictObject({
    ...metadata.shape,
    name: memberName,
    description: description.refine((value) => value.isWellFormed()),
});
export const agent = writableMetadata.extend({
    system_prompt: prompt.regex(
        /^[^\u0000-\u0008\u000b\u000e-\u001f\p{Cs}]*$/u,
    ),
});

// The YAML loader discards comments, anchors and explicit tags. A '#' in a
// quoted value or a Markdown heading, however, is ordinary user content.
function plainHeader(source: string, events: ReturnType<typeof parseEvents>) {
    let end = 0;
    for (const event of events) {
        if ('anchorStart' in event && event.anchorStart >= 0) return false;
        if ('tagStart' in event && event.tagStart >= 0) return false;
        if (event.type === EVENT_ID.DOCUMENT && event.directives.length)
            return false;
        if (event.type !== EVENT_ID.SCALAR) continue;
        if (source.slice(end, event.valueStart).includes('#')) return false;
        end = event.valueEnd;
    }
    return !source.slice(end).includes('#');
}

export function parseAgent(text: string) {
    const match =
        /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)([\s\S]*)$/.exec(
            text,
        );
    if (!match) throw new Error('Missing agent frontmatter');
    const [, source, newline, body] = match;
    const events = parseEvents(source, { maxDepth: 8 });
    const docs = constructFromEvents(events, { source, maxAliases: 0 });
    if (docs.length !== 1) throw new Error('Expected one agent definition');
    const fields = metadata.parse(docs[0]);
    // Only the optional blank line and final newline belong to the file
    // framing. Preserve all other whitespace when managing a template.
    const content = body.startsWith(newline)
        ? body.slice(newline.length)
        : body;
    const system_prompt = content.endsWith(newline)
        ? content.slice(0, -newline.length)
        : content;
    const valid = prompt.safeParse(system_prompt);
    return {
        agent: {
            ...fields,
            system_prompt: valid.success
                ? valid.data
                : prompt.parse(body.trim()),
        },
        editable:
            valid.success &&
            writableMetadata.safeParse(docs[0]).success &&
            plainHeader(source, events),
    };
}

export function serializeAgent({
    system_prompt,
    ...fields
}: z.infer<typeof agent>) {
    const header = dump(fields, { lineWidth: -1, forceQuotes: true });
    return `---\n${header}---\n\n${system_prompt}\n`;
}

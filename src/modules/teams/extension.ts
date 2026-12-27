import type { McpServer } from '@modelcontextprotocol/server';
import { accessSync, constants, lstatSync, realpathSync } from 'node:fs';
import { readdir, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { extensionError, parse } from '../../extensions/protocol.js';
import { enqueueFileWrite } from '../../utils/file-write-queue.js';
import { type FileCore, fail, fileError } from '../files/file-core.js';
import {
    MAX_BYTES,
    agent,
    agentId,
    parseAgent,
    serializeAgent,
    team,
    teamId,
} from './schema.js';

const TEAMS = 'cc.qqxing/teams';
const AGENTS = 'cc.qqxing/agents';
const teamsDir = '.staff/teams';
const agentsDir = '.staff/agents';
const revision = z.string().min(1);
const saveParams = z.strictObject({ team, revision: revision.nullable() });
const deleteParams = z.strictObject({ teamId, revision });
const saveAgentParams = z
    .strictObject({ id: agentId, agent, revision: revision.nullable() })
    .refine(
        ({ id, revision }) =>
            revision !== null || /^[\p{L}\p{N}_-]+$/u.test(id),
    );
const deleteAgentParams = z.strictObject({ id: agentId, revision });

// Discovery is synchronous and must not create directories. Recheck on writes,
// including the file itself: rename/unlink only require a writable parent.
function writable(core: FileCore, dir: string, filename?: string) {
    try {
        const root = core.root('main', true).directory;
        if (path.relative(root, realpathSync(root))) return false;
        let current = root;
        for (const part of ['', ...dir.split('/')]) {
            current = path.join(current, part);
            const stat = lstatSync(current, { throwIfNoEntry: false });
            if (!stat) return current !== root;
            if (!stat.isDirectory() || !(stat.mode & 0o222)) return false;
            accessSync(current, constants.W_OK | constants.X_OK);
        }
        if (filename) {
            const file = path.join(current, filename);
            const stat = lstatSync(file, { throwIfNoEntry: false });
            if (stat) {
                if (!stat.isFile() || !(stat.mode & 0o222)) return false;
                accessSync(file, constants.W_OK);
            }
        }
        return true;
    } catch {
        return false;
    }
}

async function read(core: FileCore, file: string, expected?: string) {
    const result = await core.readText('main', file, MAX_BYTES);
    // An externally edited definition may now be invalid. Report a stale
    // writer's conflict before parsing, never overwrite the edit.
    if (expected !== undefined && expected !== result.version)
        fail('VERSION_CONFLICT', 'Definition has changed');
    return result;
}

async function readTeam(core: FileCore, id: string, expected?: string) {
    const { text, version } = await read(
        core,
        `${teamsDir}/${id}/team.json`,
        expected,
    );
    const value = team.parse(JSON.parse(text));
    if (value.id !== id)
        fail('INVALID_TEAM', 'Team id does not match directory');
    return { team: value, revision: version };
}

async function readAgent(core: FileCore, id: string, expected?: string) {
    const { text, version } = await read(
        core,
        `${agentsDir}/${id}.md`,
        expected,
    );
    return { id, revision: version, ...parseAgent(text) };
}

async function scan(
    core: FileCore,
    dir: string,
    warnings: string[],
    visit: (name: string) => Promise<void>,
) {
    let names;
    try {
        names = await readdir(await core.resolve('main', dir));
    } catch (error) {
        if (fileError(error).code !== 'NOT_FOUND')
            warnings.push(`Cannot read ${dir}`);
        return;
    }
    for (const name of names.sort()) {
        try {
            await visit(name);
        } catch (error) {
            // A deleted team can leave unrelated files in its directory.
            if (fileError(error).code !== 'NOT_FOUND')
                warnings.push(`Skipped invalid or unreadable ${dir}/${name}`);
        }
    }
}

async function listTeams(core: FileCore) {
    const warnings: string[] = [];
    const teams: Awaited<ReturnType<typeof readTeam>>[] = [];
    const agents: z.infer<typeof agent>[] = [];
    await scan(core, teamsDir, warnings, async (name) => {
        if (teamId.safeParse(name).success)
            teams.push(await readTeam(core, name));
    });
    // Keep the original four-field, trimmed copy projection, even for legacy
    // templates that aren't manageable through the independent agents RPC.
    await scan(core, agentsDir, warnings, async (name) => {
        if (!name.endsWith('.md')) return;
        const { agent } = await readAgent(core, name.slice(0, -3));
        agents.push({ ...agent, system_prompt: agent.system_prompt.trim() });
    });
    return { teams, agents, ...(warnings.length ? { warnings } : {}) };
}

async function listAgents(core: FileCore, canWrite: boolean) {
    const warnings: string[] = [];
    const agents: Awaited<ReturnType<typeof readAgent>>[] = [];
    await scan(core, agentsDir, warnings, async (name) => {
        if (!name.endsWith('.md')) return;
        const entry = await readAgent(core, agentId.parse(name.slice(0, -3)));
        entry.editable &&= canWrite && writable(core, agentsDir, name);
        agents.push(entry);
    });
    return { agents, ...(warnings.length ? { warnings } : {}) };
}

async function save(
    core: FileCore,
    file: string,
    text: string,
    revision: string | null,
) {
    if (Buffer.byteLength(text) > MAX_BYTES)
        fail('TOO_LARGE', 'Definition exceeds 256 KiB');
    if (revision !== null) return core.saveText('main', file, text, revision);
    let parent = '';
    for (const part of path.posix.dirname(file).split('/')) {
        parent = path.posix.join(parent, part);
        try {
            await core.mkdir('main', parent);
        } catch (error) {
            if (fileError(error).code !== 'ALREADY_EXISTS') throw error;
        }
    }
    return core.createFile('main', file, text);
}

function change<T>(
    core: FileCore,
    canWrite: boolean,
    file: string,
    task: (full: string) => Promise<T>,
) {
    const full = path.join(core.root('main').directory, file);
    // Serialize by workspace file across SDK facades. FileCore also compares
    // the raw-byte revision under its shared file-tools lock at publication.
    return enqueueFileWrite(full, async () => {
        if (
            !canWrite ||
            !writable(core, path.posix.dirname(file), path.posix.basename(file))
        )
            extensionError('READ_ONLY', 'Storage is not writable');
        try {
            return await task(full);
        } catch (error) {
            const { code, message } = fileError(error);
            if (
                ['ALREADY_EXISTS', 'NOT_FOUND', 'VERSION_CONFLICT'].includes(
                    code,
                )
            )
                extensionError(
                    'VERSION_CONFLICT',
                    'Definition changed; reload before retrying',
                );
            extensionError(code, message);
        }
    });
}

function changeTeam(
    core: FileCore,
    canWrite: boolean,
    request: z.infer<typeof saveParams> | z.infer<typeof deleteParams>,
) {
    const id = 'team' in request ? request.team.id : request.teamId;
    const file = `${teamsDir}/${id}/team.json`;
    return change(core, canWrite, file, async (full) => {
        const { revision } = request;
        if (revision !== null) await readTeam(core, id, revision);
        if ('team' in request) {
            const result = await save(
                core,
                file,
                JSON.stringify(request.team),
                revision,
            );
            return { team: request.team, revision: result.version };
        }
        await core.delete('main', file, false, request.revision);
        // The JSON is the only owned file. Never recursively delete siblings.
        const parent = path.dirname(full);
        await core.toolWrite(parent, () => rmdir(parent)).catch(() => {});
        return { ok: true };
    });
}

function changeAgent(
    core: FileCore,
    canWrite: boolean,
    request:
        | z.infer<typeof saveAgentParams>
        | z.infer<typeof deleteAgentParams>,
) {
    const { id, revision } = request;
    const file = `${agentsDir}/${id}.md`;
    return change(core, canWrite, file, async () => {
        if (
            revision !== null &&
            !(await readAgent(core, id, revision)).editable
        )
            fail(
                'READ_ONLY',
                'Cannot edit this definition losslessly; copy it to a new id',
            );
        if ('agent' in request) {
            const result = await save(
                core,
                file,
                serializeAgent(request.agent),
                revision,
            );
            return {
                id,
                revision: result.version,
                agent: request.agent,
                editable: true,
            };
        }
        await core.delete('main', file, false, request.revision);
        return { ok: true };
    });
}

export function registerTeams(server: McpServer, core: FileCore) {
    const canWrite = writable(core, teamsDir);
    const canWriteAgents = writable(core, agentsDir);
    const capability = {
        [TEAMS]: { version: 1, writable: canWrite },
        [AGENTS]: { version: 1, writable: canWriteAgents },
    };
    server.server.registerCapabilities({
        extensions: capability,
        experimental: capability,
    });
    server.server.setRequestHandler(
        `${TEAMS}/v1/list`,
        { params: z.strictObject({}) },
        () => listTeams(core),
    );
    server.server.setRequestHandler(
        `${TEAMS}/v1/save`,
        { params: z.unknown() },
        (input) => changeTeam(core, canWrite, parse(saveParams, input)),
    );
    server.server.setRequestHandler(
        `${TEAMS}/v1/delete`,
        { params: z.unknown() },
        (input) => changeTeam(core, canWrite, parse(deleteParams, input)),
    );
    server.server.setRequestHandler(
        `${AGENTS}/v1/list`,
        { params: z.strictObject({}) },
        () => listAgents(core, canWriteAgents),
    );
    server.server.setRequestHandler(
        `${AGENTS}/v1/save`,
        { params: z.unknown() },
        (input) =>
            changeAgent(core, canWriteAgents, parse(saveAgentParams, input)),
    );
    server.server.setRequestHandler(
        `${AGENTS}/v1/delete`,
        { params: z.unknown() },
        (input) =>
            changeAgent(core, canWriteAgents, parse(deleteAgentParams, input)),
    );
}

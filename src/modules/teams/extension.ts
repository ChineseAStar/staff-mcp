import type { McpServer } from '@modelcontextprotocol/server';
import { accessSync, constants, lstatSync, realpathSync } from 'node:fs';
import { readdir, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { extensionError, parse } from '../../extensions/protocol.js';
import { enqueueFileWrite } from '../../utils/file-write-queue.js';
import { type FileCore, fail, fileError } from '../files/file-core.js';
import { MAX_BYTES, parseAgent, team, teamId } from './schema.js';

const TEAMS = 'cc.qqxing/teams';
const teamsDir = '.staff/teams';
const agentsDir = '.staff/agents';
const revision = z.string().min(1);
const saveParams = z.strictObject({ team, revision: revision.nullable() });
const deleteParams = z.strictObject({ teamId, revision });

// Discovery is synchronous and must not create directories. Recheck on writes,
// including the file itself: rename/unlink only require a writable parent.
function writable(core: FileCore, id?: string) {
    try {
        const root = core.root('main', true).directory;
        if (path.relative(root, realpathSync(root))) return false;
        const dirs = [
            root,
            path.join(root, '.staff'),
            path.join(root, teamsDir),
        ];
        if (id) dirs.push(path.join(root, teamsDir, id));
        for (const dir of dirs) {
            const stat = lstatSync(dir, { throwIfNoEntry: false });
            if (!stat) return dir !== root;
            if (!stat.isDirectory() || !(stat.mode & 0o222)) return false;
            accessSync(dir, constants.W_OK | constants.X_OK);
        }
        if (id) {
            const file = path.join(root, teamsDir, id, 'team.json');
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

async function readTeam(core: FileCore, id: string, expected?: string) {
    const file = `${teamsDir}/${id}/team.json`;
    const { text, version } = await core.readText('main', file, MAX_BYTES);
    // An externally edited team can now be invalid. A stale writer still needs
    // a conflict, not a JSON parse error or permission to overwrite the edit.
    if (expected !== undefined && expected !== version)
        fail('VERSION_CONFLICT', 'Team has changed');
    const value = team.parse(JSON.parse(text));
    if (value.id !== id)
        fail('INVALID_TEAM', 'Team id does not match directory');
    return { team: value, revision: version };
}

async function list(core: FileCore) {
    const warnings: string[] = [];
    const teams: Awaited<ReturnType<typeof readTeam>>[] = [];
    const agents: ReturnType<typeof parseAgent>[] = [];
    for (const dir of [teamsDir, agentsDir]) {
        let names;
        try {
            names = await readdir(await core.resolve('main', dir));
        } catch (error) {
            if (fileError(error).code !== 'NOT_FOUND')
                warnings.push(`Cannot read ${dir}`);
            continue;
        }
        for (const name of names.sort()) {
            const entry = `${dir}/${name}`;
            try {
                if (dir === teamsDir) {
                    if (teamId.safeParse(name).success)
                        teams.push(await readTeam(core, name));
                } else if (name.endsWith('.md')) {
                    const { text } = await core.readText(
                        'main',
                        entry,
                        MAX_BYTES,
                    );
                    agents.push(parseAgent(text));
                }
            } catch (error) {
                // A deleted team can leave unrelated files in its directory.
                if (fileError(error).code !== 'NOT_FOUND')
                    warnings.push(`Skipped invalid or unreadable ${entry}`);
            }
        }
    }
    return { teams, agents, ...(warnings.length ? { warnings } : {}) };
}

async function ensureTeamDir(core: FileCore, dir: string) {
    for (const parent of ['.staff', teamsDir, dir]) {
        try {
            await core.mkdir('main', parent);
        } catch (error) {
            if (fileError(error).code !== 'ALREADY_EXISTS') throw error;
        }
    }
}

function change(
    core: FileCore,
    canWrite: boolean,
    request: z.infer<typeof saveParams> | z.infer<typeof deleteParams>,
) {
    const id = 'team' in request ? request.team.id : request.teamId;
    const dir = `${teamsDir}/${id}`;
    const file = `${dir}/team.json`;
    const full = path.join(core.root('main').directory, file);

    // Serialize by workspace file across SDK facades. FileCore also compares
    // the raw-byte revision under its shared file-tools lock at publication.
    return enqueueFileWrite(full, async () => {
        if (!canWrite || !writable(core, id))
            extensionError('READ_ONLY', 'Team storage is not writable');
        try {
            const { revision } = request;
            if (revision !== null) await readTeam(core, id, revision);
            if ('team' in request) {
                const text = JSON.stringify(request.team);
                if (Buffer.byteLength(text) > MAX_BYTES)
                    fail('TOO_LARGE', 'Team JSON exceeds 256 KiB');
                if (revision === null) await ensureTeamDir(core, dir);
                const result =
                    revision === null
                        ? await core.createFile('main', file, text)
                        : await core.saveText('main', file, text, revision);
                return { team: request.team, revision: result.version };
            }
            await core.delete('main', file, false, request.revision);
            // The JSON is the only owned file. Never recursively delete siblings.
            const parent = path.dirname(full);
            await core.toolWrite(parent, () => rmdir(parent)).catch(() => {});
            return { ok: true };
        } catch (error) {
            const { code, message } = fileError(error);
            if (
                ['ALREADY_EXISTS', 'NOT_FOUND', 'VERSION_CONFLICT'].includes(
                    code,
                )
            )
                extensionError(
                    'VERSION_CONFLICT',
                    'Team changed; reload before retrying',
                );
            extensionError(code, message);
        }
    });
}

export function registerTeams(server: McpServer, core: FileCore) {
    const canWrite = writable(core);
    const capability = { [TEAMS]: { version: 1, writable: canWrite } };
    server.server.registerCapabilities({
        extensions: capability,
        experimental: capability,
    });
    server.server.setRequestHandler(
        `${TEAMS}/v1/list`,
        { params: z.strictObject({}) },
        () => list(core),
    );
    server.server.setRequestHandler(
        `${TEAMS}/v1/save`,
        { params: z.unknown() },
        (input) => change(core, canWrite, parse(saveParams, input)),
    );
    server.server.setRequestHandler(
        `${TEAMS}/v1/delete`,
        { params: z.unknown() },
        (input) => change(core, canWrite, parse(deleteParams, input)),
    );
}

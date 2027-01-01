import { useEffect, useRef, useState } from 'react';
import { bridge, errorMessage } from './bridge';
import { withinPath } from './tree-types';
import type { Entry } from './tree-types';

export type SourceAction = 'copy' | 'cut' | 'saveAs';

interface Cut {
    rootId: string;
    path: string;
    version: string;
}

interface Options {
    rootId: string;
    available: boolean;
    writable: boolean;
    copyText: (text: string) => Promise<void>;
    assertSaved: (path: string) => void;
    move: (source: Cut, directory: string) => Promise<void>;
    notify: (notice: {
        kind: 'error' | 'info' | 'success';
        text: string;
    }) => void;
}

// These are local port requests, never file-manager RPCs. A dialog receipt
// confirms only that the host accepted the request, not a completed transfer.
async function relay(
    method: 'fileCopy' | 'fileSaveAs' | 'filePaste' | 'fileClipboardClear',
    params:
        | { rootId: string; path: string; directory?: true }
        | Record<string, never>,
) {
    const result = await bridge.request<{ ok: true }>(method, params);
    if (result?.ok !== true) throw new Error('宿主未确认文件操作。');
}

export function useFileClipboard({
    rootId,
    available,
    writable,
    copyText,
    assertSaved,
    move,
    notify,
}: Options) {
    // The shared clipboard is an availability bit only. A cut (including its
    // version) belongs to this iframe and cannot be sent to another instance.
    const [clipboard, setClipboard] = useState<'host' | Cut>();
    const pendingCut = useRef<Entry | undefined>(undefined);
    const moving = useRef(false);
    const cut =
        clipboard !== 'host' && clipboard?.rootId === rootId
            ? clipboard
            : undefined;
    const canPaste = writable && (!!cut || clipboard === 'host');

    useEffect(
        () =>
            bridge.onFileClipboard((present) => {
                if (present) {
                    pendingCut.current = undefined;
                    setClipboard('host');
                } else
                    setClipboard((current) =>
                        current === 'host' ? undefined : current,
                    );
            }),
        [],
    );

    useEffect(() => {
        pendingCut.current = undefined;
        setClipboard((current) => (current === 'host' ? current : undefined));
    }, [rootId, writable]);

    function forgetCut(targetRoot: string, path: string) {
        if (targetRoot !== rootId) return;
        if (pendingCut.current && withinPath(pendingCut.current.path, path))
            pendingCut.current = undefined;
        setClipboard((current) =>
            current &&
            current !== 'host' &&
            current.rootId === targetRoot &&
            withinPath(current.path, path)
                ? undefined
                : current,
        );
    }

    function canRelay(entry: Entry) {
        return entry.type === 'directory'
            ? bridge.directoryRelay
            : entry.type === 'file' && bridge.fileRelay;
    }

    function allows(action: SourceAction, entry: Entry) {
        if (!available || !entry.path) return false;
        if (action === 'copy') return true;
        if (action === 'cut') return writable && entry.type !== 'symlink';
        return canRelay(entry);
    }

    async function startCut(entry: Entry) {
        // Even a second cut on the same row must supersede the first stat.
        const source = { ...entry };
        pendingCut.current = source;
        try {
            if (bridge.fileRelay) await relay('fileClipboardClear', {});
            if (pendingCut.current !== source) return;
            setClipboard(undefined);
            const result = await bridge.request<{
                type: Entry['type'];
                readOnly: boolean;
                version: string;
            }>('stat', {
                rootId,
                path: source.path,
                includeVersion: true,
            });
            if (pendingCut.current !== source) return;
            if (
                result.readOnly ||
                result.type !== source.type ||
                typeof result.version !== 'string' ||
                !result.version
            )
                throw new Error('剪切源已变化或不可写，请刷新后重试。');
            assertSaved(source.path);
            setClipboard({
                rootId,
                path: source.path,
                version: result.version,
            });
            notify({
                kind: 'info',
                text: `已剪切 ${source.name}，请在同一根目录内粘贴，按 Esc 取消。`,
            });
        } catch (error) {
            if (pendingCut.current === source)
                notify({ kind: 'error', text: errorMessage(error) });
        } finally {
            if (pendingCut.current === source) pendingCut.current = undefined;
        }
    }

    async function sendSource(method: 'fileCopy' | 'fileSaveAs', entry: Entry) {
        assertSaved(entry.path);
        await relay(method, {
            rootId,
            path: entry.path,
            ...(entry.type === 'directory' ? { directory: true as const } : {}),
        });
    }

    async function copyEntry(entry: Entry) {
        // A new copy supersedes a cut even on path-only hosts or when relay fails.
        pendingCut.current = undefined;
        setClipboard(undefined);
        if (!canRelay(entry)) return copyText(entry.path);
        // Dispatch both while the copy gesture is active. Either can succeed alone.
        const [file, path] = await Promise.allSettled([
            sendSource('fileCopy', entry),
            bridge.request('copy', { text: entry.path }),
        ]);
        if (file.status === 'rejected') {
            const prefix =
                path.status === 'fulfilled'
                    ? '仅复制了相对路径。'
                    : '复制失败。';
            notify({ kind: 'error', text: prefix + errorMessage(file.reason) });
        } else if (path.status === 'rejected') {
            notify({
                kind: 'info',
                text: '可在文件列表中粘贴，但相对路径未写入系统剪贴板。',
            });
        } else {
            notify({
                kind: 'success',
                text: `已复制 ${entry.name}，相对路径已写入剪贴板。`,
            });
        }
    }

    async function sourceAction(action: SourceAction, entry: Entry) {
        if (!allows(action, entry) || moving.current) return;
        try {
            if (action === 'copy') return await copyEntry(entry);
            if (action === 'saveAs')
                return await sendSource('fileSaveAs', entry);
            assertSaved(entry.path);
            await startCut(entry);
        } catch (error) {
            notify({ kind: 'error', text: errorMessage(error) });
        }
    }

    async function paste(directory: string) {
        if (!canPaste || moving.current || pendingCut.current) return;
        try {
            if (!cut)
                return await relay('filePaste', { rootId, path: directory });
            assertSaved(cut.path);
            moving.current = true;
            await move(cut, directory);
            setClipboard((current) => (current === cut ? undefined : current));
        } catch (error) {
            notify({ kind: 'error', text: errorMessage(error) });
        } finally {
            moving.current = false;
        }
    }

    function clear() {
        if (!available || moving.current || (!clipboard && !pendingCut.current))
            return false;
        pendingCut.current = undefined;
        setClipboard(undefined);
        if (bridge.fileRelay)
            void relay('fileClipboardClear', {}).catch((error) =>
                notify({ kind: 'error', text: errorMessage(error) }),
            );
        notify({ kind: 'info', text: '已清除文件剪贴板。' });
        return true;
    }

    return {
        cutPath: cut?.path,
        canPaste,
        canRelay,
        allows,
        sourceAction,
        paste,
        clear,
        forgetCut,
    };
}

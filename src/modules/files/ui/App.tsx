import {
    useCallback,
    useEffect,
    useRef,
    useState,
    useSyncExternalStore,
} from 'react';
import type { CSSProperties } from 'react';
import type { EditorView } from '@codemirror/view';
import { redo, undo } from '@codemirror/commands';
import { openSearchPanel } from '@codemirror/search';
import { bridge, BridgeError, errorMessage } from './bridge';
import type { FileNavigation } from './bridge';
import { TextEditor } from './Editor';
import { isMarkdown, MarkdownPreview } from './MarkdownPreview';
import { FileContextMenu } from './FileContextMenu';
import { DirectoryTree } from './DirectoryTree';
import {
    collectDroppedEntries,
    hasFilePayload,
    validateHostDropEntries,
} from './tree-input';
import type { HostDropEvent, HostDropLayout } from './host-file-drop';
import { useFileClipboard } from './useFileClipboard';
import { useDirectoryTree } from './useDirectoryTree';
import type { InitialPage } from './useDirectoryTree';
import { parentPath, withinPath } from './tree-types';
import type { Entry } from './tree-types';
import {
    MAX_FILE_SIZE,
    transferActive,
    transferHasByteProgress,
    transferLabels,
    useTransfers,
} from './transfers';
import { formatSize, Icon, IconButton, Menu, Modal } from './ui';
import type { IconName } from './ui';
import { TEXT_LIMIT, TEXT_PREVIEW_LIMIT } from '../text-limits';

interface Root {
    rootId: string;
    name: string;
    readOnly: boolean;
}

interface FileStat extends Omit<Entry, 'name'> {
    version?: string;
    isText: boolean;
    readOnly: boolean;
}

type OpenTextResult = { size: number; readOnly: boolean } & (
    | { text: string; encoding: string; version: string }
    | { text?: never }
);

interface FileTab {
    path: string;
    id: string;
    rootId: string;
    name: string;
    kind: 'pending' | 'text' | 'image' | 'binary';
    text: string;
    savedText: string;
    version: string;
    encoding: string;
    size: number;
    readOnly: boolean;
    revision: number;
    busy?: boolean;
    conflict?: boolean;
    error?: string;
    image?: string;
    preview?: boolean;
}

type LocateRequest = Pick<FileTab, 'rootId' | 'path'> &
    ({ id: string; signal?: never } | { id?: never; signal: AbortSignal });

interface Creation {
    kind: 'create' | 'mkdir';
    rootId: string;
    directory: string;
    name: string;
    busy: boolean;
    error?: string;
    trigger?: HTMLElement;
    epoch: number;
}

type MenuTarget = { kind: 'entry'; entry: Entry } | { kind: 'blank' };

type Dialog =
    | {
          kind: 'rename' | 'move' | 'delete';
          rootId: string;
          target: FileStat & { name: string; version: string };
      }
    | { kind: 'close'; tabIds: string[] }
    | { kind: 'reread'; tabId: string }
    | { kind: 'copy'; text: string };

const dialogTitles: Record<Dialog['kind'], string> = {
    rename: '重命名',
    move: '移动到同一根目录',
    delete: '确认删除',
    close: '关闭文件：有未保存的修改',
    reread: '重新读取服务器文件',
    copy: '手动复制',
};

function joinPath(directory: string, name: string) {
    return directory ? `${directory}/${name}` : name;
}

function fileName(path: string) {
    return path.split('/').pop() ?? path;
}

function isDirty(tab: FileTab) {
    return tab.kind === 'text' && tab.text !== tab.savedText;
}

function hasMarkdownPreview(tab: FileTab) {
    return isMarkdown(tab.name) && tab.size <= TEXT_LIMIT;
}

function affected(tab: FileTab, rootId: string, path: string) {
    return tab.rootId === rootId && withinPath(tab.path, path);
}

// Only inert raster formats become img data URLs. SVG/HTML remain text or binary.
const rasterMimeTypes = new Map([
    ['png', 'image/png'],
    ['jpg', 'image/jpeg'],
    ['jpeg', 'image/jpeg'],
    ['gif', 'image/gif'],
    ['webp', 'image/webp'],
    ['avif', 'image/avif'],
    ['bmp', 'image/bmp'],
    ['ico', 'image/x-icon'],
]);

function entryIcon(entry: Pick<Entry, 'type' | 'name'>): IconName {
    if (entry.type === 'directory') return 'folder';
    if (entry.type === 'symlink') return 'link';
    if (
        rasterMimeTypes.has(
            /\.([a-z0-9]+)$/i.exec(entry.name)?.[1].toLowerCase() ?? '',
        )
    )
        return 'image';
    if (/\.(json|md|html?|svg|[jt]sx?|css|xml)$/i.test(entry.name))
        return 'code';
    return 'file';
}

const DEFAULT_TREE_WIDTH = 270;
const MIN_TREE_WIDTH = 180;
const MIN_EDITOR_WIDTH = 360;

export function App() {
    const lifecycle = useSyncExternalStore(bridge.subscribe, bridge.snapshot);
    const available = lifecycle.enabled && lifecycle.connected;
    const [roots, setRoots] = useState<Root[]>([]);
    const [rootsLoading, setRootsLoading] = useState(true);
    const [navigation, setNavigation] = useState<FileNavigation>();
    useEffect(() => bridge.onNavigate(setNavigation), []);
    const [rootsError, setRootsError] = useState('');
    const [rootId, setRootId] = useState('');
    const [directory, setDirectory] = useState('');
    const [selected, setSelected] = useState<Entry>();
    const [statLoading, setStatLoading] = useState(false);
    const [tabs, setTabs] = useState<FileTab[]>([]);
    const tabsRef = useRef(tabs);
    tabsRef.current = tabs;
    const [activeTabId, setActiveTabId] = useState('');
    const pendingTabReveal = useRef<
        { rootId: string; path: string } | undefined
    >(undefined);
    const [previewToolbar, setPreviewToolbar] = useState<HTMLDivElement | null>(
        null,
    );
    const [mobileView, setMobileView] = useState<'files' | 'editor'>('files');
    // Keep the requested width when the host temporarily shrinks or hides the App.
    const [requestedTreeWidth, setRequestedTreeWidth] =
        useState(DEFAULT_TREE_WIDTH);
    const [workspaceWidth, setWorkspaceWidth] = useState(0);
    const splitView = workspaceWidth >= 900;
    const [resizing, setResizing] = useState(false);
    const workspace = useRef<HTMLDivElement>(null);
    const resizeGesture = useRef<{
        element: HTMLDivElement;
        pointerId: number;
        startX: number;
        startWidth: number;
    } | null>(null);
    const maxTreeWidth = Math.max(
        MIN_TREE_WIDTH,
        workspaceWidth ? workspaceWidth - MIN_EDITOR_WIDTH : DEFAULT_TREE_WIDTH,
    );
    const treeWidth = Math.min(
        maxTreeWidth,
        Math.max(MIN_TREE_WIDTH, requestedTreeWidth),
    );
    const finishResize = useCallback(() => {
        const gesture = resizeGesture.current;
        resizeGesture.current = null;
        if (gesture?.element.hasPointerCapture(gesture.pointerId))
            gesture.element.releasePointerCapture(gesture.pointerId);
        setResizing(false);
    }, []);

    useEffect(() => {
        const element = workspace.current;
        if (!element) return;
        const observer = new ResizeObserver(([entry]) => {
            const width = Math.floor(entry.contentRect.width);
            setWorkspaceWidth(width);
            if (width < 900) finishResize();
        });
        observer.observe(element);
        return () => {
            observer.disconnect();
            const gesture = resizeGesture.current;
            resizeGesture.current = null;
            if (gesture?.element.hasPointerCapture(gesture.pointerId))
                gesture.element.releasePointerCapture(gesture.pointerId);
        };
    }, [finishResize]);

    const [opening, setOpening] = useState(false);
    const openingPaths = useRef(new Set<string>());
    const savingTabs = useRef(new Set<string>());
    const loadingTabs = useRef(new Set<string>());
    const tabSequence = useRef(0);
    const views = useRef(new Map<string, EditorView>());
    const [attaching, setAttaching] = useState<{
        rootId: string;
        path: string;
        name: string;
    }>();
    const attachmentPending = useRef(false);
    const [contextMenu, setContextMenu] = useState<{
        rootId: string;
        target: MenuTarget;
        x: number;
        y: number;
        trigger: HTMLElement;
    }>();
    const [tabMenu, setTabMenu] = useState<{
        tabId: string;
        x: number;
        y: number;
        trigger: HTMLElement;
    }>();
    const [notice, setNotice] = useState<{
        kind: 'error' | 'success' | 'info';
        text: string;
    }>();
    const [creation, setCreationState] = useState<Creation>();
    const creationRef = useRef(creation);
    const setCreation = (next: Creation | undefined) => {
        creationRef.current = next;
        setCreationState(next);
    };
    const cancelCreation = (restoreFocus = false) => {
        const trigger = creationRef.current?.trigger;
        setCreation(undefined);
        if (restoreFocus) {
            const target = trigger?.isConnected
                ? trigger
                : document.querySelector<HTMLElement>('.directory-tree');
            target?.focus();
        }
    };
    const [dialog, setDialogState] = useState<Dialog>();
    const actionIntent = useRef(0);
    const actionContext = useRef({ rootId, directory, available, epoch: 0 });
    if (
        actionContext.current.rootId !== rootId ||
        actionContext.current.available !== available
    ) {
        actionContext.current.epoch++;
        actionIntent.current++;
    }
    Object.assign(actionContext.current, { rootId, directory, available });
    const dialogEpoch = useRef(0);
    const setDialog = (next: Dialog | undefined) => {
        actionIntent.current++;
        setStatLoading(false);
        dialogEpoch.current = actionContext.current.epoch;
        setDialogState(next);
    };
    const [dialogBusy, setDialogBusy] = useState(false);
    const [dialogError, setDialogError] = useState('');
    const [showTransfers, setShowTransfers] = useState(false);
    const [menu, setMenu] = useState<'editor' | 'upload' | null>(null);
    const uploadTarget = useRef<
        | {
              rootId: string;
              directory: string;
              epoch: number;
              folder: boolean;
          }
        | undefined
    >(undefined);
    const uploadInput = useRef<HTMLInputElement>(null);
    const dropPreparation = useRef<AbortController | undefined>(undefined);
    const [readingDrop, setReadingDrop] = useState(false);
    const hostDropLayout = useRef<
        | {
              layout: HostDropLayout;
              rootId: string;
              actionEpoch: number;
          }
        | undefined
    >(undefined);
    const hostDropHandler = useRef<(event: HostDropEvent) => void>(() => {});
    useEffect(
        () => bridge.onHostDrop((event) => hostDropHandler.current(event)),
        [],
    );
    const rootsRef = useRef(roots);
    rootsRef.current = roots;

    useEffect(() => {
        let previous = bridge.snapshot();
        const unsubscribe = bridge.subscribe(() => {
            const next = bridge.snapshot();
            if (
                next.connected !== previous.connected ||
                next.enabled !== previous.enabled ||
                next.visible !== previous.visible
            ) {
                dropPreparation.current?.abort();
            }
            previous = next;
        });
        const abort = () => dropPreparation.current?.abort();
        window.addEventListener('pagehide', abort);
        return () => {
            unsubscribe();
            window.removeEventListener('pagehide', abort);
            abort();
        };
    }, []);

    const root = roots.find((item) => item.rootId === rootId);
    const readOnly = !root || root.readOnly;
    useEffect(() => {
        return () => dropPreparation.current?.abort();
    }, [rootId, available, readOnly]);
    const activeTab = tabs.find((tab) => tab.id === activeTabId);
    const activeTabRef = useRef(activeTab);
    activeTabRef.current = activeTab;
    const [locateRequest, setLocateRequest] = useState<LocateRequest>();
    const startedLocate = useRef<typeof locateRequest>(undefined);
    const [locatedRow, setLocatedRow] = useState<{
        path: string;
        intent: number;
    }>();
    const canWrite = (targetRoot: string) =>
        available &&
        roots.some((item) => item.rootId === targetRoot && !item.readOnly);
    const dirty = tabs.some(isDirty);
    const mobilePane = tabs.length ? mobileView : 'files';
    const initialPage = useRef<InitialPage>(undefined);
    const tree = useDirectoryTree(rootId, available, initialPage);
    const treeRef = useRef(tree);
    treeRef.current = tree;
    useEffect(
        () =>
            bridge.onFileSaved((targetRoot, path) => {
                treeRef.current.refreshDirectory(targetRoot, path);
            }),
        [],
    );
    const refresh = (path: string) => {
        cancelCreation();
        actionIntent.current++;
        setStatLoading(false);
        setContextMenu(undefined);
        // A context-menu refresh can target a never-opened folder.
        if (tree.directories.has(path)) tree.refreshDirectory(rootId, path);
        else if (path) tree.expand(path);
    };
    const transfers = useTransfers(available, (targetRoot, path) => {
        tree.refreshDirectory(targetRoot, parentPath(path));
    });
    const activeTransfers = transfers.jobs.filter(transferActive).length;

    const rootsRequest = useRef(0);
    const loadRoots = useCallback(async () => {
        const request = ++rootsRequest.current;
        const valid = () =>
            request === rootsRequest.current && actionContext.current.available;
        setRootsLoading(true);
        setRootsError('');
        try {
            // A restored selection already loads its own page in the tree.
            const result = await bridge.request<{
                roots: Root[];
                initialPage?: InitialPage;
            }>(actionContext.current.rootId ? 'roots' : 'initialDirectory');
            if (!valid()) return;
            setRoots(result.roots);
            if (
                !result.roots.some(
                    (item) => item.rootId === actionContext.current.rootId,
                )
            ) {
                initialPage.current = result.initialPage;
                setRootId(result.roots[0]?.rootId ?? '');
                setDirectory('');
                setSelected(undefined);
            }
        } catch (error) {
            if (valid()) setRootsError(errorMessage(error));
        } finally {
            if (request === rootsRequest.current) setRootsLoading(false);
        }
    }, []);

    useEffect(() => {
        if (available) void loadRoots();
        else setRootsLoading(true);
        return () => {
            rootsRequest.current++;
            initialPage.current = undefined;
        };
    }, [available, loadRoots]);

    useEffect(() => {
        bridge.post({ type: 'app-state', dirty });
    }, [dirty, lifecycle.connected, lifecycle.enabled]);

    useEffect(() => {
        if (!dirty) return;
        const beforeUnload = (event: BeforeUnloadEvent) => {
            event.preventDefault();
            event.returnValue = '';
        };
        window.addEventListener('beforeunload', beforeUnload);
        return () => window.removeEventListener('beforeunload', beforeUnload);
    }, [dirty]);

    useEffect(() => {
        if (!notice || notice.kind === 'error') return;
        const timer = setTimeout(() => setNotice(undefined), 2500);
        return () => clearTimeout(timer);
    }, [notice]);

    useEffect(() => {
        setContextMenu(undefined);
        setTabMenu(undefined);
        setMenu(null);
        if (mobilePane === 'editor') cancelCreation();
        actionIntent.current++;
        setStatLoading(false);
    }, [rootId, available, mobilePane, lifecycle.visible]);

    useEffect(() => {
        cancelCreation();
    }, [rootId, available]);

    useEffect(() => {
        if (creation && !canWrite(creation.rootId)) cancelCreation();
    }, [roots]);

    // Visibility changes must not recreate editors or discard selection/undo history.
    useEffect(() => {
        if (mobilePane === 'editor') {
            views.current.get(activeTabId)?.requestMeasure();
        }
    }, [mobilePane, activeTabId]);

    useEffect(() => {
        document
            .getElementById(`${activeTabId}-label`)
            ?.parentElement?.scrollIntoView({
                block: 'nearest',
                inline: 'nearest',
            });
    }, [activeTabId]);

    const selectEntry = (entry: Entry) => {
        cancelCreation();
        actionIntent.current++;
        setStatLoading(false);
        setContextMenu(undefined);
        setSelected(entry);
        setDirectory(
            entry.type === 'directory' ? entry.path : parentPath(entry.path),
        );
    };

    // Navigation reveals a location; actions capture their own explicit target.
    const navigate = (path: string, nextRoot = rootId) => {
        cancelCreation();
        actionIntent.current++;
        setStatLoading(false);
        setContextMenu(undefined);
        setMobileView('files');
        pendingTabReveal.current = undefined;
        setRootId(nextRoot);
        setDirectory(path);
        setSelected(undefined);
        if (nextRoot === rootId) tree.reveal(path, true);
    };

    const revealTab = (tab: FileTab) => {
        cancelCreation();
        actionIntent.current++;
        setStatLoading(false);
        setContextMenu(undefined);
        setTabMenu(undefined);
        setActiveTabId(tab.id);
        setMobileView('editor');
        const parent = parentPath(tab.path);
        setDirectory(parent);
        if (tab.rootId !== rootId) {
            pendingTabReveal.current = {
                rootId: tab.rootId,
                path: tab.path,
            };
            setRootId(tab.rootId);
        } else tree.reveal(tab.path);
        setSelected({
            name: tab.name,
            path: tab.path,
            type: 'file',
            size: tab.size,
            mtime: '',
        });
    };

    // A tab explicitly activated across roots may reveal ancestors after the
    // new cache exists. A root-selector change itself loads only the root.
    useEffect(() => {
        const pending = pendingTabReveal.current;
        if (pending?.rootId === rootId) {
            tree.reveal(pending.path);
            pendingTabReveal.current = undefined;
        }
    }, [rootId]);

    const locateCurrentFile = () => {
        if (!splitView || !available || !activeTab) return;
        cancelCreation();
        actionIntent.current++;
        setStatLoading(false);
        setContextMenu(undefined);
        setTabMenu(undefined);
        setMenu(null);
        pendingTabReveal.current = undefined;
        setLocatedRow(undefined);
        setSelected(undefined);
        setDirectory(parentPath(activeTab.path));
        setRootId(activeTab.rootId);
        setLocateRequest({
            id: activeTab.id,
            rootId: activeTab.rootId,
            path: activeTab.path,
        });
    };

    useEffect(() => {
        const request = locateRequest;
        // Each click runs once, after its target root's cache exists. A later
        // scope/tab change cancels it; it must not restart on returning.
        if (!request || startedLocate.current === request) return;
        startedLocate.current = request;
        let cancelled = false;
        const intent = actionIntent.current;
        const valid = () =>
            !cancelled &&
            actionIntent.current === intent &&
            actionContext.current.available &&
            actionContext.current.rootId === request.rootId &&
            (request.signal
                ? !request.signal.aborted
                : splitView &&
                  activeTabRef.current?.id === request.id &&
                  activeTabRef.current.path === request.path);
        if (!valid()) return;
        void tree.locate(request.path, valid).then(
            (entry) => {
                if (!entry || !valid()) return;
                setSelected(entry);
                if (!request.signal) setDirectory(parentPath(entry.path));
                setLocatedRow({ path: entry.path, intent });
            },
            (error: unknown) => {
                if (valid())
                    setNotice({
                        kind: 'error',
                        text: `定位失败：${errorMessage(error)}`,
                    });
            },
        );
        return () => {
            cancelled = true;
        };
    }, [
        locateRequest,
        splitView,
        rootId,
        available,
        activeTab?.id,
        activeTab?.path,
        tree.locate,
    ]);

    const updateTab = useCallback((id: string, patch: Partial<FileTab>) => {
        setTabs((current) =>
            current.map((tab) => (tab.id === id ? { ...tab, ...patch } : tab)),
        );
    }, []);

    const onView = useCallback((id: string, view: EditorView | null) => {
        if (view) views.current.set(id, view);
        else views.current.delete(id);
    }, []);

    const copy = async (text: string) => {
        try {
            await bridge.request('copy', { text });
            setNotice({ kind: 'success', text: '已复制到剪贴板。' });
        } catch {
            setDialog({ kind: 'copy', text });
            setDialogError('');
        }
    };

    // An unconfirmed open can return metadata alone, never an oversized body.
    const readTextTab = async (
        tab: FileTab,
        confirmed: boolean,
    ): Promise<Partial<FileTab>> => {
        const replacingText = tab.kind === 'text';
        try {
            const result = await bridge.request<OpenTextResult>('openText', {
                rootId: tab.rootId,
                path: tab.path,
                confirmed,
            });
            const readOnly = result.readOnly || result.size > TEXT_LIMIT;
            if (result.text === undefined) {
                // Keep an existing document intact until its replacement is ready.
                if (replacingText)
                    throw new Error(
                        result.size > TEXT_PREVIEW_LIMIT
                            ? '文件达到 5 MiB，不支持在线文本预览，请下载查看。'
                            : '文件超过自动读取上限，请确认后重新读取。',
                    );
                return {
                    kind: 'pending',
                    size: result.size,
                    readOnly,
                    preview: false,
                    conflict: false,
                };
            }
            return {
                kind: 'text',
                text: result.text,
                savedText: result.text,
                version: result.version,
                encoding: result.encoding,
                size: result.size,
                readOnly,
                conflict: false,
                preview: replacingText
                    ? tab.preview
                    : isMarkdown(tab.name) && result.size <= TEXT_LIMIT,
                revision: tab.revision + 1,
            };
        } catch (error) {
            if (replacingText) {
                return {
                    error: `重新读取失败，草稿已保留。${errorMessage(error)}`,
                };
            } else if (
                error instanceof BridgeError &&
                error.code === 'BINARY_FILE'
            ) {
                return {
                    kind: 'binary',
                    error: undefined,
                    preview: false,
                    conflict: false,
                };
            } else if (
                error instanceof BridgeError &&
                error.code === 'TOO_LARGE'
            ) {
                // Even a confirmed preview can exceed the escaped wire budget.
                return {
                    kind: 'binary',
                    error: errorMessage(error),
                };
            } else {
                return { error: errorMessage(error) };
            }
        }
    };

    const loadText = async (tab: FileTab, confirmed = false) => {
        if (!available || loadingTabs.current.has(tab.id)) return;
        const epoch = actionContext.current.epoch;
        const isCurrent = () =>
            epoch === actionContext.current.epoch &&
            actionContext.current.available &&
            tabsRef.current.some(
                (item) =>
                    item.id === tab.id &&
                    item.path === tab.path &&
                    item.rootId === tab.rootId,
            );
        loadingTabs.current.add(tab.id);
        updateTab(tab.id, { busy: true, error: undefined });
        try {
            const patch = await readTextTab(tab, confirmed);
            if (isCurrent()) updateTab(tab.id, patch);
        } finally {
            loadingTabs.current.delete(tab.id);
            updateTab(tab.id, { busy: false });
        }
    };

    const openPath = async (
        targetRoot: string,
        path: string,
        entry?: Entry,
        signal?: AbortSignal,
    ) => {
        const existing = tabsRef.current.find(
            (tab) => tab.rootId === targetRoot && tab.path === path,
        );
        if (existing) {
            revealTab(existing);
            return;
        }
        const key = `${targetRoot}\0${path}`;
        if (openingPaths.current.has(key)) return;
        const epoch = actionContext.current.epoch;
        const intent = actionIntent.current;
        const current = () =>
            epoch === actionContext.current.epoch &&
            actionContext.current.available &&
            (!signal || (!signal.aborted && actionIntent.current === intent));
        // Release immediately on supersession, including a second click on
        // the same path. The old response must not release the new open.
        const release = () => {
            openingPaths.current.delete(key);
            setOpening(openingPaths.current.size > 0);
        };
        openingPaths.current.add(key);
        signal?.addEventListener('abort', release, { once: true });
        setOpening(true);
        try {
            if (!entry) {
                const stat = await bridge.request<FileStat>('stat', {
                    rootId: targetRoot,
                    path,
                });
                if (!current()) return;
                entry = { ...stat, path, name: fileName(path) };
            }
            if (entry.type === 'directory') {
                navigate(path, targetRoot);
                if (signal)
                    setLocateRequest({ rootId: targetRoot, path, signal });
                return;
            }
            if (entry.type === 'symlink') {
                throw new Error('符号链接仅供识别；不允许跟随链接。');
            }
            const imageMimeType = rasterMimeTypes.get(
                /\.([a-z0-9]+)$/i.exec(path)?.[1].toLowerCase() ?? '',
            );
            const tab: FileTab = {
                id: `tab-${++tabSequence.current}`,
                rootId: targetRoot,
                path,
                name: fileName(path),
                kind: imageMimeType ? 'image' : 'pending',
                text: '',
                savedText: '',
                version: '',
                encoding: '',
                size: entry.size,
                readOnly: !!roots.find((item) => item.rootId === targetRoot)
                    ?.readOnly,
                revision: 0,
            };
            if (imageMimeType) {
                try {
                    const result = await bridge.request<{ data: string }>(
                        'readBytes',
                        {
                            rootId: targetRoot,
                            path,
                            maxBytes: 2 * 1024 * 1024,
                        },
                    );
                    tab.image = `data:${imageMimeType};base64,${result.data}`;
                } catch (error) {
                    tab.error = errorMessage(error);
                }
            } else if (signal) {
                // A host open is provisional through the last async read. Do
                // not leave a pending tab behind on reset or a newer route.
                Object.assign(tab, await readTextTab(tab, false));
            }
            if (!current()) return;
            setTabs((current) => [...current, tab]);
            if (signal) revealTab(tab);
            else {
                setActiveTabId(tab.id);
                setMobileView('editor');
                if (!imageMimeType) await loadText(tab);
            }
        } catch (error) {
            if (current())
                setNotice({ kind: 'error', text: errorMessage(error) });
        } finally {
            signal?.removeEventListener('abort', release);
            if (!signal?.aborted) release();
        }
    };

    useEffect(() => {
        // Wait for initialDirectory (or a fresh roots response) and then the
        // main tree's own render. Neither startup nor a root change may undo
        // the selection or invalidate the read's captured epoch.
        if (!navigation || !available || rootsLoading || rootsError) return;
        const { path, signal } = navigation;
        if (signal.aborted) return;
        if (!roots.some((item) => item.rootId === 'main')) {
            setNavigation(undefined);
            setNotice({ kind: 'error', text: '工作区根目录不可用。' });
            return;
        }
        if (rootId !== 'main') {
            navigate('', 'main');
            return;
        }
        setNavigation(undefined);
        actionIntent.current++;
        setStatLoading(false);
        if (path) void openPath('main', path, undefined, signal);
        else navigate('');
    }, [navigation, available, rootsLoading, rootsError, roots, rootId]);

    const openEntry = (entry: Entry) => {
        actionIntent.current++;
        setStatLoading(false);
        setContextMenu(undefined);
        if (entry.type === 'directory') {
            selectEntry(entry);
            tree.expand(entry.path);
        } else void openPath(rootId, entry.path, entry);
    };

    const saveTab = async (id: string) => {
        const tab = tabsRef.current.find((item) => item.id === id);
        if (
            !tab ||
            tab.kind !== 'text' ||
            tab.busy ||
            savingTabs.current.has(id) ||
            tab.readOnly ||
            tab.size > TEXT_LIMIT ||
            !canWrite(tab.rootId) ||
            !isDirty(tab)
        )
            return;
        if (
            movingTab(tab) ||
            (dialogBusy &&
                dialog &&
                'target' in dialog &&
                affected(tab, dialog.rootId, dialog.target.path))
        ) {
            setNotice({
                kind: 'info',
                text: '此项目或父目录正在变更，请等待操作完成后再保存。',
            });
            return;
        }
        if (tab.conflict) {
            setNotice({
                kind: 'error',
                text: '文件存在版本冲突，请先复制草稿或重新读取。不会强制覆盖服务器文件。',
            });
            return;
        }
        const { text, name, path } = tab;
        if (new TextEncoder().encode(text).byteLength > TEXT_LIMIT) {
            updateTab(id, { error: '文本编辑上限为 2 MiB，正文已保留。' });
            return;
        }
        savingTabs.current.add(id);
        updateTab(id, { busy: true, error: undefined });
        try {
            const result = await bridge.request<{
                version: string;
                size?: number;
            }>('saveText', {
                rootId: tab.rootId,
                path,
                text,
                expectedVersion: tab.version,
            });
            // Keep the stable editor identity and current text/undo. The server
            // saved this request's snapshot, not edits made while it was in flight.
            setTabs((current) =>
                current.map((item): FileTab => {
                    if (item.id !== id) return item;
                    return {
                        ...item,
                        savedText: text,
                        version: result.version,
                        size:
                            result.size ??
                            new TextEncoder().encode(text).byteLength,
                        conflict: false,
                        error: undefined,
                    };
                }),
            );
            setNotice({ kind: 'success', text: `已保存 ${name}` });
            treeRef.current.refreshDirectory(tab.rootId, parentPath(path));
        } catch (error) {
            updateTab(id, {
                error: errorMessage(error),
                conflict:
                    error instanceof BridgeError &&
                    error.code === 'VERSION_CONFLICT',
            });
        } finally {
            savingTabs.current.delete(id);
            updateTab(id, { busy: false });
        }
    };

    // Also consume the shortcut outside CodeMirror so the browser never opens
    // its "save web page" dialog inside this isolated application.
    const saveRef = useRef<() => void>(() => {});
    saveRef.current = () => {
        if (activeTabId) void saveTab(activeTabId);
    };
    useEffect(() => {
        const keydown = (event: KeyboardEvent) => {
            if (event.isComposing || event.keyCode === 229) return;
            if (
                (event.ctrlKey || event.metaKey) &&
                event.key.toLowerCase() === 's'
            ) {
                event.preventDefault();
                event.stopPropagation();
                if (!document.querySelector('[role="dialog"]'))
                    saveRef.current();
            }
        };
        window.addEventListener('keydown', keydown, true);
        return () => window.removeEventListener('keydown', keydown, true);
    }, []);

    const removeTabs = (ids: string[]) => {
        const closing = new Set(ids);
        const current = tabsRef.current;
        const remaining = current.filter((tab) => !closing.has(tab.id));
        setTabs(remaining);
        setActiveTabId((active) => {
            if (!closing.has(active)) return active;
            const index = current.findIndex((tab) => tab.id === active);
            return remaining[Math.min(index, remaining.length - 1)]?.id ?? '';
        });
    };

    const tabBusy = (tab: FileTab) =>
        (tab.busy && tab.kind !== 'pending') || savingTabs.current.has(tab.id);

    const closeTabs = (targets: FileTab[]) => {
        setTabMenu(undefined);
        if (!targets.length || targets.some(tabBusy)) return;
        const tabIds = targets.map((tab) => tab.id);
        if (targets.some(isDirty)) {
            // Capture the requested set; cancellation closes none of its files.
            setDialog({ kind: 'close', tabIds });
            setDialogError('');
        } else removeTabs(tabIds);
    };

    const showTabMenu = (
        tabId: string,
        trigger: HTMLElement,
        x: number,
        y: number,
    ) => {
        setContextMenu(undefined);
        setMenu(null);
        setTabMenu({ tabId, trigger, x, y });
    };

    const moveEntry = async (
        targetRoot: string,
        from: string,
        version: string,
        to: string,
    ) => {
        const parent = parentPath(from);
        if (to === from) throw new Error('目标与当前路径相同。');
        if (withinPath(to, from))
            throw new Error('不能将文件夹移入自身或其子目录。');
        if (
            tabsRef.current.some(
                (tab) =>
                    tab.rootId === targetRoot &&
                    withinPath(tab.path, to) &&
                    !affected(tab, targetRoot, from),
            )
        ) {
            throw new Error(
                '目标路径有已打开的标签。请先关闭目标标签，避免混淆编辑缓冲区。',
            );
        }
        const result = await bridge.request<{ version?: string }>('move', {
            rootId: targetRoot,
            from,
            to,
            expectedVersion: version,
        });
        setTabs((current) =>
            current.map((tab) => {
                if (!affected(tab, targetRoot, from)) return tab;
                const path = `${to}${tab.path.slice(from.length)}`;
                return {
                    ...tab,
                    path,
                    name: fileName(path),
                    version:
                        tab.path === from && tab.version === version
                            ? (result.version ?? tab.version)
                            : tab.version,
                };
            }),
        );
        clipboard.forgetCut(targetRoot, from);
        treeRef.current.removeSubtree(targetRoot, from);
        treeRef.current.removeSubtree(targetRoot, to);
        treeRef.current.refreshDirectory(targetRoot, parent);
        if (parentPath(to) !== parent)
            treeRef.current.refreshDirectory(targetRoot, parentPath(to));
        if (actionContext.current.rootId === targetRoot) {
            const currentDirectory = actionContext.current.directory;
            if (withinPath(currentDirectory, from)) {
                const next = `${to}${currentDirectory.slice(from.length)}`;
                setDirectory(next);
                treeRef.current.reveal(next, true);
            }
            setSelected(undefined);
        }
    };

    const [movingSource, setMovingSource] = useState<{
        rootId: string;
        path: string;
    }>();
    const movingTab = (tab: FileTab) =>
        !!movingSource && affected(tab, movingSource.rootId, movingSource.path);
    const clipboard = useFileClipboard({
        rootId,
        available,
        writable: canWrite(rootId),
        notify: setNotice,
        copyText: copy,
        assertSaved: (path) => {
            for (const tab of tabsRef.current) {
                if (!affected(tab, rootId, path)) continue;
                if (isDirty(tab))
                    throw new Error(
                        `${tab.name} 有未保存的编辑，请先保存后再操作。`,
                    );
                if (tab.busy || savingTabs.current.has(tab.id))
                    throw new Error('文件正在读写，请稍后再试。');
            }
        },
        move: async (source, destination) => {
            if (openingPaths.current.size)
                throw new Error('文件正在打开，请稍后再移动。');
            const to = joinPath(destination, fileName(source.path));
            if (
                tree.directories
                    .get(destination)
                    ?.entries.some((entry) => entry.path === to)
            )
                throw new Error('目标已存在，不能覆盖。');
            setMovingSource(source);
            try {
                await moveEntry(source.rootId, source.path, source.version, to);
                setNotice({ kind: 'success', text: `已移动到 ${to}` });
            } finally {
                setMovingSource(undefined);
            }
        },
    });

    const beginAction = async (
        kind: 'rename' | 'move' | 'delete',
        targetRoot: string,
        target: Entry,
    ) => {
        if (
            !available ||
            target.type === 'symlink' ||
            !roots.some((item) => item.rootId === targetRoot && !item.readOnly)
        )
            return;
        if (
            tabsRef.current.some(
                (tab) =>
                    (tab.busy || savingTabs.current.has(tab.id)) &&
                    affected(tab, targetRoot, target.path),
            )
        ) {
            setNotice({
                kind: 'error',
                text: '此项目或目录中的文件正在保存，请等待完成后再移动、重命名或删除。',
            });
            return;
        }
        // The target is explicit: selecting a row is not an action dependency.
        const context = { ...actionContext.current };
        const intent = ++actionIntent.current;
        const currentIntent = () =>
            actionIntent.current === intent &&
            actionContext.current.rootId === targetRoot &&
            actionContext.current.directory === context.directory &&
            actionContext.current.epoch === context.epoch &&
            actionContext.current.available;
        setStatLoading(true);
        try {
            const current = await bridge.request<
                FileStat & { version: string }
            >('stat', {
                rootId: targetRoot,
                path: target.path,
                includeVersion: true,
            });
            if (!currentIntent()) return;
            if (current.readOnly || current.type === 'symlink') {
                throw new Error('此项目为只读或符号链接，不能执行此操作。');
            }
            setDialog({
                kind,
                rootId: targetRoot,
                target: { ...current, path: target.path, name: target.name },
            });
            setDialogError('');
        } catch (error) {
            if (currentIntent())
                setNotice({ kind: 'error', text: errorMessage(error) });
        } finally {
            if (currentIntent()) setStatLoading(false);
        }
    };

    const showContextMenu = (
        target: MenuTarget,
        trigger: HTMLElement,
        x: number,
        y: number,
    ) => {
        if (!available || movingSource) return;
        cancelCreation();
        actionIntent.current++;
        setStatLoading(false);
        setMenu(null);
        setTabMenu(undefined);
        if (target.kind === 'entry') selectEntry(target.entry);
        setContextMenu({ rootId, target, trigger, x, y });
    };

    const referenceFile = async (
        targetRoot: string,
        path: string,
        name: string,
    ) => {
        if (!available || attachmentPending.current) return;
        if (
            tabsRef.current.some(
                (tab) =>
                    tab.rootId === targetRoot &&
                    tab.path === path &&
                    isDirty(tab),
            )
        ) {
            setNotice({
                kind: 'error',
                text: `${name} 有未保存的编辑，请先保存后再引用文件。不会自动保存或使用旧的磁盘内容。`,
            });
            return;
        }
        attachmentPending.current = true;
        setAttaching({ rootId: targetRoot, path, name });
        setNotice(undefined);
        try {
            const result = await bridge.request<{
                attached: true;
                name: string;
            }>('attachResource', {
                uri: `staff-file://${targetRoot}/${path.split('/').map(encodeURIComponent).join('/')}`,
                title: name,
                mode: 'reference',
            });
            if (result.attached !== true)
                throw new Error('宿主未确认添加文件。');
            setNotice({
                kind: 'success',
                text: '已引用文件；只引用，未附加正文，不会自动发送。',
            });
        } catch (error) {
            setNotice({
                kind: 'error',
                text: `${name}：${errorMessage(error)}`,
            });
        } finally {
            attachmentPending.current = false;
            setAttaching(undefined);
        }
    };

    const beginCreate = (
        kind: 'create' | 'mkdir',
        targetRoot: string,
        parent: string,
        trigger?: HTMLElement,
    ) => {
        if (!canWrite(targetRoot)) return;
        cancelCreation();
        actionIntent.current++;
        setStatLoading(false);
        setContextMenu(undefined);
        setMenu(null);
        setMobileView('files');
        tree.reveal(parent, true);
        setCreation({
            kind,
            rootId: targetRoot,
            directory: parent,
            name: '',
            busy: false,
            trigger,
            epoch: actionContext.current.epoch,
        });
    };

    const submitCreation = async () => {
        const creation = creationRef.current;
        if (
            !creation ||
            creation.busy ||
            !canWrite(creation.rootId) ||
            creation.epoch !== actionContext.current.epoch
        )
            return;
        const name = creation.name;
        if (
            !name.trim() ||
            /[\/\\]/.test(name) ||
            name === '.' ||
            name === '..'
        ) {
            setCreation({
                ...creation,
                error: `请输入${creation.kind === 'create' ? '文件名' : '文件夹名'}，不含目录分隔符。`,
            });
            return;
        }
        // Update the ref synchronously so Enter and clicks cannot submit twice.
        const pending = { ...creation, busy: true, error: undefined };
        setCreation(pending);
        try {
            await bridge.request(
                creation.kind === 'create' ? 'createFile' : 'mkdir',
                {
                    rootId: creation.rootId,
                    path: joinPath(creation.directory, name),
                    ...(creation.kind === 'create' ? { text: '' } : {}),
                },
            );
            if (creation.epoch !== actionContext.current.epoch) return;
            treeRef.current.refreshDirectory(
                creation.rootId,
                creation.directory,
            );
            if (creationRef.current !== pending) return;
            cancelCreation(true);
        } catch (error) {
            if (
                creationRef.current === pending &&
                creation.epoch === actionContext.current.epoch
            )
                setCreation({ ...creation, error: errorMessage(error) });
        }
    };

    const beginReread = (tab: FileTab) => {
        if (
            !available ||
            tab.kind !== 'text' ||
            tab.busy ||
            loadingTabs.current.has(tab.id)
        )
            return;
        setDialog({ kind: 'reread', tabId: tab.id });
        setDialogError('');
    };

    const submitDialog = async (form: HTMLFormElement) => {
        if (!dialog || dialogBusy || dialog.kind === 'copy') return;
        const fields = new FormData(form);
        setDialogError('');
        if (dialog.kind === 'close') {
            const closing = tabsRef.current.filter((tab) =>
                dialog.tabIds.includes(tab.id),
            );
            if (closing.some(tabBusy)) {
                setDialogError('文件正在读写，请等待完成后再关闭。');
                return;
            }
            removeTabs(dialog.tabIds);
            setDialog(undefined);
            return;
        }
        if (!available || dialogEpoch.current !== actionContext.current.epoch) {
            setDialogError(
                '连接或根目录已变化，未执行操作。草稿保留，请关闭后重新发起。',
            );
            return;
        }
        setDialogBusy(true);
        try {
            if (
                dialog.kind === 'rename' ||
                dialog.kind === 'move' ||
                dialog.kind === 'delete'
            ) {
                if (!canWrite(dialog.rootId))
                    throw new Error('此根目录不可写，未执行操作。');
                if (
                    tabsRef.current.some(
                        (tab) =>
                            (tab.busy || savingTabs.current.has(tab.id)) &&
                            affected(tab, dialog.rootId, dialog.target.path),
                    )
                )
                    throw new Error(
                        '此项目或目录中的文件正在保存，请等待完成后再移动、重命名或删除。',
                    );
            }
            if (dialog.kind === 'rename' || dialog.kind === 'move') {
                const value = String(fields.get('name') ?? '');
                if (!value.trim()) throw new Error('请输入目标名称或路径。');
                if (dialog.kind === 'rename' && /[\/\\]/.test(value))
                    throw new Error(
                        '重命名只填写名称。需要更换目录时请使用“移动”。',
                    );
                const parent = parentPath(dialog.target.path);
                const to =
                    dialog.kind === 'rename' ? joinPath(parent, value) : value;
                await moveEntry(
                    dialog.rootId,
                    dialog.target.path,
                    dialog.target.version,
                    to,
                );
                setDialog(undefined);
                setNotice({
                    kind: 'success',
                    text: `已${dialog.kind === 'rename' ? '重命名' : '移动'}到 ${to}`,
                });
            } else if (dialog.kind === 'delete') {
                const dirtyAffected = tabsRef.current.filter(
                    (tab) =>
                        affected(tab, dialog.rootId, dialog.target.path) &&
                        isDirty(tab),
                );
                if (dirtyAffected.length && !fields.has('discard'))
                    throw new Error('请先确认丢弃受影响的未保存草稿。');
                await bridge.request('delete', {
                    rootId: dialog.rootId,
                    path: dialog.target.path,
                    recursive: fields.has('recursive'),
                    expectedVersion: dialog.target.version,
                });
                clipboard.forgetCut(dialog.rootId, dialog.target.path);
                const remaining = tabsRef.current.filter(
                    (tab) => !affected(tab, dialog.rootId, dialog.target.path),
                );
                setTabs(remaining);
                if (!remaining.some((tab) => tab.id === activeTabId))
                    setActiveTabId(remaining[0]?.id ?? '');
                const parent = parentPath(dialog.target.path);
                treeRef.current.removeSubtree(
                    dialog.rootId,
                    dialog.target.path,
                );
                treeRef.current.refreshDirectory(dialog.rootId, parent);
                if (actionContext.current.rootId === dialog.rootId) {
                    if (
                        withinPath(
                            actionContext.current.directory,
                            dialog.target.path,
                        )
                    ) {
                        setDirectory(parent);
                        treeRef.current.reveal(parent, true);
                    }
                    setSelected(undefined);
                }
                setDialog(undefined);
                setNotice({
                    kind: 'success',
                    text: `已删除 ${dialog.target.name}`,
                });
            } else if (dialog.kind === 'reread') {
                const tab = tabsRef.current.find(
                    (item) => item.id === dialog.tabId,
                );
                if (!tab) throw new Error('文件标签已关闭。');
                await loadText(tab, true);
                if (dialogEpoch.current === actionContext.current.epoch)
                    setDialog(undefined);
            }
        } catch (error) {
            setDialogError(errorMessage(error));
        } finally {
            setDialogBusy(false);
        }
    };

    const chooseFiles = (
        files: File[],
        targetRoot: string,
        targetDirectory: string,
        folder = false,
    ) => {
        if (!files.length) return;
        if (!canWrite(targetRoot)) {
            setNotice({
                kind: 'error',
                text: available
                    ? '此根目录只读或不可用，不能上传。'
                    : '连接不可用，不能上传。',
            });
            return;
        }
        setShowTransfers(true);
        transfers.upload(
            files.map((file) => ({
                file,
                relativePath: folder
                    ? file.webkitRelativePath
                    : file.name.includes('/')
                      ? ''
                      : file.name,
            })),
            targetRoot,
            targetDirectory,
        );
    };

    const prepareDrop = async (
        source: DataTransfer | { batchId: string },
        targetDirectory: string,
        targetRoot = rootId,
    ) => {
        const cancelHost = () => {
            if ('batchId' in source)
                void bridge.request('fileDropCancel', source).catch(() => {});
        };
        if (dropPreparation.current) {
            cancelHost();
            setNotice({
                kind: 'info',
                text: '仍在读取上一批文件夹，请等待或先取消，再拖入新的一批。',
            });
            return;
        }
        if (!canWrite(targetRoot) || !bridge.snapshot().visible) {
            cancelHost();
            setNotice({
                kind: 'error',
                text: '此目标当前不可写，请重新拖入。',
            });
            return;
        }
        const epoch = actionContext.current.epoch;
        const controller = new AbortController();
        const check = () => {
            controller.signal.throwIfAborted();
            const current = actionContext.current;
            const state = bridge.snapshot();
            if (
                current.epoch !== epoch ||
                current.rootId !== targetRoot ||
                !current.available ||
                !state.enabled ||
                !state.connected ||
                !state.visible ||
                !rootsRef.current.some(
                    (item) => item.rootId === targetRoot && !item.readOnly,
                )
            )
                throw new Error('连接、根目录或写入权限已变化，请重新拖入。');
        };
        dropPreparation.current = controller;
        setReadingDrop(true);
        try {
            check();
            // Destination/root/action epoch were frozen before the first await.
            // Same-root selection and geometry changes never redirect this batch.
            const entries =
                'batchId' in source
                    ? validateHostDropEntries(
                          await bridge.readHostDrop(
                              source.batchId,
                              controller.signal,
                          ),
                      )
                    : await collectDroppedEntries(
                          source,
                          controller.signal,
                          check,
                      );
            check();
            if (!entries.length) {
                setNotice({
                    kind: 'info',
                    text: '未读取到可上传的文件或文件夹。',
                });
                return;
            }
            setShowTransfers(true);
            transfers.upload(entries, targetRoot, targetDirectory);
        } catch (error) {
            cancelHost();
            setNotice({
                kind: controller.signal.aborted ? 'info' : 'error',
                text: controller.signal.aborted
                    ? '已停止读取文件夹，此批次未开始上传；已有传输不受影响。'
                    : errorMessage(error),
            });
        } finally {
            if (dropPreparation.current === controller) {
                dropPreparation.current = undefined;
                setReadingDrop(false);
            }
        }
    };

    hostDropHandler.current = (event) => {
        if (event.type === 'file-drop-error') {
            setNotice({ kind: 'error', text: event.message });
            return;
        }
        if (event.type !== 'file-drop-start') return;
        // Flush pending scroll/render geometry, never guess an old revision's row.
        hostDropLayout.current?.layout.refresh();
        const current = hostDropLayout.current;
        const target = current?.layout.destinations.get(event.token);
        const state = bridge.snapshot();
        if (
            !current ||
            !target ||
            !current.layout.surface ||
            current.layout.epoch !== event.epoch ||
            current.layout.revision !== event.revision ||
            current.rootId !== actionContext.current.rootId ||
            current.actionEpoch !== actionContext.current.epoch ||
            !actionContext.current.available ||
            !state.visible ||
            !state.enabled ||
            !state.connected ||
            !canWrite(current.rootId)
        ) {
            void bridge
                .request('fileDropCancel', { batchId: event.batchId })
                .catch(() => {});
            setNotice({
                kind: 'error',
                text: '拖放目标或布局已变化，此批次未开始上传，请重新拖入。',
            });
            return;
        }
        // prepareDrop sets the preparation lock synchronously, before reading.
        void prepareDrop(
            { batchId: event.batchId },
            target.directory,
            current.rootId,
        );
    };

    const beginUpload = (
        targetRoot: string,
        targetDirectory: string,
        folder = false,
    ) => {
        if (!canWrite(targetRoot) || !uploadInput.current) return;
        // Selection/directory changes do not invalidate this captured target.
        // Root/connection lifetime changes do: never reuse an old authorization.
        uploadTarget.current = {
            rootId: targetRoot,
            directory: targetDirectory,
            epoch: actionContext.current.epoch,
            folder,
        };
        setMenu(null);
        uploadInput.current.webkitdirectory = folder;
        uploadInput.current.value = '';
        uploadInput.current.click();
    };

    const download = (
        targetRoot: string,
        path: string,
        size: number,
        archive?: 'zip',
    ) => {
        setShowTransfers(true);
        transfers.download(targetRoot, path, size, archive);
    };

    const editorCommand = (command: 'undo' | 'redo' | 'search') => {
        const view = views.current.get(activeTabId);
        if (
            !view ||
            !activeTab ||
            (command !== 'search' &&
                (activeTab.readOnly || !canWrite(activeTab.rootId)))
        )
            return;
        if (command === 'search') openSearchPanel(view);
        else if (command === 'undo') undo(view);
        else redo(view);
        view.focus();
    };

    const dialogTab =
        dialog && 'tabId' in dialog
            ? tabs.find((tab) => tab.id === dialog.tabId)
            : undefined;
    const closingDrafts =
        dialog?.kind === 'close'
            ? tabs.filter(
                  (tab) => dialog.tabIds.includes(tab.id) && isDirty(tab),
              )
            : [];
    const contextTabIndex = tabMenu
        ? tabs.findIndex((tab) => tab.id === tabMenu.tabId)
        : -1;
    const contextTab = tabs[contextTabIndex];
    const tabCloseActions = contextTab
        ? [
              { label: '关闭当前文件', targets: [contextTab] },
              {
                  label: '关闭其他文件',
                  targets: tabs.filter((tab) => tab.id !== contextTab.id),
              },
              {
                  label: '关闭右侧文件',
                  targets: tabs.slice(contextTabIndex + 1),
              },
              { label: '关闭全部文件', targets: tabs },
          ]
        : [];
    const deleteDrafts =
        dialog?.kind === 'delete'
            ? tabs.filter(
                  (tab) =>
                      affected(tab, dialog.rootId, dialog.target.path) &&
                      isDirty(tab),
              )
            : [];

    const transferErrors = transfers.jobs.some((job) =>
        ['error', 'confirm', 'ready', 'unknown', 'verifying'].includes(
            job.status,
        ),
    );
    const breadcrumbs = useRef<HTMLElement>(null);
    useEffect(() => {
        const bar = breadcrumbs.current;
        if (bar) bar.scrollLeft = bar.scrollWidth;
    }, [directory, mobilePane, treeWidth, workspaceWidth]);

    const parentDirectory = directory.split('/').slice(0, -1).join('/');

    const uploadPath = `${root?.name ?? rootId}:/${directory}`;
    const contextEntry =
        contextMenu?.target.kind === 'entry'
            ? contextMenu.target.entry
            : undefined;
    const contextDirectory =
        contextMenu?.target.kind === 'blank'
            ? ''
            : contextEntry?.type === 'directory'
              ? contextEntry.path
              : undefined;

    const writableEntry =
        contextEntry && contextEntry.type !== 'symlink' && canWrite(rootId);

    const fileMenuAction = (action: () => void) => {
        setMenu(null);
        action();
    };

    return (
        <div
            className="file-app"
            data-mobile-view={mobilePane}
            data-has-tabs={tabs.length > 0}
            onDragOverCapture={(event) => {
                if (
                    !hasFilePayload(event.dataTransfer) ||
                    (event.target as Element).closest('.directory-tree')
                )
                    return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'none';
            }}
            onDropCapture={(event) => {
                // Block external-file browser navigation outside the tree, but
                // leave CodeMirror's ordinary text dragging untouched.
                if (
                    hasFilePayload(event.dataTransfer) &&
                    !(event.target as Element).closest('.directory-tree')
                )
                    event.preventDefault();
            }}
        >
            {!available && (
                <div className="connection-notice" role="status">
                    <Icon name="warning" size={14} />
                    <span>
                        {lifecycle.message ||
                            (lifecycle.connected
                                ? '连接已暂停，草稿保留'
                                : '等待连接…')}
                    </span>
                </div>
            )}
            {notice && (
                <div
                    className={`notice ${notice.kind}`}
                    role={notice.kind === 'error' ? 'alert' : 'status'}
                >
                    <span>{notice.text}</span>
                    <IconButton
                        name="close"
                        title="关闭提示"
                        onClick={() => setNotice(undefined)}
                    />
                </div>
            )}

            {tabMenu && contextTab && (
                <FileContextMenu
                    label={`${contextTab.name} 的标签操作`}
                    x={tabMenu.x}
                    y={tabMenu.y}
                    trigger={tabMenu.trigger}
                    onClose={() => setTabMenu(undefined)}
                >
                    {tabCloseActions.map(({ label, targets }) => (
                        <button
                            key={label}
                            type="button"
                            role="menuitem"
                            disabled={!targets.length || targets.some(tabBusy)}
                            onClick={() => closeTabs(targets)}
                        >
                            {label}
                        </button>
                    ))}
                </FileContextMenu>
            )}
            {contextMenu && contextMenu.rootId === rootId && available && (
                <FileContextMenu
                    label={
                        contextEntry
                            ? `${contextEntry.name} 的操作`
                            : '文件列表操作'
                    }
                    x={contextMenu.x}
                    y={contextMenu.y}
                    trigger={contextMenu.trigger}
                    onClose={() => setContextMenu(undefined)}
                >
                    {contextDirectory !== undefined && (
                        <>
                            <button
                                role="menuitem"
                                onClick={() => refresh(contextDirectory)}
                            >
                                <Icon name="refresh" />
                                刷新
                            </button>
                            {!contextEntry && canWrite(rootId) && (
                                <div className="menu-target">
                                    目标：根目录 /
                                </div>
                            )}
                            {canWrite(rootId) &&
                                (['create', 'mkdir'] as const).map((kind) => (
                                    <button
                                        key={kind}
                                        role="menuitem"
                                        onClick={() =>
                                            beginCreate(
                                                kind,
                                                rootId,
                                                contextDirectory,
                                                contextMenu.trigger,
                                            )
                                        }
                                    >
                                        <Icon
                                            name={
                                                kind === 'create'
                                                    ? 'file'
                                                    : 'folder'
                                            }
                                        />
                                        {kind === 'create'
                                            ? '新建文件'
                                            : '新建文件夹'}
                                    </button>
                                ))}
                            {clipboard.canPaste && (
                                <button
                                    role="menuitem"
                                    aria-keyshortcuts="Control+V Meta+V"
                                    title={`粘贴到 ${root?.name ?? rootId}:/${contextDirectory}（Ctrl/Cmd+V）`}
                                    onClick={() => {
                                        setContextMenu(undefined);
                                        void clipboard.paste(contextDirectory);
                                    }}
                                >
                                    <Icon name="paste" />
                                    粘贴
                                </button>
                            )}
                            {contextEntry && <div role="separator" />}
                        </>
                    )}
                    {contextEntry && (
                        <>
                            {contextEntry.type === 'file' && (
                                <button
                                    role="menuitem"
                                    disabled={!available || !!attaching}
                                    title="只引用文件，未附加正文；有未保存编辑时请先保存"
                                    onClick={() => {
                                        setContextMenu(undefined);
                                        void referenceFile(
                                            contextMenu.rootId,
                                            contextEntry.path,
                                            contextEntry.name,
                                        );
                                    }}
                                >
                                    <Icon name="attach" />
                                    引用文件
                                </button>
                            )}
                            {contextEntry.type !== 'symlink' && (
                                <button
                                    role="menuitem"
                                    disabled={!available}
                                    onClick={() => {
                                        const target = contextMenu;
                                        setContextMenu(undefined);
                                        download(
                                            target.rootId,
                                            contextEntry.path,
                                            contextEntry.size,
                                            contextEntry.type === 'directory'
                                                ? 'zip'
                                                : undefined,
                                        );
                                    }}
                                >
                                    <Icon name="download" />
                                    {contextEntry.type === 'directory'
                                        ? '下载文件夹（ZIP）'
                                        : '下载'}
                                </button>
                            )}
                            {contextEntry.type !== 'symlink' && (
                                <div role="separator" />
                            )}
                            {clipboard.allows('saveAs', contextEntry) && (
                                <button
                                    role="menuitem"
                                    title="通过宿主选择目标 MCP、目录和名称"
                                    onClick={() => {
                                        setContextMenu(undefined);
                                        void clipboard.sourceAction(
                                            'saveAs',
                                            contextEntry,
                                        );
                                    }}
                                >
                                    <Icon name="save" />
                                    保存到其他 MCP
                                </button>
                            )}
                            {clipboard.allows('copy', contextEntry) && (
                                <button
                                    role="menuitem"
                                    aria-keyshortcuts="Control+C Meta+C"
                                    title={
                                        clipboard.canRelay(contextEntry)
                                            ? '复制并将相对路径写入系统剪贴板（Ctrl/Cmd+C）'
                                            : '仅复制相对路径（Ctrl/Cmd+C）'
                                    }
                                    onClick={() => {
                                        setContextMenu(undefined);
                                        void clipboard.sourceAction(
                                            'copy',
                                            contextEntry,
                                        );
                                    }}
                                >
                                    <Icon name="copy" />
                                    复制
                                </button>
                            )}
                            {clipboard.allows('cut', contextEntry) && (
                                <button
                                    role="menuitem"
                                    aria-keyshortcuts="Control+X Meta+X"
                                    title="仅可在本应用同一根目录下粘贴（Ctrl/Cmd+X）"
                                    onClick={() => {
                                        setContextMenu(undefined);
                                        void clipboard.sourceAction(
                                            'cut',
                                            contextEntry,
                                        );
                                    }}
                                >
                                    <Icon name="cut" />
                                    剪切
                                </button>
                            )}
                            {writableEntry &&
                                (['rename', 'move'] as const).map((kind) => (
                                    <button
                                        key={kind}
                                        role="menuitem"
                                        onClick={() => {
                                            const target = contextMenu;
                                            setContextMenu(undefined);
                                            void beginAction(
                                                kind,
                                                target.rootId,
                                                contextEntry,
                                            );
                                        }}
                                    >
                                        <Icon
                                            name={
                                                kind === 'rename'
                                                    ? 'edit'
                                                    : 'move'
                                            }
                                        />
                                        {kind === 'rename' ? '重命名' : '移动'}
                                    </button>
                                ))}
                            {writableEntry && (
                                <button
                                    role="menuitem"
                                    className="danger-text"
                                    onClick={() => {
                                        const target = contextMenu;
                                        setContextMenu(undefined);
                                        void beginAction(
                                            'delete',
                                            target.rootId,
                                            contextEntry,
                                        );
                                    }}
                                >
                                    <Icon name="trash" />
                                    删除…
                                </button>
                            )}
                        </>
                    )}
                </FileContextMenu>
            )}

            <div
                ref={workspace}
                className="workspace"
                data-resizing={resizing || undefined}
                style={
                    { '--tree-pane-width': `${treeWidth}px` } as CSSProperties
                }
            >
                <section
                    id="directory-panel"
                    className="directory-panel"
                    aria-label="文件列表"
                >
                    <header className="topbar">
                        <IconButton
                            name="back"
                            title="上一级目录"
                            disabled={!directory || !available}
                            onClick={() => navigate(parentDirectory)}
                        />
                        {roots.length !== 1 && (
                            <select
                                aria-label="根目录"
                                className="root-select"
                                value={rootId}
                                disabled={
                                    !available || rootsLoading || !roots.length
                                }
                                onChange={(event) =>
                                    navigate('', event.target.value)
                                }
                            >
                                {!roots.length && (
                                    <option value="">文件</option>
                                )}
                                {roots.map((item) => (
                                    <option
                                        key={item.rootId}
                                        value={item.rootId}
                                    >
                                        {item.name}
                                        {item.readOnly ? ' · 只读' : ''}
                                    </option>
                                ))}
                            </select>
                        )}
                        <nav
                            ref={breadcrumbs}
                            className="breadcrumbs"
                            aria-label="当前位置"
                            title={`所选位置：/${directory}`}
                        >
                            <button
                                title="返回根目录"
                                disabled={!available}
                                aria-current={!directory ? 'page' : undefined}
                                onClick={() => navigate('')}
                            >
                                {roots.length === 1 ? (
                                    <span title={roots[0].name}>
                                        {roots[0].name}
                                    </span>
                                ) : (
                                    <Icon name="home" />
                                )}
                            </button>
                            {directory
                                .split('/')
                                .filter(Boolean)
                                .map((part, index, parts) => (
                                    <button
                                        key={index}
                                        title={parts
                                            .slice(0, index + 1)
                                            .join('/')}
                                        onClick={() =>
                                            navigate(
                                                parts
                                                    .slice(0, index + 1)
                                                    .join('/'),
                                            )
                                        }
                                        disabled={!available}
                                        aria-current={
                                            index === parts.length - 1
                                                ? 'page'
                                                : undefined
                                        }
                                    >
                                        <Icon name="chevron" size={12} />
                                        <span>{part}</span>
                                    </button>
                                ))}
                        </nav>
                        {readOnly && root && (
                            <span className="root-lock" title="此根目录只读">
                                <Icon name="lock" size={13} />
                            </span>
                        )}
                        {(opening || statLoading) && (
                            <span
                                className="file-operation-status"
                                role="status"
                            >
                                {opening ? '正在打开…' : '读取中…'}
                            </span>
                        )}
                        {tabs.length > 0 && mobilePane === 'files' && (
                            <button
                                className="icon-button show-editor"
                                onClick={() => setMobileView('editor')}
                                title="返回已打开文件"
                                aria-label="返回已打开文件"
                            >
                                <Icon name="code" size={14} />
                                {dirty && <span className="dirty-dot" />}
                            </button>
                        )}
                        <IconButton
                            className="locate-current-file"
                            name="locate"
                            title="在文件列表中定位当前文件"
                            disabled={!available || !activeTab}
                            onClick={locateCurrentFile}
                        />
                        {canWrite(rootId) && (
                            <div className="menu-anchor upload-menu">
                                <button
                                    type="button"
                                    className="upload-button"
                                    aria-label="上传"
                                    aria-haspopup="menu"
                                    aria-expanded={menu === 'upload'}
                                    title={`上传到 ${uploadPath}`}
                                    onClick={() =>
                                        setMenu(
                                            menu === 'upload' ? null : 'upload',
                                        )
                                    }
                                >
                                    <Icon name="upload" />
                                    <span>上传</span>
                                </button>
                                {menu === 'upload' && (
                                    <Menu
                                        label="上传"
                                        onClose={() => setMenu(null)}
                                    >
                                        <div
                                            className="upload-target"
                                            title={uploadPath}
                                        >
                                            上传到 <bdi>{uploadPath}</bdi>
                                        </div>
                                        <button
                                            role="menuitem"
                                            onClick={() =>
                                                beginUpload(rootId, directory)
                                            }
                                        >
                                            <Icon name="file" />
                                            上传文件
                                        </button>
                                        <button
                                            role="menuitem"
                                            title="保留相对路径；不会上传浏览器未提供的空目录，覆盖需逐文件确认"
                                            onClick={() =>
                                                beginUpload(
                                                    rootId,
                                                    directory,
                                                    true,
                                                )
                                            }
                                        >
                                            <Icon name="folder" />
                                            上传文件夹（不含空目录）
                                        </button>
                                    </Menu>
                                )}
                            </div>
                        )}
                        <input
                            ref={uploadInput}
                            type="file"
                            multiple
                            hidden
                            aria-label="选择上传文件"
                            onChange={(event) => {
                                const target = uploadTarget.current;
                                uploadTarget.current = undefined;
                                const files = Array.from(
                                    event.target.files ?? [],
                                );
                                event.target.value = '';
                                if (!target || !files.length) return;
                                if (
                                    target.epoch !== actionContext.current.epoch
                                ) {
                                    setNotice({
                                        kind: 'error',
                                        text: '连接或根目录已变化，请重新选择上传文件。',
                                    });
                                    return;
                                }
                                chooseFiles(
                                    files,
                                    target.rootId,
                                    target.directory,
                                    target.folder,
                                );
                            }}
                        />
                    </header>
                    {readingDrop && (
                        <div className="folder-drop-preparation" role="status">
                            <span>正在读取文件夹…</span>
                            <button
                                onClick={() => dropPreparation.current?.abort()}
                            >
                                取消
                            </button>
                        </div>
                    )}
                    {rootsError && (
                        <div className="list-error" role="alert">
                            <p>{rootsError}</p>
                            <button onClick={() => void loadRoots()}>
                                重试
                            </button>
                        </div>
                    )}
                    <DirectoryTree
                        tree={tree}
                        autoLoad={
                            lifecycle.visible &&
                            (splitView || mobilePane === 'files')
                        }
                        available={available && !movingSource}
                        clipboard={clipboard}
                        activePath={
                            activeTab?.rootId === rootId
                                ? activeTab.path
                                : undefined
                        }
                        selectedPath={selected?.path}
                        locateRequest={
                            (splitView || mobilePane === 'files') &&
                            available &&
                            locatedRow?.intent === actionIntent.current
                                ? locatedRow
                                : undefined
                        }
                        interactionEpoch={actionIntent.current}
                        uploadAllowed={canWrite(rootId)}
                        hostDropScope={JSON.stringify([
                            rootId,
                            available,
                            readOnly,
                            actionContext.current.epoch,
                        ])}
                        hostDropEnabled={
                            canWrite(rootId) &&
                            lifecycle.visible &&
                            !contextMenu &&
                            !tabMenu &&
                            !dialog &&
                            !creation &&
                            !menu
                        }
                        onHostDropLayout={(layout) => {
                            hostDropLayout.current = layout
                                ? {
                                      layout,
                                      rootId,
                                      actionEpoch: actionContext.current.epoch,
                                  }
                                : undefined;
                        }}
                        onDropFiles={(data, path) =>
                            void prepareDrop(data, path)
                        }
                        onPasteFiles={(files, path) =>
                            chooseFiles(files, rootId, path)
                        }
                        onDirectoryDrop={() =>
                            setNotice({
                                kind: 'error',
                                text: '系统文件夹粘贴暂不支持。请在顶部“上传”菜单选择“上传文件夹”；浏览器未提供的空目录不会上传。',
                            })
                        }
                        onSelect={selectEntry}
                        onOpen={openEntry}
                        onMenu={(entry, trigger, x, y) =>
                            showContextMenu(
                                { kind: 'entry', entry },
                                trigger,
                                x,
                                y,
                            )
                        }
                        onBlankMenu={(trigger, x, y) =>
                            showContextMenu({ kind: 'blank' }, trigger, x, y)
                        }
                        creation={
                            creation?.rootId === rootId ? creation : undefined
                        }
                        onCreationName={(name) => {
                            const creation = creationRef.current;
                            if (creation && !creation.busy)
                                setCreation({ ...creation, name });
                        }}
                        onCreationSubmit={() => void submitCreation()}
                        onCreationCancel={() => cancelCreation(true)}
                        entryIcon={entryIcon}
                    />
                </section>

                <div
                    className="pane-separator"
                    role="separator"
                    aria-label="文件列表宽度"
                    aria-orientation="vertical"
                    aria-controls="directory-panel"
                    aria-valuemin={MIN_TREE_WIDTH}
                    aria-valuemax={maxTreeWidth}
                    aria-valuenow={treeWidth}
                    tabIndex={0}
                    title="拖动或使用左右方向键调整宽度，双击恢复默认"
                    onPointerDown={(event) => {
                        if (!event.isPrimary || event.button !== 0) return;
                        event.preventDefault();
                        event.currentTarget.focus();
                        event.currentTarget.setPointerCapture(event.pointerId);
                        resizeGesture.current = {
                            element: event.currentTarget,
                            pointerId: event.pointerId,
                            startX: event.clientX,
                            startWidth: treeWidth,
                        };
                        setResizing(true);
                    }}
                    onPointerMove={(event) => {
                        const gesture = resizeGesture.current;
                        if (!gesture || gesture.pointerId !== event.pointerId)
                            return;
                        setRequestedTreeWidth(
                            Math.min(
                                maxTreeWidth,
                                Math.max(
                                    MIN_TREE_WIDTH,
                                    gesture.startWidth +
                                        event.clientX -
                                        gesture.startX,
                                ),
                            ),
                        );
                    }}
                    onPointerUp={finishResize}
                    onPointerCancel={finishResize}
                    onLostPointerCapture={finishResize}
                    onDoubleClick={() =>
                        setRequestedTreeWidth(DEFAULT_TREE_WIDTH)
                    }
                    onKeyDown={(event) => {
                        let next: number;
                        const step = event.shiftKey ? 50 : 10;
                        switch (event.key) {
                            case 'ArrowLeft':
                                next = treeWidth - step;
                                break;
                            case 'ArrowRight':
                                next = treeWidth + step;
                                break;
                            case 'Home':
                                next = MIN_TREE_WIDTH;
                                break;
                            case 'End':
                                next = maxTreeWidth;
                                break;
                            default:
                                return;
                        }
                        event.preventDefault();
                        setRequestedTreeWidth(
                            Math.min(
                                maxTreeWidth,
                                Math.max(MIN_TREE_WIDTH, next),
                            ),
                        );
                    }}
                />

                <section
                    id="editor-section"
                    className="editor-section"
                    aria-label="编辑器"
                >
                    {tabs.length > 0 && (
                        <div className="document-header">
                            {activeTab && (
                                <IconButton
                                    name="back"
                                    title="返回文件列表"
                                    className="pane-back"
                                    onClick={() => setMobileView('files')}
                                />
                            )}
                            <div
                                className="tab-list"
                                role="tablist"
                                aria-label="文件标签"
                            >
                                {tabs.map((tab) => (
                                    <div
                                        key={tab.id}
                                        className={`file-tab ${activeTabId === tab.id ? 'active' : ''}`}
                                        onContextMenu={(event) => {
                                            event.preventDefault();
                                            showTabMenu(
                                                tab.id,
                                                event.currentTarget.querySelector<HTMLElement>(
                                                    '[role="tab"]',
                                                )!,
                                                event.clientX,
                                                event.clientY,
                                            );
                                        }}
                                    >
                                        <button
                                            id={`${tab.id}-label`}
                                            role="tab"
                                            aria-selected={
                                                activeTabId === tab.id
                                            }
                                            aria-controls={`${tab.id}-panel`}
                                            tabIndex={
                                                activeTabId === tab.id ? 0 : -1
                                            }
                                            title={`${tab.rootId}:/${tab.path}${isDirty(tab) ? '（未保存）' : ''}`}
                                            onClick={() => {
                                                revealTab(tab);
                                            }}
                                            onKeyDown={(event) => {
                                                if (
                                                    event.key ===
                                                        'ContextMenu' ||
                                                    (event.shiftKey &&
                                                        event.key === 'F10')
                                                ) {
                                                    event.preventDefault();
                                                    const bounds =
                                                        event.currentTarget.getBoundingClientRect();
                                                    showTabMenu(
                                                        tab.id,
                                                        event.currentTarget,
                                                        bounds.left,
                                                        bounds.bottom,
                                                    );
                                                    return;
                                                }
                                                if (
                                                    ![
                                                        'ArrowLeft',
                                                        'ArrowRight',
                                                        'Home',
                                                        'End',
                                                    ].includes(event.key)
                                                )
                                                    return;
                                                event.preventDefault();
                                                const index = tabs.findIndex(
                                                    (item) =>
                                                        item.id === tab.id,
                                                );
                                                let next =
                                                    index +
                                                    (event.key === 'ArrowRight'
                                                        ? 1
                                                        : -1);
                                                if (event.key === 'Home')
                                                    next = 0;
                                                if (event.key === 'End')
                                                    next = tabs.length - 1;
                                                const target =
                                                    tabs[
                                                        (next + tabs.length) %
                                                            tabs.length
                                                    ];
                                                revealTab(target);
                                                document
                                                    .getElementById(
                                                        `${target.id}-label`,
                                                    )
                                                    ?.focus();
                                            }}
                                        >
                                            <Icon
                                                name={
                                                    tab.kind === 'text'
                                                        ? 'code'
                                                        : tab.kind === 'image'
                                                          ? 'image'
                                                          : 'file'
                                                }
                                                size={14}
                                            />
                                            <span className="tab-name">
                                                {tab.name}
                                            </span>
                                            {tab.readOnly && (
                                                <Icon name="lock" size={11} />
                                            )}
                                            {isDirty(tab) && (
                                                <span
                                                    className="dirty-dot"
                                                    aria-label="未保存"
                                                />
                                            )}
                                        </button>
                                        <button
                                            className="tab-close icon-button"
                                            title={`关闭 ${tab.name}`}
                                            aria-label={`关闭 ${tab.name}`}
                                            disabled={tabBusy(tab)}
                                            onClick={() => closeTabs([tab])}
                                        >
                                            <Icon name="close" size={12} />
                                        </button>
                                    </div>
                                ))}
                            </div>
                            {activeTab && (
                                <div
                                    className="document-actions"
                                    role="group"
                                    aria-label="当前文件操作"
                                >
                                    {activeTab.readOnly && (
                                        <span className="readonly-label">
                                            只读
                                        </span>
                                    )}
                                    {activeTab.kind === 'text' && (
                                        <button
                                            className={`save-button ${isDirty(activeTab) ? 'dirty' : ''}`}
                                            title="保存（Ctrl/Cmd+S）"
                                            aria-label="保存（Ctrl/Cmd+S）"
                                            disabled={
                                                !available ||
                                                movingTab(activeTab) ||
                                                activeTab.readOnly ||
                                                !canWrite(activeTab.rootId) ||
                                                activeTab.busy ||
                                                activeTab.conflict ||
                                                !isDirty(activeTab)
                                            }
                                            onClick={() =>
                                                void saveTab(activeTab.id)
                                            }
                                        >
                                            <Icon name="save" size={14} />
                                            {activeTab.busy ? '处理中' : '保存'}
                                        </button>
                                    )}
                                    <div className="menu-anchor">
                                        <IconButton
                                            name="more"
                                            title="更多文件操作"
                                            aria-haspopup="menu"
                                            aria-expanded={menu === 'editor'}
                                            onClick={() =>
                                                setMenu(
                                                    menu === 'editor'
                                                        ? null
                                                        : 'editor',
                                                )
                                            }
                                        />
                                        {menu === 'editor' && (
                                            <Menu
                                                label="更多文件操作"
                                                onClose={() => setMenu(null)}
                                            >
                                                <button
                                                    type="button"
                                                    role="menuitem"
                                                    disabled={
                                                        !available ||
                                                        !!attaching ||
                                                        activeTab.busy ||
                                                        isDirty(activeTab)
                                                    }
                                                    title={
                                                        isDirty(activeTab)
                                                            ? '请先保存编辑，再引用文件；不会自动保存'
                                                            : '只引用文件，未附加正文；不会自动发送'
                                                    }
                                                    onClick={() =>
                                                        fileMenuAction(
                                                            () =>
                                                                void referenceFile(
                                                                    activeTab.rootId,
                                                                    activeTab.path,
                                                                    activeTab.name,
                                                                ),
                                                        )
                                                    }
                                                >
                                                    <Icon
                                                        name="attach"
                                                        size={14}
                                                    />
                                                    {attaching?.rootId ===
                                                        activeTab.rootId &&
                                                    attaching.path ===
                                                        activeTab.path
                                                        ? '添加中…'
                                                        : isDirty(activeTab)
                                                          ? '先保存再引用'
                                                          : '引用文件'}
                                                </button>
                                                {activeTab.kind === 'text' && (
                                                    <>
                                                        <button
                                                            role="menuitem"
                                                            onClick={() =>
                                                                fileMenuAction(
                                                                    () =>
                                                                        void copy(
                                                                            activeTab.text,
                                                                        ),
                                                                )
                                                            }
                                                        >
                                                            <Icon name="copy" />
                                                            {activeTab.readOnly
                                                                ? '复制完整文本'
                                                                : '复制完整草稿'}
                                                        </button>
                                                        <button
                                                            role="menuitem"
                                                            disabled={
                                                                !available ||
                                                                activeTab.busy
                                                            }
                                                            onClick={() =>
                                                                fileMenuAction(
                                                                    () =>
                                                                        beginReread(
                                                                            activeTab,
                                                                        ),
                                                                )
                                                            }
                                                        >
                                                            <Icon name="refresh" />
                                                            重新读取…
                                                        </button>
                                                    </>
                                                )}
                                                <button
                                                    role="menuitem"
                                                    disabled={!available}
                                                    onClick={() =>
                                                        fileMenuAction(() =>
                                                            download(
                                                                activeTab.rootId,
                                                                activeTab.path,
                                                                activeTab.size,
                                                            ),
                                                        )
                                                    }
                                                >
                                                    <Icon name="download" />
                                                    下载服务器文件
                                                </button>
                                            </Menu>
                                        )}
                                    </div>
                                </div>
                            )}
                        </div>
                    )}
                    {activeTab?.kind === 'text' && (
                        <div
                            className="editor-toolbar"
                            role="toolbar"
                            aria-label="文档视图与工具"
                        >
                            {hasMarkdownPreview(activeTab) && (
                                <div
                                    className="preview-segment"
                                    role="group"
                                    aria-label="Markdown 视图"
                                >
                                    <button
                                        aria-pressed={!!activeTab.preview}
                                        title="预览当前草稿，包括未保存内容"
                                        onClick={() =>
                                            updateTab(activeTab.id, {
                                                preview: true,
                                            })
                                        }
                                    >
                                        阅读
                                    </button>
                                    <button
                                        aria-pressed={!activeTab.preview}
                                        onClick={() =>
                                            updateTab(activeTab.id, {
                                                preview: false,
                                            })
                                        }
                                    >
                                        编辑
                                    </button>
                                </div>
                            )}
                            {hasMarkdownPreview(activeTab) &&
                            activeTab.preview ? (
                                <div
                                    className="preview-context"
                                    ref={setPreviewToolbar}
                                />
                            ) : (
                                <>
                                    <IconButton
                                        name="search"
                                        title="查找与替换（Ctrl/Cmd+F）"
                                        onClick={() => editorCommand('search')}
                                    />
                                    <IconButton
                                        name="undo"
                                        title="撤销（Ctrl/Cmd+Z）"
                                        disabled={
                                            !available || activeTab.readOnly
                                        }
                                        onClick={() => editorCommand('undo')}
                                    />
                                    <IconButton
                                        name="redo"
                                        title="重做（Ctrl/Cmd+Shift+Z）"
                                        disabled={
                                            !available || activeTab.readOnly
                                        }
                                        onClick={() => editorCommand('redo')}
                                    />
                                </>
                            )}
                        </div>
                    )}
                    {!tabs.length && (
                        <div className="empty-state">
                            <Icon name="file" size={28} />
                            <span>从左侧目录树打开文件</span>
                        </div>
                    )}
                    {tabs.map((tab) => (
                        <div
                            key={tab.id}
                            id={`${tab.id}-panel`}
                            role="tabpanel"
                            aria-labelledby={`${tab.id}-label`}
                            hidden={activeTabId !== tab.id}
                            className="tab-panel"
                        >
                            {tab.conflict ? (
                                <div className="conflict-banner" role="alert">
                                    <span>文件已更改，草稿已保留。</span>
                                    <button onClick={() => void copy(tab.text)}>
                                        复制草稿
                                    </button>
                                    <button
                                        disabled={!available || tab.busy}
                                        onClick={() => beginReread(tab)}
                                    >
                                        重新读取
                                    </button>
                                </div>
                            ) : (
                                tab.error && (
                                    <div className="inline-error" role="alert">
                                        {tab.error}
                                    </div>
                                )
                            )}
                            {tab.kind === 'text' ? (
                                <>
                                    <div
                                        className="text-editor-pane"
                                        hidden={
                                            hasMarkdownPreview(tab) &&
                                            tab.preview
                                        }
                                    >
                                        <TextEditor
                                            id={tab.id}
                                            name={tab.name}
                                            text={tab.text}
                                            size={tab.size}
                                            revision={tab.revision}
                                            active={
                                                activeTabId === tab.id &&
                                                (workspaceWidth >= 900 ||
                                                    mobilePane === 'editor') &&
                                                !(
                                                    hasMarkdownPreview(tab) &&
                                                    tab.preview
                                                )
                                            }
                                            readOnly={
                                                movingTab(tab) ||
                                                tab.readOnly ||
                                                !canWrite(tab.rootId)
                                            }
                                            onChange={(text) => {
                                                if (
                                                    !tab.readOnly &&
                                                    canWrite(tab.rootId)
                                                )
                                                    updateTab(tab.id, { text });
                                            }}
                                            onSave={() => void saveTab(tab.id)}
                                            onView={onView}
                                        />
                                    </div>
                                    {hasMarkdownPreview(tab) && tab.preview && (
                                        <MarkdownPreview
                                            text={tab.text}
                                            active={
                                                activeTabId === tab.id &&
                                                (workspaceWidth >= 900 ||
                                                    mobilePane === 'editor')
                                            }
                                            toolbarTarget={
                                                activeTabId === tab.id
                                                    ? previewToolbar
                                                    : null
                                            }
                                        />
                                    )}
                                </>
                            ) : tab.kind === 'pending' ? (
                                <div className="empty-state binary-state">
                                    <Icon name="file" size={32} />
                                    <span>
                                        {tab.name} · {formatSize(tab.size)}
                                    </span>
                                    <span>
                                        {tab.busy
                                            ? '正在检查或读取文件…'
                                            : tab.size > TEXT_PREVIEW_LIMIT
                                              ? '文件达到 5 MiB，不支持在线文本预览，请下载查看。'
                                              : '文件较大，点击后尝试文本读取。超过 2 MiB 的文本仅供只读查看。'}
                                    </span>
                                    {tab.size <= TEXT_PREVIEW_LIMIT && (
                                        <button
                                            disabled={!available || tab.busy}
                                            onClick={() =>
                                                void loadText(tab, true)
                                            }
                                        >
                                            {tab.busy ? '加载中…' : '加载文本'}
                                        </button>
                                    )}
                                    <button
                                        disabled={!available}
                                        onClick={() =>
                                            download(
                                                tab.rootId,
                                                tab.path,
                                                tab.size,
                                            )
                                        }
                                    >
                                        <Icon name="download" />
                                        下载文件
                                    </button>
                                </div>
                            ) : tab.kind === 'image' && tab.image ? (
                                <div className="image-preview">
                                    <img
                                        src={tab.image}
                                        alt={tab.name}
                                        onError={() =>
                                            updateTab(tab.id, {
                                                image: undefined,
                                                error: '无法解码图片，请下载查看。',
                                            })
                                        }
                                    />
                                    <span>
                                        {tab.name} · {formatSize(tab.size)}
                                    </span>
                                </div>
                            ) : (
                                <div className="empty-state binary-state">
                                    <Icon
                                        name={
                                            tab.kind === 'image'
                                                ? 'image'
                                                : 'file'
                                        }
                                        size={32}
                                    />
                                    <span>
                                        {tab.kind === 'image'
                                            ? '无法预览图片'
                                            : '此文件不支持文本预览或编辑'}
                                    </span>
                                    <button
                                        disabled={!available}
                                        onClick={() =>
                                            download(
                                                tab.rootId,
                                                tab.path,
                                                tab.size,
                                            )
                                        }
                                    >
                                        <Icon name="download" />
                                        下载文件 · {formatSize(tab.size)}
                                    </button>
                                </div>
                            )}
                        </div>
                    ))}
                </section>
            </div>

            {showTransfers && (
                <section
                    id="transfer-records"
                    className="transfers expanded"
                    aria-label="传输队列"
                >
                    <div className="transfer-heading">
                        <div className="transfer-title-summary">
                            <span>传输记录 · {transfers.jobs.length}</span>
                            {activeTransfers > 0 && (
                                <span>{activeTransfers} 进行中</span>
                            )}
                            {transferErrors && (
                                <span className="queue-attention">需处理</span>
                            )}
                        </div>
                        {showTransfers && (
                            <>
                                <button
                                    className="text-button"
                                    onClick={() => {
                                        void transfers.clearFinished();
                                        if (!activeTransfers)
                                            setShowTransfers(false);
                                    }}
                                >
                                    清除已结束
                                </button>
                                <IconButton
                                    name="close"
                                    title="收起传输记录"
                                    onClick={() => setShowTransfers(false)}
                                />
                            </>
                        )}
                    </div>
                    {showTransfers && (
                        <div className="transfer-body">
                            {!transfers.jobs.length && (
                                <span className="transfer-empty">暂无传输</span>
                            )}
                            {transfers.jobs.map((job) => (
                                <div
                                    key={job.id}
                                    className={`transfer-item ${job.status}`}
                                >
                                    <Icon
                                        name={
                                            job.directory
                                                ? 'folder'
                                                : job.direction === 'upload'
                                                  ? 'upload'
                                                  : 'download'
                                        }
                                        size={15}
                                    />
                                    <div className="transfer-description">
                                        <div className="transfer-title">
                                            <strong
                                                title={`${job.rootId}:/${job.path}`}
                                            >
                                                {job.name}
                                            </strong>
                                            <span
                                                role="status"
                                                aria-live="polite"
                                            >
                                                {job.directory
                                                    ? job.status === 'done'
                                                        ? '文件夹已就绪'
                                                        : job.status ===
                                                            'queued'
                                                          ? '等待创建文件夹'
                                                          : job.status ===
                                                              'checking'
                                                            ? '检查/创建文件夹'
                                                            : transferLabels[
                                                                  job.status
                                                              ]
                                                    : job.direction ===
                                                            'download' &&
                                                        job.status === 'done'
                                                      ? '传输结束，请检查浏览器下载记录'
                                                      : job.direction ===
                                                              'download' &&
                                                          job.status ===
                                                              'running' &&
                                                          (!job.archive ||
                                                              job.size > 0) &&
                                                          job.loaded ===
                                                              job.size
                                                        ? '响应流已传输，等待宿主完整性校验…'
                                                        : transferLabels[
                                                              job.status
                                                          ]}
                                            </span>
                                        </div>
                                        {transferHasByteProgress(job) && (
                                            <progress
                                                max={job.size || 1}
                                                value={
                                                    [
                                                        'queued',
                                                        'checking',
                                                        'preparing',
                                                        'finishing',
                                                        'cancelling',
                                                        'saving',
                                                    ].includes(job.status)
                                                        ? undefined
                                                        : [
                                                                'done',
                                                                'handed-off',
                                                            ].includes(
                                                                job.status,
                                                            )
                                                          ? job.size || 1
                                                          : job.loaded
                                                }
                                                aria-label={`${job.name} 传输进度`}
                                            />
                                        )}
                                        <div className="transfer-meta">
                                            {job.directory
                                                ? '空文件夹任务 · 仅检查或创建目录，不传输文件字节；已创建目录不会因取消而删除。'
                                                : job.status === 'archiving'
                                                  ? '正在生成 ZIP，尚未开始下载。'
                                                  : job.status === 'preparing'
                                                    ? job.archive
                                                        ? 'ZIP 已打包，正在准备下载。'
                                                        : '正在准备源文件快照，尚未开始传输。'
                                                    : transferHasByteProgress(
                                                            job,
                                                        )
                                                      ? `${formatSize(job.loaded)} / ${formatSize(job.size)}${job.size > 0 ? ` · ${Math.floor((job.loaded / job.size) * 100)}%` : ''}`
                                                      : null}
                                            {job.status === 'ready' &&
                                                (job.archive
                                                    ? '浏览器尚未开始接收；可点击“手动开始下载”。'
                                                    : ' · 浏览器尚未开始接收；可点击“手动开始下载”。')}
                                            {job.direction === 'download' &&
                                                job.status === 'done' &&
                                                ' · 宿主已校验响应流，不代表文件已写入本地磁盘。'}
                                            {job.status === 'handed-off' &&
                                                (transferHasByteProgress(job)
                                                    ? ' · 是否保存成功请查看浏览器下载记录。'
                                                    : '是否保存成功请查看浏览器下载记录。')}
                                        </div>
                                        {job.status === 'confirm' && (
                                            <div className="upload-confirm">
                                                <span>文件已存在</span>
                                                <button
                                                    disabled={!available}
                                                    onClick={() =>
                                                        transfers.retry(
                                                            job.id,
                                                            true,
                                                        )
                                                    }
                                                >
                                                    确认覆盖
                                                </button>
                                            </div>
                                        )}
                                        {job.error && (
                                            <p
                                                className="transfer-error"
                                                role="alert"
                                            >
                                                {job.error}
                                            </p>
                                        )}
                                    </div>
                                    <div className="transfer-actions">
                                        {['unknown', 'verifying'].includes(
                                            job.status,
                                        ) && (
                                            <button
                                                disabled={
                                                    !job.transferId ||
                                                    job.status === 'verifying'
                                                }
                                                onClick={() =>
                                                    void transfers.verify(
                                                        job.id,
                                                    )
                                                }
                                            >
                                                核实状态（只读）
                                            </button>
                                        )}
                                        {job.status === 'ready' && (
                                            <>
                                                <button
                                                    disabled={!available}
                                                    onClick={() =>
                                                        void transfers.save(
                                                            job.id,
                                                        )
                                                    }
                                                >
                                                    手动开始下载
                                                </button>
                                                <button
                                                    onClick={() =>
                                                        void transfers.cancel(
                                                            job.id,
                                                        )
                                                    }
                                                >
                                                    丢弃
                                                </button>
                                            </>
                                        )}
                                        {transferActive(job) &&
                                            job.status !== 'ready' && (
                                                <IconButton
                                                    name="close"
                                                    title={
                                                        job.status ===
                                                        'finishing'
                                                            ? '提交阶段不可取消'
                                                            : '取消传输'
                                                    }
                                                    disabled={
                                                        job.status ===
                                                            'finishing' ||
                                                        job.status ===
                                                            'cancelling' ||
                                                        job.status === 'saving'
                                                    }
                                                    onClick={() =>
                                                        void transfers.cancel(
                                                            job.id,
                                                        )
                                                    }
                                                />
                                            )}
                                        {(['error', 'cancelled'].includes(
                                            job.status,
                                        ) ||
                                            (job.status === 'handed-off' &&
                                                job.direction ===
                                                    'download')) && (
                                            <IconButton
                                                name="refresh"
                                                title="重试传输（重新检查目标）"
                                                disabled={
                                                    !available ||
                                                    (job.direction ===
                                                        'upload' &&
                                                        (job.invalidUpload ||
                                                            job.size >
                                                                MAX_FILE_SIZE))
                                                }
                                                onClick={() =>
                                                    transfers.retry(job.id)
                                                }
                                            />
                                        )}
                                    </div>
                                </div>
                            ))}
                        </div>
                    )}
                </section>
            )}
            <footer className="workspace-status" aria-label="工作区状态">
                <span className="connection-status">
                    {available ? '已连接' : '连接不可用'}
                </span>
                <button
                    className="workspace-transfers"
                    aria-label={`传输记录（${transfers.jobs.length}）`}
                    aria-expanded={showTransfers}
                    aria-controls="transfer-records"
                    onClick={() => setShowTransfers((value) => !value)}
                >
                    <Icon name="transfers" size={13} />
                    <span>传输记录</span>
                    <span className="transfer-count">
                        {transfers.jobs.length}
                    </span>
                    {activeTransfers > 0 && (
                        <span>· {activeTransfers} 进行中</span>
                    )}
                    {transferErrors && (
                        <span className="queue-attention">需处理</span>
                    )}
                </button>
            </footer>

            {dialog && (
                <Modal
                    key={dialog.kind}
                    title={dialogTitles[dialog.kind]}
                    busy={dialogBusy}
                    onClose={() => {
                        setDialog(undefined);
                        setDialogError('');
                    }}
                >
                    {dialog.kind === 'copy' ? (
                        <>
                            <p className="modal-description">
                                宿主剪贴板暂不可用。请选中文本，使用 Ctrl/Cmd+C
                                复制。
                            </p>
                            <textarea
                                className="copy-content"
                                aria-label="待复制内容"
                                data-autofocus
                                readOnly
                                value={dialog.text}
                                onFocus={(event) => event.target.select()}
                            />
                            <div className="modal-actions">
                                <button
                                    className="primary"
                                    onClick={() => setDialog(undefined)}
                                >
                                    完成
                                </button>
                            </div>
                        </>
                    ) : (
                        <form
                            onSubmit={(event) => event.preventDefault()}
                            onKeyDown={(event) => {
                                if (
                                    event.key === 'Enter' &&
                                    event.target instanceof HTMLInputElement &&
                                    event.target.type !== 'checkbox'
                                ) {
                                    event.preventDefault();
                                    void submitDialog(event.currentTarget);
                                }
                            }}
                        >
                            {(dialog.kind === 'rename' ||
                                dialog.kind === 'move') && (
                                <>
                                    <p className="modal-description">
                                        当前：{dialog.rootId}:/
                                        {dialog.target.path}
                                        <br />
                                        仅限同一根目录，目标已存在时会拒绝，不会覆盖。
                                    </p>
                                    <label className="field-label">
                                        {dialog.kind === 'rename'
                                            ? '新名称'
                                            : '根目录内的目标相对路径'}
                                        <input
                                            data-autofocus
                                            name="name"
                                            required
                                            autoComplete="off"
                                            defaultValue={
                                                dialog.kind === 'rename'
                                                    ? dialog.target.name
                                                    : dialog.target.path
                                            }
                                            placeholder="例如：资料/文件.md（不以 / 开头）"
                                            disabled={dialogBusy}
                                            onFocus={(event) =>
                                                event.target.select()
                                            }
                                        />
                                    </label>
                                    <p className="field-hint">
                                        已打开的文件标签会跟随新路径，编辑草稿不会丢失。
                                    </p>
                                </>
                            )}
                            {dialog.kind === 'delete' && (
                                <>
                                    <p className="modal-description">
                                        即将删除{' '}
                                        <strong>{dialog.target.name}</strong>
                                        <br />
                                        <span className="path-wrap">
                                            {dialog.rootId}:/
                                            {dialog.target.path}
                                        </span>
                                    </p>
                                    <div className="destructive-warning">
                                        <Icon name="warning" />
                                        <span>
                                            此操作不可撤销，不会移入回收站。
                                        </span>
                                    </div>
                                    {dialog.target.type === 'directory' && (
                                        <label className="checkbox-label">
                                            <input
                                                name="recursive"
                                                type="checkbox"
                                                disabled={dialogBusy}
                                            />
                                            递归删除此文件夹及其全部内容（非空目录必须明确勾选）
                                        </label>
                                    )}
                                    {deleteDrafts.length > 0 && (
                                        <label className="checkbox-label danger-text">
                                            <input
                                                name="discard"
                                                type="checkbox"
                                                required
                                                disabled={dialogBusy}
                                            />
                                            同时丢弃受影响的{' '}
                                            {deleteDrafts.length}{' '}
                                            个未保存草稿并关闭标签
                                        </label>
                                    )}
                                </>
                            )}
                            {dialog.kind === 'close' && (
                                <>
                                    <p className="modal-description">
                                        以下 {closingDrafts.length}{' '}
                                        个文件的修改尚未写入服务器。
                                        关闭后，这些草稿将丢失；取消会保留本次所有标签。
                                    </p>
                                    <ul className="closing-files">
                                        {closingDrafts.map((tab) => (
                                            <li key={tab.id}>
                                                {tab.rootId}:/{tab.path}
                                            </li>
                                        ))}
                                    </ul>
                                    <p className="modal-description">
                                        不会自动保存或修改服务器文件。
                                    </p>
                                    <div className="dialog-secondary-actions">
                                        <button
                                            type="button"
                                            onClick={() =>
                                                closingDrafts.length === 1 &&
                                                void copy(closingDrafts[0].text)
                                            }
                                            disabled={
                                                closingDrafts.length !== 1
                                            }
                                        >
                                            <Icon name="copy" />
                                            复制草稿
                                        </button>
                                    </div>
                                </>
                            )}
                            {dialog.kind === 'reread' && (
                                <>
                                    <p className="modal-description">
                                        将重新读取{' '}
                                        <strong>{dialogTab?.name}</strong>{' '}
                                        的最新服务器内容。
                                        {dialogTab && isDirty(dialogTab)
                                            ? '当前未保存草稿和撤销历史将被替换，请先复制草稿。'
                                            : '编辑器将切换到最新版本，撤销历史会重置。'}
                                    </p>
                                    <div className="dialog-secondary-actions">
                                        <button
                                            type="button"
                                            disabled={dialogBusy}
                                            onClick={() =>
                                                dialogTab &&
                                                void copy(dialogTab.text)
                                            }
                                        >
                                            <Icon name="copy" />
                                            先复制草稿
                                        </button>
                                    </div>
                                </>
                            )}
                            {dialogError && (
                                <div className="dialog-error" role="alert">
                                    {dialogError}
                                </div>
                            )}
                            {(!available ||
                                dialogEpoch.current !==
                                    actionContext.current.epoch) &&
                                dialog.kind !== 'close' && (
                                    <p className="dialog-error">
                                        连接或根目录已变化。草稿已保留，请关闭后重新发起操作。
                                    </p>
                                )}
                            <div className="modal-actions">
                                <button
                                    type="button"
                                    disabled={dialogBusy}
                                    onClick={() => setDialog(undefined)}
                                >
                                    取消
                                </button>
                                <button
                                    className={
                                        dialog.kind === 'delete' ||
                                        dialog.kind === 'close'
                                            ? 'danger-button'
                                            : 'primary'
                                    }
                                    type="button"
                                    onClick={(event) =>
                                        void submitDialog(
                                            event.currentTarget.closest(
                                                'form',
                                            )!,
                                        )
                                    }
                                    disabled={
                                        dialogBusy ||
                                        ((!available ||
                                            dialogEpoch.current !==
                                                actionContext.current.epoch) &&
                                            dialog.kind !== 'close')
                                    }
                                >
                                    {dialogBusy
                                        ? '处理中…'
                                        : dialog.kind === 'close'
                                          ? '丢弃修改并关闭'
                                          : dialog.kind === 'delete'
                                            ? '确认删除'
                                            : dialog.kind === 'reread'
                                              ? '确认重新读取'
                                              : '确认'}
                                </button>
                            </div>
                        </form>
                    )}
                </Modal>
            )}
        </div>
    );
}

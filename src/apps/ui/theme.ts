// Theme values are accepted only on the authenticated MessagePort, never from
// window messages. Keep this list aligned with chat-ai's semantic palette.
const colorVariables = new Set([
    '--background',
    '--foreground',
    '--color-primary',
    '--color-primary-hover',
    '--color-primary-light',
    '--color-surface',
    '--color-surface-hover',
    '--color-surface-active',
    '--color-border',
    '--color-border-light',
    '--color-overlay',
    '--text-primary',
    '--text-secondary',
    '--text-tertiary',
    '--text-muted',
    '--text-inverse',
    '--bg-primary',
    '--bg-secondary',
    '--bg-tertiary',
    '--bg-muted',
    '--bg-inverse',
    '--interactive-hover',
    '--interactive-active',
    '--interactive-focus',
    '--input-bg',
    '--input-border',
    '--input-focus-border',
    '--color-success',
    '--color-warning',
    '--color-danger',
    '--code-bg',
    '--code-fg',
    '--inline-code-bg',
    '--syntax-keyword',
    '--syntax-string',
    '--syntax-number',
    '--syntax-function',
    '--syntax-invalid',
    '--syntax-comment',
    '--syntax-builtin',
    '--syntax-tag',
    '--app-panel-solid',
    '--app-panel-border',
]);
const themeProperties = new Map([
    ...[...colorVariables].map((name) => [name, 'color'] as const),
    ['--font-family', 'font-family'],
    ['--font-code-family', 'font-family'],
    ['--font-size-base', 'font-size'],
    ['--font-size-ui', 'font-size'],
    ['--font-size-small', 'font-size'],
    ['--font-size-code', 'font-size'],
    ['--line-height-body', 'line-height'],
    ['--line-height-code', 'line-height'],
    ['--app-radius-control', 'border-radius'],
]);

type ThemeListener = (loadedFamily?: string) => void;
const listeners = new Set<ThemeListener>();

export function subscribeTheme(listener: ThemeListener) {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function readBaseSize() {
    return parseFloat(getComputedStyle(document.documentElement).fontSize);
}

function notifyTheme(loadedFamily?: string) {
    for (const listener of listeners) listener(loadedFamily);
}

export function applyTheme(data: Record<string, unknown>) {
    const root = document.documentElement;
    root.classList.toggle('dark', data.dark === true);
    root.style.colorScheme = data.dark === true ? 'dark' : 'light';
    const variables = data.variables;
    // A theme event is a complete snapshot; clear stale overrides on theme switch.
    for (const name of themeProperties.keys()) root.style.removeProperty(name);
    if (!variables || typeof variables !== 'object' || Array.isArray(variables))
        return notifyTheme();
    for (const [name, value] of Object.entries(variables)) {
        const property = themeProperties.get(name);
        if (
            property &&
            typeof value === 'string' &&
            value.length <= 256 &&
            !/url\(|var\(/i.test(value) &&
            CSS.supports(property, value)
        ) {
            root.style.setProperty(name, value);
        }
    }
    notifyTheme();
}

// The iframe cannot fetch fonts. Only install bundled WOFF2 bytes from the host;
// a rejected or unsupported face leaves the system fallback in effect.
export async function loadThemeFonts(faces: unknown) {
    if (!Array.isArray(faces) || typeof FontFace === 'undefined') return;
    await Promise.allSettled(
        faces.map(async (face) => {
            if (
                !(face?.bytes instanceof ArrayBuffer) ||
                typeof face.family !== 'string'
            )
                return;
            const loaded = await new FontFace(face.family, face.bytes, {
                weight: face.weight,
                unicodeRange: face.unicodeRange,
            }).load();
            document.fonts.add(loaded);
        }),
    );
    if (typeof faces[0]?.family === 'string') notifyTheme(faces[0].family);
}

// Only large, segmented families need a lookup. Keep document text inside the
// sandbox: request opaque slice indices, not characters, paths or font URLs.
let fontObserver: MutationObserver | undefined;
export function watchFontSlices(
    ranges: unknown,
    request: (indices: number[]) => void,
) {
    fontObserver?.disconnect();
    if (!Array.isArray(ranges) || !ranges.length || ranges.length > 256) return;
    const pending = new Map<number, RegExp>();
    for (const [i, range] of ranges.entries()) {
        if (typeof range !== 'string' || range.length > 32768) continue;
        let pattern = '';
        for (const [, from, to] of range.matchAll(
            /U\+([a-f0-9]{1,6})(?:-([a-f0-9]{1,6}))?/gi,
        )) {
            const end = parseInt(to ?? from, 16);
            if (end < parseInt(from, 16) || end > 0x10ffff) continue;
            pattern += `\\u{${from}}` + (to ? `-\\u{${to}}` : '');
        }
        if (pattern) pending.set(i, new RegExp(`[${pattern}]`, 'u'));
    }
    const check = (text: string) => {
        const indices: number[] = [];
        for (const [index, pattern] of pending) {
            if (!pattern.test(text)) continue;
            pending.delete(index);
            indices.push(index);
        }
        if (indices.length) request(indices);
        if (!pending.size) fontObserver?.disconnect();
    };
    fontObserver = new MutationObserver((changes) => {
        let text = '';
        for (const change of changes) {
            if (change.type === 'characterData')
                text += change.target.nodeValue ?? '';
            else
                for (const node of change.addedNodes)
                    text += node.textContent ?? '';
        }
        if (text) check(text);
    });
    const body = document.getElementById('root')!;
    fontObserver.observe(body, {
        childList: true,
        characterData: true,
        subtree: true,
    });
    check(body.textContent ?? '');
}

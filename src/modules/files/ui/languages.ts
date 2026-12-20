import {
    Language,
    LanguageSupport,
    StreamLanguage,
} from '@codemirror/language';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { html } from '@codemirror/lang-html';
import { javascript } from '@codemirror/lang-javascript';
import { css } from '@codemirror/lang-css';
import { python } from '@codemirror/legacy-modes/mode/python';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { yaml } from '@codemirror/legacy-modes/mode/yaml';
import { toml } from '@codemirror/legacy-modes/mode/toml';
import { standardSQL } from '@codemirror/legacy-modes/mode/sql';
import { c, cpp, java } from '@codemirror/legacy-modes/mode/clike';
import { go } from '@codemirror/legacy-modes/mode/go';
import { rust } from '@codemirror/legacy-modes/mode/rust';
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile';
import { TEXT_AUTO_LIMIT } from '../text-limits';

export function language(name: string, size: number) {
    // Large, explicitly loaded documents stay plain text: no full syntax parse.
    if (size >= TEXT_AUTO_LIMIT) return [];
    if (/\.(json|jsonc)$/i.test(name)) return json();
    if (/\.(md|markdown)$/i.test(name))
        return markdown({
            codeLanguages: (info) => fenceLanguage(info) ?? null,
        });
    if (/\.(html?|svg|xml)$/i.test(name)) return html();
    if (/\.(jsx?|tsx?|mjs|cjs)$/i.test(name)) {
        return javascript({
            typescript: /\.(ts|tsx)$/i.test(name),
            jsx: /\.[jt]sx$/i.test(name),
        });
    }
    if (/\.css$/i.test(name)) return css();
    if (/\.(py|pyw)$/i.test(name)) return StreamLanguage.define(python);
    if (/\.(sh|bash|zsh|ksh)$/i.test(name)) return StreamLanguage.define(shell);
    if (/\.(ya?ml)$/i.test(name)) return StreamLanguage.define(yaml);
    if (/\.toml$/i.test(name)) return StreamLanguage.define(toml);
    if (/\.sql$/i.test(name)) return StreamLanguage.define(standardSQL);
    if (/\.(c|h)$/i.test(name)) return StreamLanguage.define(c);
    if (/\.(cc|cpp|cxx|c\+\+|hh|hpp|hxx|h\+\+)$/i.test(name)) {
        return StreamLanguage.define(cpp);
    }
    if (/\.java$/i.test(name)) return StreamLanguage.define(java);
    if (/\.go$/i.test(name)) return StreamLanguage.define(go);
    if (/\.rs$/i.test(name)) return StreamLanguage.define(rust);
    if (
        /(?:^|[/\\])Dockerfile(?:\.[^/\\]+)?$/i.test(name) ||
        /\.dockerfile$/i.test(name)
    ) {
        return StreamLanguage.define(dockerFile);
    }
    return [];
}

// Fence aliases select only the parsers already bundled for the editor.
const fenceExtensions: Record<string, string> = {
    js: 'js',
    javascript: 'js',
    jsx: 'jsx',
    ts: 'ts',
    typescript: 'ts',
    tsx: 'tsx',
    json: 'json',
    jsonc: 'jsonc',
    md: 'md',
    markdown: 'md',
    html: 'html',
    htm: 'html',
    xml: 'xml',
    svg: 'svg',
    css: 'css',
    py: 'py',
    python: 'py',
    sh: 'sh',
    bash: 'sh',
    shell: 'sh',
    zsh: 'sh',
    ksh: 'sh',
    yml: 'yaml',
    yaml: 'yaml',
    toml: 'toml',
    sql: 'sql',
    c: 'c',
    h: 'h',
    cpp: 'cpp',
    'c++': 'cpp',
    cxx: 'cpp',
    java: 'java',
    go: 'go',
    golang: 'go',
    rs: 'rs',
    rust: 'rs',
    dockerfile: 'dockerfile',
    docker: 'dockerfile',
};
const fenceLanguages = new Map<string, Language>();

export function fenceLanguage(info: string): Language | undefined {
    const alias = info.trim().split(/\s+/, 1)[0].toLowerCase();
    if (!Object.hasOwn(fenceExtensions, alias)) return undefined;
    const extension = fenceExtensions[alias];
    const cached = fenceLanguages.get(extension);
    if (cached) return cached;
    const support = language(`fence.${extension}`, 0);
    const parser =
        support instanceof LanguageSupport ? support.language : support;
    if (!(parser instanceof Language)) return undefined;
    fenceLanguages.set(extension, parser);
    return parser;
}

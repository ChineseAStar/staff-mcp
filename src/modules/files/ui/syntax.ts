import { tagHighlighter, tags } from '@lezer/highlight';

// One semantic mapping for editor tokens and rendered Markdown fences.
export const syntax = tagHighlighter([
    { tag: [tags.keyword, tags.operatorKeyword], class: 'syntax-keyword' },
    {
        tag: [tags.string, tags.regexp, tags.escape, tags.inserted],
        class: 'syntax-string',
    },
    {
        tag: [tags.number, tags.bool, tags.null, tags.atom],
        class: 'syntax-number',
    },
    {
        tag: [
            tags.function(tags.variableName),
            tags.function(tags.propertyName),
        ],
        class: 'syntax-function',
    },
    {
        tag: [
            tags.standard(tags.name),
            tags.typeName,
            tags.className,
            tags.macroName,
        ],
        class: 'syntax-builtin',
    },
    { tag: [tags.tagName, tags.attributeName], class: 'syntax-tag' },
    { tag: [tags.comment, tags.meta], class: 'syntax-comment' },
    { tag: [tags.invalid, tags.deleted], class: 'syntax-invalid' },
    { tag: [tags.heading, tags.strong], class: 'syntax-strong' },
    { tag: tags.emphasis, class: 'syntax-emphasis' },
    { tag: tags.link, class: 'syntax-link' },
]);

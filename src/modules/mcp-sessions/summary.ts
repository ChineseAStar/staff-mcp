import type { Tool } from '@modelcontextprotocol/server';

// Hints only: do not resolve references or expand nested schemas in a tool listing.
function typeHint(schema: unknown): string {
    if (!schema || typeof schema !== 'object' || !('type' in schema)) return 'unknown';
    const { type } = schema;
    if (Array.isArray(type) && type.every((item) => typeof item === 'string')) return type.join(' | ');
    if (typeof type !== 'string') return 'unknown';
    if (type === 'array' && 'items' in schema && schema.items && typeof schema.items === 'object') {
        if ('type' in schema.items && typeof schema.items.type === 'string') return `${schema.items.type}[]`;
    }
    return type;
}

export function toolSummary({ name, inputSchema, description }: Tool): string {
    const required = new Set(inputSchema.required);
    const properties = inputSchema.properties ?? {};
    const names = new Set([...required, ...Object.keys(properties)]);
    let signature = '';
    for (const key of names) {
        const label = /^[\w.-]+$/.test(key) ? key : JSON.stringify(key);
        const param = `${label}${required.has(key) ? '' : '?'}: ${typeHint(properties[key])}`;
        if (signature) signature += ', ';
        if (signature.length + param.length > 160) {
            signature += '…';
            break;
        }
        signature += param;
    }
    const first = description?.trim().split(/[\r\n]/, 1)[0] ?? '';
    const brief = first.length > 160 ? `${first.slice(0, 159)}…` : first;
    return `${name}(${signature})${brief ? ` — ${brief}` : ''}`;
}

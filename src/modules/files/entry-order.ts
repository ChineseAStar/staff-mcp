// Pagination and the merged tree must use the same deterministic order.
interface NamedEntry {
    name: string;
    type: string;
}

export function compareEntries(a: NamedEntry, b: NamedEntry) {
    const directoryOrder =
        Number(b.type === 'directory') - Number(a.type === 'directory');
    if (directoryOrder) return directoryOrder;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

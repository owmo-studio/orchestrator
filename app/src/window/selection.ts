export interface Selected {
    keys: ReadonlySet<string>;
    // Where a range starts, and where it was last extended to.
    anchor: string | null;
    focus: string | null;
}

export const NOTHING: Selected = {keys: new Set(), anchor: null, focus: null};

export const selectOne = (key: string): Selected => ({keys: new Set([key]), anchor: key, focus: key});

// `order` has every visible row, top to bottom.
export function selectRange(selected: Selected, key: string, order: Array<string>): Selected {
    const from = selected.anchor === null ? -1 : order.indexOf(selected.anchor);
    if (from < 0) return selectOne(key);
    const to = order.indexOf(key);
    return {...selected, keys: new Set(order.slice(Math.min(from, to), Math.max(from, to) + 1)), focus: key};
}

export function toggle(selected: Selected, key: string): Selected {
    const keys = new Set(selected.keys);
    if (!keys.delete(key)) keys.add(key);
    return {keys, anchor: key, focus: key};
}

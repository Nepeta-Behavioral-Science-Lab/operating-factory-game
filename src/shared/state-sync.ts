// Incremental factory updates. Both sides hold the same serialized baseline; the server sends
// only the JSON values that changed, plus a hash of the complete result. Any doubt falls back
// to a full snapshot, so a delta can never leave a client on a stale or partial factory.

export type PatchPath = (string | number)[];
/** [0, path, value] sets a value, [1, path] deletes an object key, [2, path, length] truncates an array. */
export type PatchOp = [0, PatchPath, unknown] | [1, PatchPath] | [2, PatchPath, number];

/** Send a delta only when it is clearly smaller than the full snapshot. */
export const DELTA_MAX_RATIO = 0.6;

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
/** JavaScript keeps array-index keys in ascending order, so adding them never changes serialization order. */
const isIndexKey = (k: string) => /^(?:0|[1-9]\d{0,8})$/.test(k);
const UNSAFE = new Set(['__proto__', 'prototype', 'constructor']);

function diffInto(a: unknown, b: unknown, path: PatchPath, ops: PatchOp[]) {
  if (a === b) return;
  if (Array.isArray(a) && Array.isArray(b)) {
    const shared = Math.min(a.length, b.length);
    // The occupancy, terrain and lock grids contain thousands of identical primitive cells.
    // Avoid allocating a path per cell when no change needs to cross the socket.
    for (let i = 0; i < shared; i++) if (a[i] !== b[i]) diffInto(a[i], b[i], [...path, i], ops);
    if (b.length < a.length) ops.push([2, path, b.length]);
    for (let i = a.length; i < b.length; i++) ops.push([0, [...path, i], b[i]]);
    return;
  }
  if (isRecord(a) && isRecord(b)) {
    const bKeys = Object.keys(b);
    // Named keys must keep the same order after patching, or the hash check would fail.
    const named = (keys: string[], other: Record<string, unknown>) => keys.filter(k => !isIndexKey(k) && Object.hasOwn(other, k));
    const aNamed = named(Object.keys(a), b);
    const bNamed = named(bKeys, a);
    const reordered = aNamed.length !== bNamed.length || aNamed.some((k, i) => k !== bNamed[i]);
    if (reordered || bKeys.some(k => (!isIndexKey(k) && !Object.hasOwn(a, k)) || UNSAFE.has(k))) {
      ops.push([0, path, b]);
      return;
    }
    for (const k of Object.keys(a)) if (!Object.hasOwn(b, k)) ops.push([1, [...path, k]]);
    for (const k of bKeys) {
      if (Object.hasOwn(a, k)) diffInto(a[k], b[k], [...path, k], ops);
      else ops.push([0, [...path, k], b[k]]);
    }
    return;
  }
  ops.push([0, path, b]);
}

/** Changes that turn JSON value `a` into `b`. An empty path replaces the whole value. */
export function diffJson(a: unknown, b: unknown): PatchOp[] {
  const ops: PatchOp[] = [];
  diffInto(a, b, [], ops);
  return ops;
}

/** Applies ops in place and returns the result. Throws on a path that does not exist. */
export function applyPatch(root: unknown, ops: PatchOp[]): unknown {
  for (const op of ops) {
    const path = op[1];
    if (!Array.isArray(path)) throw new Error('Invalid patch.');
    if (!path.length) {
      if (op[0] !== 0) throw new Error('Invalid patch.');
      root = op[2];
      continue;
    }
    let target: unknown = root;
    for (const key of path.slice(0, -1)) {
      if (typeof key === 'string' && UNSAFE.has(key)) throw new Error('Invalid patch.');
      if (!target || typeof target !== 'object' || !Object.hasOwn(target, key)) throw new Error('Invalid patch.');
      target = (target as Record<string | number, unknown>)[key];
    }
    const last = path[path.length - 1];
    if (!target || typeof target !== 'object' || (typeof last === 'string' && UNSAFE.has(last))) throw new Error('Invalid patch.');
    const container = target as Record<string | number, unknown>;
    if (op[0] === 0) container[last] = op[2];
    else if (op[0] === 1) delete container[last];
    else if (op[0] === 2 && Array.isArray(container[last]) && Number.isInteger(op[2]) && op[2] >= 0) (container[last] as unknown[]).length = op[2];
    else throw new Error('Invalid patch.');
  }
  return root;
}

/** FNV-1a over UTF-16 code units, with the length, to confirm a patched baseline. */
export function hashText(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${s.length.toString(36)}.${(h >>> 0).toString(36)}`;
}

/** Applies a delta to a serialized baseline. Null means the caller needs a full snapshot. */
export function patchSerialized(baseline: string, ops: PatchOp[], hash: string): string | null {
  try {
    const next = JSON.stringify(applyPatch(JSON.parse(baseline), ops));
    return hashText(next) === hash ? next : null;
  } catch {
    return null;
  }
}

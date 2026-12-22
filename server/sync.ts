// Per-socket factory baselines for incremental snapshots. Memory only: after a Worker restart,
// hibernation, reconnect or round change, a socket has no baseline and gets a full snapshot.

import type { ServerMsg } from '../src/shared/protocol';
import { DELTA_MAX_RATIO, diffJson, hashText } from '../src/shared/state-sync';

interface Baseline { factory: string; rev: number; json: string }
interface Revision { rev: number; json: string; hash?: string }

/** Shares serialization and deltas among the sockets of one burst. */
export type SyncBatch = Map<string, string>;

/** Decoded factories kept for the next diff. Bounded so large rooms retain only a subset. */
export const PARSED_CACHE_LIMIT = 64;

export class SnapshotSync {
  /** Revisions never repeat within one instance, even across rounds. */
  private nextRev = 1;
  private latest = new Map<string, Revision>();
  private sockets = new WeakMap<object, Baseline>();
  /** One decoded revision per factory, in order of insertion.
   *  Read only: diffJson never mutates its inputs, so a cached value always equals JSON.parse(json). */
  private parsed = new Map<string, { rev: number; value: unknown }>();

  /** Round changes and restored checkpoints invalidate every baseline. */
  reset() {
    this.latest.clear();
    this.parsed.clear();
    this.sockets = new WeakMap();
  }

  /** A client reported a mismatch, or reconnected: its next update is a full snapshot. */
  forget(socket: object) {
    this.sockets.delete(socket);
  }

  private revision(factory: string, json: string): Revision {
    const known = this.latest.get(factory);
    if (known && known.json === json) return known;
    const entry: Revision = { rev: this.nextRev++, json };
    this.latest.set(factory, entry);
    return entry;
  }

  /** The decoded value of a revision, reusing the copy decoded when it was last the target of a diff. */
  private decode(factory: string, rev: number, json: string, keep: boolean): unknown {
    const hit = this.parsed.get(factory);
    if (hit?.rev === rev) return hit.value;
    const value = JSON.parse(json);
    if (keep) {
      this.parsed.delete(factory);
      this.parsed.set(factory, { rev, value });
      if (this.parsed.size > PARSED_CACHE_LIMIT) this.parsed.delete(this.parsed.keys().next().value!);
    }
    return value;
  }

  /**
   * The message that brings this socket to `json`. Sockets that did not negotiate
   * deltas receive exactly the legacy snapshot. Shared work is cached in `batch`.
   */
  message(socket: object, factory: string, json: string, serverTime: number, negotiated: boolean, batch?: SyncBatch): string {
    if (!negotiated) {
      const key = `l\u0000${factory}`;
      return batch?.get(key) ?? cache(batch, key, JSON.stringify({ t: 'snapshot', state: json, serverTime } satisfies ServerMsg));
    }
    const next = this.revision(factory, json);
    const base = this.sockets.get(socket);
    this.sockets.set(socket, { factory, rev: next.rev, json });
    if (base?.factory === factory) {
      const key = `d\u0000${factory}\u0000${base.rev}\u0000${next.rev}`;
      const cached = batch?.get(key);
      if (cached !== undefined) {
        if (cached) return cached;
      } else {
        // The previous target is normally every teammate's baseline, so each revision is decoded once.
        const ops = base.rev === next.rev || base.json === json ? []
          : diffJson(this.decode(factory, base.rev, base.json, false), this.decode(factory, next.rev, json, true));
        next.hash ??= hashText(json);
        const delta = JSON.stringify({ t: 'delta', base: base.rev, rev: next.rev, ops, hash: next.hash, serverTime } satisfies ServerMsg);
        // An empty string records that the full snapshot is smaller for this baseline.
        if (delta.length <= json.length * DELTA_MAX_RATIO) return cache(batch, key, delta);
        batch?.set(key, '');
      }
    }
    const key = `f\u0000${factory}\u0000${next.rev}`;
    return batch?.get(key) ?? cache(batch, key, JSON.stringify({ t: 'snapshot', state: json, serverTime, rev: next.rev } satisfies ServerMsg));
  }
}

function cache(batch: SyncBatch | undefined, key: string, value: string) {
  batch?.set(key, value);
  return value;
}

// Client side of incremental factory updates, plus the connection status shown to players.
// No DOM access, so it can be tested directly.

import type { LateKind, ServerMsg } from '../shared/protocol';
import { patchSerialized } from '../shared/state-sync';

type StateMsg = Extract<ServerMsg, { t: 'snapshot' | 'delta' }>;

/** The last authoritative factory, exactly as serialized by the server. */
export class SyncBaseline {
  rev?: number;
  private json?: string;

  clear() {
    this.rev = this.json = undefined;
  }

  /** The serialized factory to apply, or null when a full snapshot is required. */
  receive(m: StateMsg): string | null {
    if (m.t === 'snapshot') {
      if (typeof m.rev === 'number') {
        this.rev = m.rev;
        this.json = m.state;
      } else this.clear();
      return m.state;
    }
    if (this.json === undefined || this.rev !== m.base || !Array.isArray(m.ops)) {
      this.clear();
      return null;
    }
    const next = m.ops.length === 0 && m.base === m.rev ? this.json : patchSerialized(this.json, m.ops, m.hash);
    if (next === null) {
      this.clear();
      return null;
    }
    this.rev = m.rev;
    this.json = next;
    return next;
  }
}

/** Smoothed round-trip time from pings and action acknowledgements. */
export class LatencyMeter {
  ms?: number;
  private started = new Map<number, number>();

  /** Starts a sample. Old unanswered samples are dropped. */
  begin(key: number, now: number) {
    if (this.started.size > 64) this.started.clear();
    this.started.set(key, now);
  }

  end(key: number, now: number) {
    const t0 = this.started.get(key);
    this.started.delete(key);
    if (t0 === undefined || now < t0) return;
    const rtt = now - t0;
    this.ms = this.ms === undefined ? rtt : Math.round(this.ms * 0.7 + rtt * 0.3);
  }

  /** A new connection measures afresh. */
  reset() {
    this.started.clear();
    this.ms = undefined;
  }
}

export type SyncPhase = 'offline' | 'syncing' | 'pending' | 'synced';

export function syncPhase(open: boolean, ready: boolean, pending: number, awaitingSync: boolean): SyncPhase {
  if (!open) return 'offline';
  if (!ready || awaitingSync) return 'syncing';
  return pending > 0 ? 'pending' : 'synced';
}

/** One status line; `t` is the interface translator. `held` of the `pending` edits wait on this device
 * for an earlier placement and have not been sent yet. */
export function syncStatusText(t: (key: string) => string, phase: SyncPhase, pending: number, latencyMs?: number, held = 0): string {
  if (phase === 'offline') return '';
  let state = phase === 'pending' ? t('syncPending').replace('{n}', String(pending)) : t(phase === 'syncing' ? 'syncing' : 'syncUpToDate');
  if (phase === 'pending' && held > 0) state += ` (${t('syncHeld').replace('{n}', String(Math.min(held, pending)))})`;
  return latencyMs === undefined ? state : `${state} · ${t('syncLatency')} ${latencyMs} ms`;
}

/** An unacknowledged command: the predicted tick, and whether it was sent as a preparation edit. */
export interface SentEdit { tick: number; preparing: boolean }

// Older servers omit `late`. These refusals can only mean the command reached the server after a deadline.
// The automated-production text must match AUTOMATED_ERROR in server/room-core.ts.
const LATE_ERRORS: Record<string, LateKind> = {
  'Preparation has ended. Check your layout before continuing.': 'preparation',
  'Production is automated. Edits are only allowed during preparation.': 'preparation',
  'Time is up.': 'end',
};

export function lateKind(ack: { ok: boolean; error?: string; late?: LateKind }): LateKind | undefined {
  if (ack.ok) return undefined;
  return ack.late === 'preparation' || ack.late === 'end' ? ack.late : ack.error ? LATE_ERRORS[ack.error] : undefined;
}

/**
 * Outcomes of this round's edits as the server reported them. Counts only; the server's
 * factory is always what the student sees. Nothing is counted as accepted without an ok ack.
 */
export interface EditLedger {
  /** Preparation edits the server accepted. */
  prepConfirmed: number;
  /** Preparation edits refused for another reason. Each refusal was also shown when it arrived. */
  prepRefused: number;
  /** Refused because the server received them after preparation closed. */
  latePrep: number;
  /** Refused because the server received them after time ran out. */
  lateEnd: number;
  /** Sent, then the connection closed before a reply. Only the server's factory shows whether they were saved. */
  uncertain: number;
  /** Queued on this device and never sent, so never applied. */
  discarded: number;
}

export const newLedger = (): EditLedger => ({ prepConfirmed: 0, prepRefused: 0, latePrep: 0, lateEnd: 0, uncertain: 0, discarded: 0 });

export function recordAck(ledger: EditLedger, edit: SentEdit | undefined, ack: { ok: boolean; error?: string; late?: LateKind }) {
  if (ack.ok) {
    if (edit?.preparing) ledger.prepConfirmed++;
    // A newer confirmed edit means the student is working from the server's factory again.
    ledger.uncertain = ledger.discarded = 0;
    return;
  }
  const late = lateKind(ack);
  if (late === 'preparation') ledger.latePrep++;
  else if (late === 'end') ledger.lateEnd++;
  else if (edit?.preparing) ledger.prepRefused++;
}

/** The connection closed: in-flight edits are uncertain; queued edits were never sent. */
export function recordDisconnect(ledger: EditLedger, inFlight: number, queued: number) {
  ledger.uncertain += inFlight;
  ledger.discarded += queued;
}

/** Warn about unconfirmed preparation edits during the last 30 s before production. */
export const CUTOFF_WARN_MS = 30_000;
/** Keep the preparation outcome visible for the first two minutes of production. */
export const PREP_SUMMARY_MS = 120_000;

export interface EditNoticeInput {
  open: boolean;
  /** Unacknowledged preparation edits, sent or queued. */
  prepPending: number;
  ledger: EditLedger;
  /** Server-clock ms until production starts; positive during preparation, negative afterwards. Undefined without preparation. */
  toProduction?: number;
  /** Production time is over on the server clock, or the round ended. */
  timeUp: boolean;
}

export interface SyncNotice { level: 'warn' | 'info'; key: string; text: string }

/** Extra status lines around deadlines and reconnects. Never states that an unconfirmed edit was applied. */
export function syncNotices(t: (key: string) => string, v: EditNoticeInput): SyncNotice[] {
  const out: SyncNotice[] = [];
  const say = (level: SyncNotice['level'], key: string, values: Record<string, number>) =>
    out.push({ level, key, text: Object.entries(values).reduce((s, [k, n]) => s.replaceAll(`{${k}}`, String(n)), t(key)) });
  const { ledger: l, prepPending, toProduction } = v;
  const preparing = toProduction !== undefined && toProduction > 0;
  const sinceStart = toProduction === undefined ? undefined : -toProduction;
  if (preparing) {
    if (l.prepConfirmed || prepPending) say('info', 'prepEditsStatus', { c: l.prepConfirmed, p: prepPending });
    if (prepPending && toProduction <= CUTOFF_WARN_MS) say('warn', 'prepCutoffPending', { n: prepPending });
  } else if (prepPending && !v.timeUp && v.open) {
    // The local clock passed the cutoff before the server answered. The server decides by receipt time.
    say('warn', 'prepAwaitingDecision', { n: prepPending });
  }
  if (sinceStart !== undefined && sinceStart >= 0 && sinceStart < PREP_SUMMARY_MS && !v.timeUp) {
    if (l.prepConfirmed || l.prepRefused) say('info', 'prepClosedSummary', { c: l.prepConfirmed });
    if (l.latePrep) say('warn', 'latePrepEdits', { n: l.latePrep });
  }
  if (v.timeUp && l.lateEnd) say('warn', 'lateEndEdits', { n: l.lateEnd });
  if (l.uncertain) say('warn', v.open ? 'uncertainAfterReconnect' : 'uncertainOffline', { n: l.uncertain });
  if (l.discarded) say('info', 'discardedEdits', { n: l.discarded });
  return out;
}

// Instructor management for formal and tournament competitions: format checks,
// a bounded audit trail and re-viewable snapshots of completed or voided rounds.
// Classroom competitions use the same journal for void/restart, but never hold results.
import { COMPETITION_FORMATS, type BoardRow, type CompetitionFormat, type RoomInfo } from '../src/shared/protocol';

export type FormalFormat = NonNullable<RoomInfo['competitionFormat']>;

/** Validate the requested format against the series length. */
export function competitionFormatError(format: unknown, rounds: unknown): string | null {
  if (format === undefined || format === 'classroom') return null;
  if (!(COMPETITION_FORMATS as readonly unknown[]).includes(format)) return 'Unknown competition format.';
  if (format === 'tournament' && rounds !== 3 && rounds !== 5) return 'A tournament is a series of 3 or 5 rounds.';
  return null;
}

/** Only formal formats are stored. Classroom keeps the original metadata. */
export const formalFormat = (format?: CompetitionFormat): FormalFormat | undefined =>
  format === 'formal' || format === 'tournament' ? format : undefined;

export type AuditAction = 'start' | 'pause' | 'resume' | 'end' | 'void' | 'release' | 'next' | 'cancel';
/** `attempt` is the monotonic replay token and identifies an archive record. `roundAttempt` is the
 *  attempt shown to people, counted from 0 within the round. Older records lack it and show the token. */
export interface AuditEntry { at: number; action: AuditAction; round: number; attempt: number; roundAttempt?: number; detail?: string }
/** One-based attempt number for instructors. */
export const shownAttempt = (r: { attempt: number; roundAttempt?: number }) => (r.roundAttempt ?? r.attempt) + 1;

export interface SnapshotRow { rank: number; name: string; netWorth: number; score?: number | null; points?: number }
export interface RoundRecord {
  n: number;
  round: number;
  attempt: number;
  roundAttempt?: number;
  seed: number;
  startedAt: number;
  endedAt: number;
  outcome: 'completed' | 'voided';
  released?: boolean;
  factories: number;
  /** Leading rows for a quick dashboard view. The stored CSV holds every factory. */
  top: SnapshotRow[];
  detail?: string;
  /** The CSV could not be built or stored. The record itself is kept. */
  csvMissing?: boolean;
}

/** A history write that failed. Shown to the instructor so no gap is silent. */
export interface ArchiveIssue { at: number; action: AuditAction; round: number; attempt: number; roundAttempt?: number; part: 'snapshot' | 'journal' }

export interface Journal { next: number; history: RoundRecord[]; audit: AuditEntry[]; issues?: ArchiveIssue[] }

export const MAX_AUDIT = 200;
export const MAX_HISTORY = 20;
/** UTF-8 bytes, well below the Durable Object value limit even for multibyte names. */
export const MAX_SNAPSHOT_CSV = 1_500_000;
const MAX_ISSUES = 20;
const TOP_ROWS = 10;
const FAILED_KEY = 'journal:failed';
/** These happen at most once per round attempt, so a retried command must not repeat them. */
const ONCE: readonly AuditAction[] = ['start', 'end', 'void', 'release', 'next', 'cancel'];

/** The sync KV API shared by Room and Campaign Durable Objects. */
export interface JournalStore {
  get<T>(key: string): T | undefined;
  put(key: string, value: unknown): void;
  delete?(key: string): unknown;
}

export function readJournal(kv: JournalStore): Journal {
  const saved = kv.get<Journal>('journal');
  const journal: Journal = saved ? { next: saved.next ?? 1, history: saved.history ?? [], audit: saved.audit ?? [] } : { next: 1, history: [], audit: [] };
  // Failures recorded while the journal itself could not be written.
  const issues = [...(saved?.issues ?? [])];
  for (const f of kv.get<ArchiveIssue[]>(FAILED_KEY) ?? []) {
    if (!issues.some(i => i.at === f.at && i.action === f.action && i.part === f.part)) issues.push(f);
  }
  if (issues.length) journal.issues = issues.slice(-MAX_ISSUES);
  return journal;
}

/** Remember a failed write in a small separate key. Never throws. */
export function noteArchiveFailure(kv: JournalStore, issue: ArchiveIssue, journal?: Journal) {
  if (journal) journal.issues = [...(journal.issues ?? []), issue].slice(-MAX_ISSUES);
  try {
    const failed = kv.get<ArchiveIssue[]>(FAILED_KEY) ?? [];
    kv.put(FAILED_KEY, [...failed, issue].slice(-MAX_ISSUES));
  } catch { /* Storage is unavailable. The in-memory journal still shows the warning. */ }
}

/** Sent to the instructor when a history write fails. Translated on the client. */
export const ARCHIVE_ERROR = 'The round history could not be fully saved. Download the results now.';

const utf8 = new TextEncoder();

/** Truncate CSV text to whole records within maxBytes of UTF-8, with a marker line. */
export function boundCsv(text: string, maxBytes = MAX_SNAPSHOT_CSV): string {
  if (utf8.encode(text).length <= maxBytes) return text;
  // Split on line breaks outside quoted fields so a record is never cut in half.
  const records: string[] = [];
  let start = 0, quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') quoted = !quoted;
    else if (c === '\n' && !quoted) { records.push(text.slice(start, i + 1)); start = i + 1; }
  }
  if (start < text.length) records.push(text.slice(start));
  const marker = (kept: number) => `# truncated: ${kept} of ${records.length} lines kept\n`;
  const budget = maxBytes - utf8.encode(marker(records.length)).length;
  let used = 0, kept = 0;
  for (const r of records) {
    const size = utf8.encode(r).length;
    if (used + size > budget) break;
    used += size;
    kept++;
  }
  let out = records.slice(0, kept).join('');
  if (out && !out.endsWith('\n')) out += '\n';
  return out + marker(kept);
}

export interface RecordEvent { at: number; action: AuditAction; round: number; attempt: number; roundAttempt?: number; detail?: string }
export type SnapshotBuilder = () => { record: Omit<RoundRecord, 'n' | 'round' | 'attempt' | 'roundAttempt' | 'detail'>; csv: string };

/**
 * Append an audit entry and an optional round snapshot, then persist the journal.
 * Idempotent for once-per-attempt actions. A failed write is never silent: it is
 * kept as an issue for the instructor. Returns false if anything was not stored.
 */
export function recordEvent(kv: JournalStore, journal: Journal, event: RecordEvent, snapshot?: SnapshotBuilder): boolean {
  const { at, action, round, attempt, roundAttempt, detail } = event;
  // Identity and idempotency use the token. The visible number is only stored for display.
  const shown = roundAttempt === undefined ? {} : { roundAttempt };
  const issue = (part: ArchiveIssue['part']): ArchiveIssue => ({ at, action, round, attempt, ...shown, part });
  let ok = true;
  const repeat = ONCE.includes(action) && journal.audit.some(e => e.action === action && e.round === round && e.attempt === attempt);
  let snapped = false;
  if (snapshot) {
    let built: ReturnType<SnapshotBuilder> | undefined;
    try { built = snapshot(); } catch { ok = false; noteArchiveFailure(kv, issue('snapshot'), journal); }
    if (built && !journal.history.some(r => r.round === round && r.attempt === attempt && r.outcome === built!.record.outcome)) {
      addSnapshot(kv, journal, { ...built.record, round, attempt, ...shown, ...(detail && { detail }) }, built.csv);
      snapped = true;
      if (journal.history.at(-1)?.csvMissing) { ok = false; noteArchiveFailure(kv, issue('snapshot'), journal); }
    }
  }
  if (repeat && !snapped && ok) return true;
  if (action === 'release') markReleased(journal, round, attempt);
  if (!repeat) appendAudit(journal, { at, action, round, attempt, ...shown, ...(detail && { detail }) });
  try {
    kv.put('journal', journal);
  } catch {
    noteArchiveFailure(kv, issue('journal'), journal);
    return false;
  }
  return ok;
}

/** A free-text reason typed by the instructor, kept short and single-line. */
export function cleanReason(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  // Count code points so an emoji or CJK extension character is never split.
  const s = Array.from(raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 120).join('').trim();
  return s || undefined;
}

export function appendAudit(journal: Journal, entry: AuditEntry) {
  journal.audit.push(entry);
  if (journal.audit.length > MAX_AUDIT) journal.audit.splice(0, journal.audit.length - MAX_AUDIT);
}

export function snapshotTop(rows: BoardRow[]): SnapshotRow[] {
  return rows.slice(0, TOP_ROWS).map(r => ({
    rank: r.rank, name: r.teamNo === undefined ? r.name : `Team ${r.teamNo}`, netWorth: r.netWorth,
    ...(r.score !== undefined && { score: r.score }),
    ...(r.series && { points: r.series.points }),
  }));
}

/** Add a record and its CSV. Evicts the oldest snapshots beyond MAX_HISTORY. */
export function addSnapshot(kv: JournalStore, journal: Journal, record: Omit<RoundRecord, 'n'>, csv: string): RoundRecord {
  const full: RoundRecord = { n: journal.next++, ...record };
  journal.history.push(full);
  const header = `# ${full.outcome === 'voided' ? 'VOIDED' : 'Completed'} round ${full.round}, attempt ${shownAttempt(full)}, seed ${full.seed}, ended ${new Date(full.endedAt || Date.now()).toISOString()}${full.detail ? ', reason: ' + full.detail.replace(/[\r\n]+/g, ' ').replace(/"/g, "'") : ''}\n`;
  try {
    kv.put(`history:${full.n}`, boundCsv(header + csv));
  } catch {
    full.csvMissing = true;
  }
  while (journal.history.length > MAX_HISTORY) {
    const old = journal.history.shift()!;
    kv.delete?.(`history:${old.n}`);
  }
  return full;
}

export function markReleased(journal: Journal, round: number, attempt: number) {
  for (const r of journal.history) if (r.round === round && r.attempt === attempt && r.outcome === 'completed') r.released = true;
}

export function auditCsv(code: string, entries: AuditEntry[]): string {
  const esc = (v: string) => {
    let s = v;
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = entries.map(e => [new Date(e.at).toISOString(), e.action, e.round, shownAttempt(e), esc(e.detail ?? '')].join(','));
  return [`# Audit trail (${code})`, 'time_utc,action,round,attempt,detail', ...lines].join('\n') + '\n';
}

/** Host-only response for the history and audit routes. */
export function journalView(journal: Journal): { history: RoundRecord[]; audit: AuditEntry[]; issues?: ArchiveIssue[] } {
  return { history: journal.history, audit: journal.audit.slice(-100), ...(journal.issues?.length && { issues: journal.issues }) };
}

export function journalCsv(kv: JournalStore, journal: Journal, code: string, n: string | null): Response {
  const csvHeaders = (name: string) => ({
    'content-type': 'text/csv; charset=utf-8', 'cache-control': 'no-store',
    'content-disposition': `attachment; filename="${name}-${code}.csv"`,
  });
  if (n === 'audit') return new Response(auditCsv(code, journal.audit), { headers: csvHeaders('audit') });
  const record = journal.history.find(r => String(r.n) === n);
  const csv = record && !record.csvMissing && kv.get<string>(`history:${record.n}`);
  if (record?.csvMissing) return Response.json({ error: 'This snapshot could not be saved.' }, { status: 410, headers: { 'cache-control': 'no-store' } });
  if (!csv) return Response.json({ error: 'Snapshot not found.' }, { status: 404, headers: { 'cache-control': 'no-store' } });
  return new Response(csv, { headers: csvHeaders(`round-${record.round}-${record.outcome}-${record.n}`) });
}

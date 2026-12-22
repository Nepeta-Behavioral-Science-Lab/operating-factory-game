import { describe, expect, it } from 'vitest';
import {
  boundCsv, cleanReason, journalCsv, journalView, readJournal, recordEvent, type JournalStore, type SnapshotBuilder,
} from '../server/governance';

function store(fail: (key: string) => boolean = () => false) {
  const map = new Map<string, unknown>();
  const kv: JournalStore & { map: Map<string, unknown> } = {
    map,
    get: <T>(k: string) => structuredClone(map.get(k)) as T | undefined,
    put: (k, v) => { if (fail(k)) throw new Error('storage'); map.set(k, structuredClone(v)); },
    delete: k => map.delete(k),
  };
  return kv;
}

const snap = (outcome: 'completed' | 'voided', csv = 'rank,name\n1,A\n'): SnapshotBuilder => () => ({
  record: { seed: 7, startedAt: 1, endedAt: 2, outcome, factories: 1, top: [] }, csv,
});
const ev = (action: Parameters<typeof recordEvent>[2]['action'], round = 1, attempt = 0, detail?: string) =>
  ({ at: 1000, action, round, attempt, ...(detail && { detail }) });
const bytes = (s: string) => new TextEncoder().encode(s).length;

describe('round history archive', () => {
  it('truncates at whole records within the UTF-8 byte budget', () => {
    const rows = Array.from({ length: 400 }, (_, i) => `${i + 1},"工廠 ${i}, 第一組 ""甲""\n續行",😀😀\n`).join('');
    const text = 'rank,name,note\n' + rows;
    const out = boundCsv(text, 4000);
    expect(bytes(out)).toBeLessThanOrEqual(4000);
    expect(out).toMatch(/# truncated: \d+ of 401 lines kept\n$/);
    const body = out.slice(0, out.lastIndexOf('# truncated'));
    expect((body.match(/"/g) ?? []).length % 2).toBe(0); // no field is cut mid-quote
    expect(body.endsWith('😀😀\n')).toBe(true);
    expect(body).not.toContain('�');
    expect(boundCsv('a,b\n1,2\n', 4000)).toBe('a,b\n1,2\n');
  });

  it('keeps reasons whole on code points', () => {
    const r = cleanReason('😀'.repeat(200))!;
    expect(Array.from(r)).toHaveLength(120);
    expect(r).not.toMatch(/[\uD800-\uDBFF]$/);
    expect(cleanReason('  網路\n中斷  ')).toBe('網路 中斷');
  });

  it('does not repeat once-per-attempt entries or snapshots on retried commands', () => {
    const kv = store();
    const j = readJournal(kv);
    expect(recordEvent(kv, j, ev('start'))).toBe(true);
    expect(recordEvent(kv, j, ev('end', 1, 0, 'Ended by the instructor'))).toBe(true);
    expect(recordEvent(kv, j, ev('end', 1, 0, 'Results recorded'), snap('completed'))).toBe(true);
    expect(recordEvent(kv, j, ev('end'), snap('completed'))).toBe(true);
    expect(recordEvent(kv, j, ev('release'))).toBe(true);
    expect(recordEvent(kv, j, ev('release'))).toBe(true);
    expect(recordEvent(kv, j, ev('pause'))).toBe(true);
    expect(recordEvent(kv, j, ev('pause'))).toBe(true);
    const saved = readJournal(kv);
    expect(saved.audit.map(a => a.action)).toEqual(['start', 'end', 'release', 'pause', 'pause']);
    expect(saved.audit[1].detail).toBe('Ended by the instructor');
    expect(saved.history).toHaveLength(1);
    expect(saved.history[0]).toMatchObject({ round: 1, attempt: 0, outcome: 'completed', released: true });
    // A voided attempt and its replay are separate records.
    recordEvent(kv, j, ev('void', 2, 0, '網路中斷'), snap('voided'));
    recordEvent(kv, j, ev('end', 2, 1), snap('completed'));
    expect(readJournal(kv).history.map(r => `${r.round}.${r.attempt}.${r.outcome}`)).toEqual(['1.0.completed', '2.0.voided', '2.1.completed']);
  });

  it('reports a failed snapshot instead of dropping it silently', async () => {
    const kv = store(k => k.startsWith('history:'));
    const j = readJournal(kv);
    expect(recordEvent(kv, j, ev('end'), snap('completed'))).toBe(false);
    const saved = readJournal(kv);
    expect(saved.history[0].csvMissing).toBe(true);
    expect(journalView(saved).issues).toEqual([expect.objectContaining({ action: 'end', part: 'snapshot' })]);
    const res = journalCsv(kv, saved, 'ABC', String(saved.history[0].n));
    expect(res.status).toBe(410);
    // A builder error is also visible, and the audit entry is kept.
    const kv2 = store();
    const j2 = readJournal(kv2);
    expect(recordEvent(kv2, j2, ev('end'), () => { throw new Error('board'); })).toBe(false);
    expect(readJournal(kv2)).toMatchObject({ audit: [{ action: 'end' }], issues: [{ part: 'snapshot' }] });
  });

  it('keeps a warning that survives a restart when the journal write fails', () => {
    const kv = store(k => k === 'journal');
    const j = readJournal(kv);
    expect(recordEvent(kv, j, ev('void', 1, 0), snap('voided'))).toBe(false);
    expect(j.issues).toHaveLength(1);
    const reloaded = readJournal(kv); // as after a Durable Object restart
    expect(reloaded.history).toEqual([]);
    expect(journalView(reloaded).issues).toEqual([expect.objectContaining({ action: 'void', part: 'journal' })]);
  });

  it('stores a large multibyte snapshot below the byte limit and serves it', async () => {
    const kv = store();
    const j = readJournal(kv);
    const big = 'rank,name\n' + Array.from({ length: 200_000 }, (_, i) => `${i},學生名字甲乙丙\n`).join('');
    expect(bytes(big)).toBeGreaterThan(1_500_000);
    expect(recordEvent(kv, j, ev('end'), snap('completed', big))).toBe(true);
    const text = await journalCsv(kv, j, 'ABC', '1').text();
    expect(bytes(text)).toBeLessThanOrEqual(1_500_000);
    expect(text.startsWith('# Completed round 1, attempt 1')).toBe(true);
    expect(text).toMatch(/\d+,學生名字甲乙丙\n# truncated: \d+ of \d+ lines kept\n$/);
  });

  it('reads journals saved before issues existed', () => {
    const kv = store();
    kv.put('journal', { next: 3, history: [{ n: 2, round: 1, attempt: 0, seed: 1, startedAt: 1, endedAt: 2, outcome: 'completed', factories: 0, top: [] }], audit: [] });
    const j = readJournal(kv);
    expect(j.issues).toBeUndefined();
    expect(journalView(j)).not.toHaveProperty('issues');
    recordEvent(kv, j, ev('end', 2), snap('completed'));
    expect(readJournal(kv).history.map(r => r.n)).toEqual([2, 3]);
  });
});

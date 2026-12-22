import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RoomCore, type RoomMeta } from '../server/room-core';
import { auditCsv, readJournal, recordEvent, type JournalStore } from '../server/governance';
import { FINAL_PENDING_ERROR, UNPLAYED_APPROVAL_ERROR, visibleAttempt, type RoomInfo } from '../src/shared/protocol';
import { formatBrief, hostControls } from '../src/client/competition-format';
import { pendingFinal } from '../src/client/campaign-dashboard';
import { errorText, setLang } from '../src/client/i18n';

const meta = (extra: Partial<RoomMeta> = {}): RoomMeta => ({
  code: 'FORM23', title: 'Formal', hostKey: 'k', mapId: 'starter-workshop', durationSec: 600,
  status: 'lobby', createdAt: 1000, startedAt: 0, endedAt: 0, seed: 7, competitionFormat: 'formal', ...extra,
});

function room(extra: Partial<RoomMeta> = {}) {
  const core = new RoomCore(meta(extra));
  const joined = core.join('Student', 1000);
  if (!joined.ok) throw Error(joined.error);
  return core;
}

const ended = { code: 'FORM23', title: 'Formal', status: 'ended', competitionFormat: 'formal', resultsHeld: true } as RoomInfo;

beforeEach(() => vi.stubGlobal('document', { documentElement: {} }));
afterEach(() => { setLang('en'); vi.unstubAllGlobals(); });

describe('approval of unplayed formal rounds', () => {
  it('refuses approval when production never ran, but allows void-and-replay and cancellation', () => {
    const core = room({ preparationSec: 60 });
    expect(core.start(2000)).toBeNull();
    core.end(30_000); // during preparation
    expect(core.unplayedRound).toBe(true);
    expect(core.resultsHeld).toBe(true);
    expect(core.releaseResults()).toBe(UNPLAYED_APPROVAL_ERROR);
    expect(core.meta.resultsReleased).toBeUndefined();
    expect(core.endedCancelError()).toBeNull();
    expect(core.restartRound(40_000)).toBeNull();
    expect(core.meta.attempt).toBe(1);
  });

  it('approves a round with elapsed production and keeps classroom rules unchanged', () => {
    const played = room();
    played.start(2000);
    played.end(4000);
    expect(played.unplayedRound).toBe(false);
    expect(played.releaseResults()).toBeNull();
    const classroom = room({ competitionFormat: undefined, preparationSec: 60 });
    classroom.start(2000);
    classroom.end(3000);
    expect(classroom.unplayedRound).toBe(true);
    expect(classroom.resultsHeld).toBe(false);
    expect(classroom.releaseResults()).toBe('Classroom results are released automatically.');
  });

  it('disables the approval button and explains why, in English and Traditional Chinese', () => {
    const playable = hostControls(ended, true, false, false);
    expect(playable).toMatch(/<button data-command="release" class="primary" >/);
    expect(playable).not.toContain('data-unplayed-approval');
    for (const lang of ['en', 'zh'] as const) {
      setLang(lang);
      const html = hostControls(ended, false, false, true);
      expect(html).toMatch(/data-menu="host-release" class="primary" disabled/);
      expect(html).toContain('data-unplayed-approval');
      expect(html).toContain(lang === 'en' ? 'cannot be approved' : '無法確認成績');
      // Void-and-replay stays available.
      expect(html).toMatch(/data-menu="host-restart" class="danger" >/);
    }
    // Classroom rounds never show approval.
    expect(hostControls({ ...ended, competitionFormat: undefined, resultsHeld: undefined }, true, false, true)).not.toContain('release');
  });

  it('translates the server refusals', () => {
    setLang('zh');
    expect(errorText(UNPLAYED_APPROVAL_ERROR)).toBe('本回合未進行生產，無法確認成績。請作廢並重賽，或取消競賽。');
    expect(errorText(FINAL_PENDING_ERROR)).toMatch(/最終成績尚未送達所有房間/);
  });
});

describe('campaign final delivery status', () => {
  it('reports rooms still waiting for a released final, but not intentionally held results', () => {
    const health = { pendingFinal: 2 } as never;
    const released = { ...ended, resultsHeld: undefined };
    expect(pendingFinal({ room: released, final: true, health })).toBe(2);
    expect(pendingFinal({ room: ended, final: true, health })).toBe(0);
    expect(pendingFinal({ room: released, final: false, health })).toBe(0);
    expect(pendingFinal({ room: released, final: true })).toBe(0);
  });
});

describe('visible attempt numbers', () => {
  it('restarts the shown attempt each round while the replay token keeps increasing', () => {
    const core = room({ rounds: 3, competitionFormat: 'tournament' });
    core.start(2000);
    expect(core.restartRound(3000)).toBeNull();
    expect(core.info(false)).toMatchObject({ attempt: 1, roundAttempt: 1 });
    core.end(6000);
    expect(core.releaseResults()).toBeNull();
    expect(core.nextRound(7000, 1)).toBeNull();
    expect(core.info(false)).toMatchObject({ round: 2, attempt: 1, roundAttempt: 0 });
    expect(core.restartRound(8000)).toBeNull();
    expect(core.info(false)).toMatchObject({ round: 2, attempt: 2, roundAttempt: 1 });
    // Without a replay nothing new is stored or sent.
    const plain = room({ rounds: 3, competitionFormat: undefined });
    plain.start(2000);
    plain.end(6000);
    expect(plain.nextRound(7000, 1)).toBeNull();
    expect(plain.meta.attemptBase).toBeUndefined();
    expect(plain.info(false)).not.toHaveProperty('roundAttempt');
  });

  it('labels students and instructors with the round attempt, falling back for older servers', () => {
    expect(formatBrief({ attempt: 1, roundAttempt: 0 })).not.toContain('Attempt');
    expect(formatBrief({ attempt: 3, roundAttempt: 1 })).toContain('Attempt 2.');
    expect(formatBrief({ attempt: 2 })).toContain('Attempt 3.');
    setLang('zh');
    expect(formatBrief({ attempt: 3, roundAttempt: 1 })).toContain('第 2 次比賽。');
    expect(visibleAttempt(null)).toBe(0);
  });

  it('keeps archive identity on the token and shows the round attempt in history and the audit CSV', () => {
    const data = new Map<string, unknown>();
    const kv: JournalStore = { get: <T>(k: string) => structuredClone(data.get(k)) as T, put: (k, v) => void data.set(k, structuredClone(v)), delete: k => data.delete(k) };
    const snapshot = () => ({ record: { seed: 1, startedAt: 1, endedAt: 2, outcome: 'completed' as const, factories: 0, top: [] }, csv: 'rank\n' });
    const journal = readJournal(kv);
    recordEvent(kv, journal, { at: 1, action: 'end', round: 2, attempt: 1, roundAttempt: 0 }, snapshot);
    // A retried end of the same token is not repeated, whatever the display number.
    recordEvent(kv, journal, { at: 2, action: 'end', round: 2, attempt: 1, roundAttempt: 0 }, snapshot);
    recordEvent(kv, journal, { at: 3, action: 'release', round: 2, attempt: 1, roundAttempt: 0 });
    const saved = readJournal(kv);
    expect(saved.history).toEqual([expect.objectContaining({ round: 2, attempt: 1, roundAttempt: 0, released: true })]);
    expect(String(data.get('history:1'))).toMatch(/^# Completed round 2, attempt 1,/);
    // Legacy entries without a round attempt keep their original numbering.
    const csv = auditCsv('FORM23', [...saved.audit, { at: 4, action: 'void', round: 1, attempt: 2 }]);
    expect(csv.split('\n').slice(2, 5).map(line => line.split(',').slice(1, 4).join(','))).toEqual(['end,2,1', 'release,2,1', 'void,1,3']);
  });
});

// Instructor pre-start checks for standalone rooms and campaigns. No DOM access, so it can be tested directly.
// Inputs are aggregate counts only; nothing here names a student.

import { t } from './i18n';

export type CheckLevel = 'ok' | 'info' | 'warn' | 'block';
export interface ReadinessCheck { key: string; level: CheckLevel; text: string }

export interface ReadinessInput {
  enrolled: number;
  capacity?: number;
  /** Connected students. Undefined when this server does not report connections. */
  online?: number;
  /** Students whose connection state is unknown (rooms that did not answer). */
  unknown?: number;
  /** Connection counts are being collected for the first time. */
  counting?: boolean;
  /** Campaign joins that hold a seat but have no room yet. */
  pendingJoins?: number;
  teamSize: number;
  /** Teams with members that are neither full nor marked complete. */
  shortTeams?: number;
  /** Players without a team. Start places them. */
  unassigned?: number;
  /** Players beyond the places of open teams. Start is refused until a team is reopened. */
  missingSeats?: number;
  /** Rooms that are not answering. */
  roomsNotAnswering?: number;
  /** Coordinator health reports failures. */
  degraded?: boolean;
  /** Standalone: this dashboard's own connection to the room. */
  hostConnected?: boolean;
  preparationSec?: number;
  lockEnrollment?: boolean;
}

const fill = (key: string, values: Record<string, number>) =>
  Object.entries(values).reduce((text, [k, v]) => text.replaceAll(`{${k}}`, String(v)), t(key));

const RANK: Record<CheckLevel, number> = { ok: 0, info: 0, warn: 1, block: 2 };

/** Ordered checks and an overall verdict. A warning never prevents Start; a block mirrors a server refusal. */
export function readinessChecks(r: ReadinessInput): { level: CheckLevel; summary: string; checks: ReadinessCheck[] } {
  const checks: ReadinessCheck[] = [];
  const add = (key: string, level: CheckLevel, text: string) => checks.push({ key, level, text });
  if (r.hostConnected === false) add('host', 'block', t('readyHostOffline'));
  if (!r.enrolled) add('enrolled', 'block', t('readyNoStudents'));
  else add('enrolled', 'ok', r.capacity ? fill('readyEnrolledOf', { n: r.enrolled, cap: r.capacity }) : fill('readyEnrolled', { n: r.enrolled }));
  if (r.enrolled) {
    if (r.online === undefined) add('online', 'info', t(r.counting ? 'readyCounting' : 'readyOnlineUnknown'));
    else {
      const unknown = Math.max(0, Math.min(r.unknown ?? 0, r.enrolled));
      const offline = Math.max(0, r.enrolled - Math.min(r.online, r.enrolled) - unknown);
      if (offline) add('offline', 'warn', fill('readyOffline', { n: offline, total: r.enrolled }));
      if (unknown) add('unknown', 'warn', fill('readyUnknown', { n: unknown }));
      if (!offline && !unknown) add('online', 'ok', fill('readyAllOnline', { n: r.enrolled }));
    }
  }
  if (r.pendingJoins) add('pendingJoins', 'warn', fill('readyPendingJoins', { n: r.pendingJoins }));
  if (r.missingSeats) add('seats', 'block', fill('readyMissingSeats', { n: r.missingSeats }));
  if (r.teamSize > 1 && r.shortTeams) add('teams', 'warn', fill('readyShortTeams', { n: r.shortTeams }));
  if (r.teamSize > 1 && r.unassigned) add('unassigned', 'info', fill('readyUnassigned', { n: r.unassigned }));
  if (r.roomsNotAnswering || r.degraded) add('rooms', 'warn', t('readyRooms'));
  if (r.lockEnrollment) {
    add('lock', r.preparationSec ? 'info' : 'warn', r.preparationSec
      ? fill('readyLockAfterPrep', { m: Math.round(r.preparationSec / 60) }) : t('readyLockAtStart'));
  }
  const level = checks.reduce<CheckLevel>((worst, c) => RANK[c.level] > RANK[worst] ? c.level : worst, 'ok');
  const summary = t(level === 'block' ? 'readyBlocked' : level === 'warn' ? 'readyWarn' : 'readyAll');
  return { level, summary, checks };
}

/** Markup for the host status area. `esc` escapes text. */
export function readinessHtml(view: ReturnType<typeof readinessChecks>, esc: (s: string) => string): string {
  return `<section class="readiness" data-readiness="${view.level}" aria-live="polite"><h3>${esc(view.summary)}</h3>
    <ul>${view.checks.map(c => `<li class="ready-${c.level}" data-check="${c.key}">${esc(c.text)}</li>`).join('')}</ul></section>`;
}

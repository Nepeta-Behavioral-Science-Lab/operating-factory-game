import { t } from './i18n';

/** A presence sample older than two sampling intervals (2 × 15 s) is labelled with its age. */
export const PRESENCE_STALE_MS = 30_000;

/**
 * Host-only coordinator health from `GET /api/campaigns/:code/board?key=…` (response field `health`).
 * Older servers omit it, or omit the newer optional fields. Counters cover the coordinator's current activation.
 */
export interface CampaignHealth {
  heats: number; activeHeats: number; readyHeats: number;
  pendingJoins: number; pendingFinal: number; pendingCancel: number;
  sampleAgeMs: number | null; servingStale: boolean;
  consecutiveFailures: number; failures: number; lastFailureAt: number | null;
  coalescedReads: number; skippedPushes: number; clockSyncFailures: number;
  /** Aggregate connection counts. Undefined: older server. Null: not sampled yet. */
  presence?: { online: number; offline: number; unknown: number; unknownHeats: number; heats: number; ageMs: number } | null;
  /** Rooms that acknowledged the published final standings. */
  delivery?: { confirmed: number; total: number; held: boolean };
  /** Rooms that received the last live standings. */
  livePush?: { delivered: number; total: number; ageMs: number };
}

const fill = (key: string, values: Record<string, number | string>) =>
  Object.entries(values).reduce((text, [k, v]) => text.replaceAll(`{${k}}`, String(v)), t(key));

/** Connected students as one line, or null when this server does not report them. Never claims a count it lacks. */
export function presenceText(p: CampaignHealth['presence']): string | null {
  if (p === undefined) return null;
  if (p === null) return t('presencePending');
  const parts = [fill('presenceOnline', { n: p.online, total: p.online + p.offline + p.unknown })];
  if (p.offline) parts.push(fill('presenceOffline', { n: p.offline }));
  if (p.unknown) parts.push(fill('presenceUnknown', { n: p.unknown }));
  if (p.ageMs >= PRESENCE_STALE_MS) parts.push(fill('presenceAge', { s: Math.floor(p.ageMs / 1000) }));
  return parts.join(' · ');
}

/** Bilingual label/value pairs for the host status panel. Contains no player data. */
export function campaignHealthView(h: CampaignHealth) {
  const unanswered = !!h.presence?.unknownHeats || (!!h.livePush && h.livePush.delivered < h.livePush.total);
  const degraded = h.servingStale || h.consecutiveFailures > 0 || (h.pendingFinal > 0 && !h.delivery?.held) || h.pendingCancel > 0 || unanswered;
  const rows: [string, string][] = [[t('healthRooms'), `${h.activeHeats} / ${h.heats}`]];
  const presence = presenceText(h.presence);
  if (presence) rows.push([t('healthPresence'), presence]);
  if (h.sampleAgeMs !== null) rows.push([t('healthSample'), t('standingsUpdatedAgo').replace('{s}', String(Math.floor(h.sampleAgeMs / 1000)))]);
  if (h.livePush) rows.push([t('healthLivePush'), `${h.livePush.delivered} / ${h.livePush.total}`]);
  if (h.delivery) {
    rows.push([t('healthDelivery'), h.delivery.held
      ? fill('deliveryHeld', { n: h.delivery.confirmed, total: h.delivery.total })
      : fill('deliveryConfirmed', { n: h.delivery.confirmed, total: h.delivery.total })]);
  }
  rows.push([t('healthFailures'), String(h.consecutiveFailures)]);
  if (h.pendingJoins) rows.push([t('healthPendingJoins'), String(h.pendingJoins)]);
  if (h.pendingFinal && !h.delivery?.held) rows.push([t('healthPendingFinal'), String(h.pendingFinal)]);
  if (h.pendingCancel) rows.push([t('healthPendingCancel'), String(h.pendingCancel)]);
  rows.push([t('healthSharedReads'), String(h.coalescedReads)]);
  return { degraded, summary: t(degraded ? 'healthDegraded' : 'healthOk'), rows };
}

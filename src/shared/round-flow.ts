import type { GameState } from '../engine';
import { TICK_MS, type BoardRow, type RoomInfo } from './protocol';

type Rules = Pick<RoomInfo, 'mission' | 'challenge' | 'scoring'>;
const sum = (values?: Record<string,number>) => Object.values(values ?? {}).reduce((a,b) => a+b, 0);

/** Use the same eligible population for charts, lead times, and rates.
 * A delivery race keeps counting shipments after the finish, even though the
 * progress meter is capped at its target. Pauses and setup have no ticks. */
export function roundFlow(s: GameState, room: Rules): NonNullable<BoardRow['roundFlow']> {
  const { stats, tick } = s;
  const item = room.mission?.item ?? room.challenge?.item;
  const made = room.mission ? room.mission.manufacturedOnly
    : !!room.challenge || ['efficiency', 'quality', 'throughput', 'roi'].includes(room.scoring ?? '');
  const sales = made ? stats.manufacturedSold : stats.sold;
  const leads = made ? stats.manufacturedLeadTicks : stats.soldLeadTicks;
  const deliveries = item ? sales?.[item] ?? 0 : sum(sales);
  const ticks = item ? leads?.[item] : made ? leads && sum(leads) : stats.leadSum;
  return {
    deliveries,
    throughputPerMin: tick ? deliveries * 60_000 / (tick * TICK_MS) : undefined,
    leadSec: deliveries && ticks != null ? ticks * TICK_MS / (deliveries * 1000) : undefined,
  };
}

import type { Entity, Unit } from './engine';

export const MAX_CONWIP = 1000;
export const MAX_CARDS = 100;
export const MAX_INBOUND = 24;
export const SUPPLIER_SECONDS = { normal: 10, express: 3 };
export const EXPRESS_FACTOR = 1.2;

/** Snapshot the release budget once per tick. A card follows its unit through
 * transport and inspection, returning on consumption, scrap or exit. Rebuilding
 * from inventory avoids leaking cards on removal, recipe changes or reload. */
export function supplyLoad(entities: Entity[]) {
  let inPlant = 0, inbound = 0;
  const used = new Map<number, number>();
  function count(id: number | undefined, amount = 1) {
    if (id !== undefined) used.set(id, (used.get(id) ?? 0) + amount);
  }
  function unit(u: Unit) {
    inPlant++;
    count(u.kanbanSource);
  }
  for (const e of entities) {
    if (e.inbound?.length) {
      inbound += e.inbound.length;
      count(e.id, e.inbound.length);
    }
    if (e.working) {
      inPlant++;
      count(e.pendingSource);
    }
    if (e.belt) unit(e.belt);
    for (const u of e.outBuf) unit(u);
    for (const key in e.inBuf) for (const u of e.inBuf[key]) unit(u);
  }
  return { inPlant, inbound, used, reserved: inPlant + inbound };
}
export type SupplyLoad = ReturnType<typeof supplyLoad>;

/** Later rush orders can overtake previous regular orders. Earlier due dates
 * take precedence and simultaneous arrivals keep their original order. */
export function orderPart(e: Entity, item: string, due: number) {
  const queue = e.inbound ??= [];
  let i = queue.length;
  while (i && queue[i - 1].due > due) i--;
  queue.splice(i, 0, { item, due });
}

export function receiveParts(e: Entity, tick: number, capacity: number) {
  const queue = e.inbound;
  while (queue?.length && queue[0].due <= tick && e.outBuf.length < capacity) {
    const { item } = queue.shift()!;
    e.outBuf.push({ item, birth: tick, kanbanSource: e.id });
  }
}

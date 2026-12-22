import { DEFAULT_DATA as data, dimsOf } from '../engine';
import type { BoardRow } from '../shared/protocol';
import { machineName, recipeName, floorName, t } from './i18n';
import { tr, safe } from './ops-common';

/** A delivery race where nobody reached the target ranks progress but has no winner. */
export function noMissionWinner(rows: BoardRow[]) {
  return rows.some(r => r.mission) && rows.every(r => !r.mission || r.mission.finishTick === null);
}

/** Use a separate read-only drawing so debriefing never replaces the player factory. */
export function winningPlan(rows: BoardRow[]) {
  // Older servers may still send a layout for an unscored round or an unfinished race.
  if (rows.some(r => r.unplayed) || noMissionWinner(rows)) return '';
  const leader = rows.find(r=>r.rank === 1 && r.winnerLayout);
  const layout = leader?.winnerLayout;
  if (!layout || !leader) return '';
  const name = leader.teamNo ? t('team')+' '+leader.teamNo : safe(leader.name);
  const caption = leader.productiveLayout?.fromStock
    ? tr('Layout with qualifying finished stock', '存有符合條件成品時的配置')
    : leader.mission?.finishTick != null
    ? tr('Layout at the delivery target', '達成交貨目標時的配置')
    : tr('Layout at the last qualifying shipment', '最後一次符合條件的出貨配置');
  const productive = leader.productiveLayout
    ? `<h3>${caption}</h3>${layoutDrawing(leader.productiveLayout)}` : '';
  return `<details class="winning-plan"><summary>${tr('Winning layout','冠軍配置')} · ${name}</summary>
    ${productive}<h3>${tr('Closing layout', '比賽結束時的配置')}</h3>${layoutDrawing(layout)}</details>`;
}

export function layoutDrawing(layout: NonNullable<BoardRow['winnerLayout']>) {
  const floors = layout.floors.filter(f => [f.width, f.height, f.y0, f.id].every(Number.isSafeInteger)).map(f=>{
    const list: string[] = [];
    const marks = layout.stations.flatMap(({type,x,y,dir,level,recipe})=>{
      if (![x, y, level, dir].every(Number.isSafeInteger) || typeof type !== 'string' ||
        y < f.y0 || y >= f.y0+f.height || !Object.hasOwn(data.machines,type)) return [];
      const {w,h} = dimsOf(data,type,dir);
      const label = safe(machineName(type))+' · '+(x+1)+','+(y-f.y0+1)+' · '+['→','↓','←','↑'][dir]
        +' · '+tr('Level ','等級 ')+level+(recipe?' · '+safe(recipeName(recipe)):'');
      const belt = type === 'conveyor';
      if (!belt) list.push(`<li>${label}</li>`);
      return [`<g transform="translate(${x},${y-f.y0})"><title>${label}</title>
        <rect width="${w-.06}" height="${h-.06}" rx=".14" fill="${belt?'var(--line)':'var(--accent)'}"/>
        <text font-size=".67" text-anchor="middle" x="${w/2}" y="${h/2+.21}" fill="${belt?'var(--text)':'var(--on-accent)'}">${belt?'':list.length}${['→','↓','←','↑'][dir]}</text></g>`];
    });
    if (!marks.length) return '';
    return `<h3>${safe(floorName(f.id))}</h3><div style="overflow:auto"><svg style="display:block;min-width:${f.width*19}px;width:100%;background:var(--bg)" role="img" aria-label="${safe(floorName(f.id))}" viewBox="0 0 ${f.width} ${f.height}">${marks.join('')}</svg></div>
      <ol style="columns:17em;font-size:.85rem">${list.join('')}</ol>`;
  }).join('');
  return floors || tr('No equipment installed.','未設置設備。');
}

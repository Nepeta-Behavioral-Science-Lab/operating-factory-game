import { TICK_MS, type BoardRow } from '../shared/protocol';
import { machineName, t } from './i18n';
import { safe, tr } from './ops-common';

type Station = NonNullable<NonNullable<BoardRow['debrief']>['capacity']>['stations'][number];
const label = ([type,floor,x,y,level]: Station) =>
  `${safe(machineName(type))} · ${t('levelShort')}${level} · ${floor}F (${x}, ${y})`;
const share = (n: number, total: number) => total ? (100 * n / total).toFixed(1) + '%' : '—';

/** Only final boards include debrief evidence. Keep older results readable. */
export function capacityReview(row: BoardRow): string {
  const report = row.debrief?.capacity;
  if (!report?.stations.length) return '';
  const { stations, signal, idleCount, idleCost, installed } = report;
  const [busy, neighbor] = stations;
  let finding = tr('No clear bottleneck signal on a direct connection.', '直接相連的機台未呈現明顯瓶頸跡象。');
  if (signal && neighbor) {
    const use = share(busy[6], busy[5]);
    const blocked = signal === 'blocked';
    const waiting = share(neighbor[blocked ? 8 : 7], neighbor[5]);
    finding = tr(
      `Possible bottleneck at ${label(busy)}. It worked ${use} of the time. ${label(neighbor)} ${blocked ? 'was blocked' : 'waited for input'} ${waiting} of the time.`,
      `${label(busy)} 可能是瓶頸，運轉時間占 ${use}。${label(neighbor)} 的${blocked ? '阻塞' : '待料'}時間占 ${waiting}。`);
  }
  const unused = idleCount ? `<p class="small">${tr(
    `Spending on equipment that recorded no work over at least 60 seconds of observation came to $${idleCost} (${idleCount} installed). Was this reserve capacity intentional?`,
    `共投入 ${idleCost} 元購置 ${idleCount} 台觀察至少 60 秒且從未運轉的機台。這是刻意預留的產能嗎？`)}</p>` : '';
  const list = stations.map(station => {
    const [,,,,,total,work,starved,blocked,units,nominal] = station;
    const seconds = total * TICK_MS / 1000;
    const actual = units != null && seconds ? (units * 60 / seconds).toFixed(2) : '—';
    return `<li><strong>${label(station)}</strong> · ${seconds} ${tr('s','秒')}
      <br>${tr('Observed / capacity per min','每分鐘實績／產能')} <b>${actual} / ${nominal?.toFixed(2) ?? '—'}</b>
      <br>${tr('Working','運轉')} ${share(work,total)} · ${tr('Starved','待料')} ${share(starved,total)} · ${tr('Blocked','阻塞')} ${share(blocked,total)}</li>`;
  }).join('');
  return `<h4>${tr('Capacity and waiting', '產能與等待')}</h4>
    <p class="small">${finding} ${signal ? tr('Check whether the layout or settings changed during the round.',
      '請確認場內配置或設定是否曾在生產期間改變。') : ''}</p>${unused}
    <details class="small"><summary>${tr(`Station rates and evidence (${stations.length} of ${installed})`,`機台速率與判斷依據（${stations.length}／${installed} 台）`)}</summary>
    <p>${tr('Only supply, processing and inspection stations still installed are counted. Rates cover observed time, including stops, and count releases or orders, gross output or inspections. Dashes mark unavailable rates.',
      '只計仍在場的供料、加工與檢驗設備。實績以含停機的觀察時間計算，分別計入投料或訂購量、加工總產量或檢驗量。長橫線代表資料不足。')}</p>
    <ul>${list}</ul>
    <p>${tr('Capacity assumes continuous work at the final level, recipe and research, with no release limits. Earlier settings may differ. These station rates use different units and cannot be added to estimate line deliveries.',
      '產能假設依結束時的等級、配方與研究連續運轉，無投料限制。先前設定可能不同，各站計量單位也不同，不能相加推算交貨量。')}</p>
    <p>${tr('A signal requires at least 90% working time and at least 10% blocking upstream or starvation downstream on a direct connection. Both stations need at least 60 s and half a round of observation. The closing layout and cumulative times alone cannot establish causality.',
      '判定條件為運轉時間至少占 90%，且直接相連的上游阻塞或下游待料至少占 10%。兩台機台都須觀察至少 60 秒且達半場時間。僅依結束時的配置與累計時間無法確定因果關係。')}</p></details>`;
}

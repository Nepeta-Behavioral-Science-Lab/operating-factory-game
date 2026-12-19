// Practice path: guided levels. Each teaches one game skill and one operations
// management concept. Goals are evaluated by the engine so that a server can verify them.

import type { GameData } from './data';
import {
  applyAction, createGame, salesRate,
  type Action, type Dir, type GameState, type Rules,
} from './engine';
import type { MapDef } from './map';

export interface LocalText {
  en: string;
  zh: string;
}

export type Goal =
  | { type: 'sell'; item: string; count: number }
  | { type: 'rate'; item: string; perMin: number; holdSec: number }
  | { type: 'leanFlow'; item: string; minPerMin: number; maxLeadSec: number; holdSec: number }
  | { type: 'quality'; item: string; good: number; maxDefects: number };

export type StarRule =
  | { type: 'timeUnder'; sec: number }
  | { type: 'spentUnder'; amount: number }
  | { type: 'conveyorsAtMost'; n: number }
  | { type: 'defectsAtMost'; n: number };

export interface LevelDef {
  id: string;
  number: number;
  title: LocalText;
  concept: LocalText;
  skill: LocalText;
  brief: LocalText;
  hints: LocalText[];
  debrief: LocalText;
  map: MapDef;
  rules: Rules;
  /** Pre-built factory, placed free of charge. */
  setup: Action[];
  timeLimitSec: number;
  goal: Goal;
  /** Rules for the second and third stars; the first star is for meeting the goal. */
  stars: [StarRule, StarRule];
  starText: [LocalText, LocalText];
}

export interface LevelProgress {
  holdTicks: number;
  done: boolean;
  failed: boolean;
  finishTick: number;
  stars: number;
  /** Progress towards the goal, 0 to 1. */
  ratio: number;
}

/** Conveyor actions along a path of cells; each cell points to the next, the last to `endDir`. */
export function beltPath(cells: [number, number][], endDir: Dir): Action[] {
  const out: Action[] = [];
  for (let i = 0; i < cells.length; i++) {
    const [x, y] = cells[i];
    let dir = endDir;
    if (i + 1 < cells.length) {
      const [nx, ny] = cells[i + 1];
      dir = nx > x ? 0 : ny > y ? 1 : nx < x ? 2 : 3;
    }
    out.push({ type: 'place', machine: 'conveyor', x, y, dir });
  }
  return out;
}

/** Cells of a straight run from (x0, y0) to (x1, y1), inclusive. */
export function run(x0: number, y0: number, x1: number, y1: number): [number, number][] {
  const out: [number, number][] = [];
  const dx = Math.sign(x1 - x0);
  const dy = Math.sign(y1 - y0);
  for (let x = x0, y = y0; ; x += dx, y += dy) {
    out.push([x, y]);
    if (x === x1 && y === y1) break;
  }
  return out;
}

const scrapDeposit = (x: number, y: number) => [
  { x, y, item: 'steel_scrap' }, { x: x + 1, y, item: 'steel_scrap' },
  { x, y: y + 1, item: 'steel_scrap' }, { x: x + 1, y: y + 1, item: 'steel_scrap' },
];

const lineMap = (id: string, startCash: number): MapDef => ({
  id, name: id, width: 20, height: 10, startCash, deposits: scrapDeposit(1, 2), blocked: [],
});

/** The standard sheet line on row 2: extractor, melter, roller and sales dock. */
const SHEET_LINE: Action[] = [
  { type: 'place', machine: 'extractor', x: 1, y: 2, dir: 0 },
  ...beltPath(run(3, 2, 4, 2), 0),
  { type: 'place', machine: 'melter', x: 5, y: 2, dir: 0 },
  ...beltPath(run(7, 2, 8, 2), 0),
  { type: 'place', machine: 'roller', x: 9, y: 2, dir: 0 },
  ...beltPath(run(11, 2, 12, 2), 0),
  { type: 'place', machine: 'sales_dock', x: 13, y: 2, dir: 0 },
];

const BASIC = ['extractor', 'conveyor', 'melter', 'roller', 'sales_dock'];

export const LEVELS: LevelDef[] = [
  {
    id: 'first-line',
    number: 1,
    title: { en: 'First line', zh: '第一條產線' },
    concept: { en: 'Process flow, cycle time and throughput', zh: '流程、週期時間與產出率' },
    skill: { en: 'Place machines and connect them with conveyors', zh: '放置機台並以輸送帶串接' },
    brief: {
      en: 'Build a line that turns steel scrap into steel sheets and sell 20 sheets.',
      zh: '建立一條把廢鋼加工成鋼板的產線，並賣出 20 片鋼板。',
    },
    hints: [
      { en: 'Place the extractor on the grey scrap deposit. Choose Cancel to finish placing, then select the extractor. Choose Edit output and make sure the arrow next to the conveyor leading to the melter is on.', zh: '把開採機放在灰色的廢鋼礦區上。按「取消」結束放置，再點選開採機。選擇「編輯出料方向」，確認通往熔爐的輸送帶旁的箭頭已開啟。' },
      { en: 'Order: extractor, melter (2 scrap make 1 billet), roller (1 billet makes 1 sheet), sales dock. Drag to lay conveyors between them.', zh: '順序：開採機 → 熔爐（2 份廢鋼成 1 塊鋼坯）→ 軋延機（1 塊鋼坯成 1 片鋼板）→ 銷售站。用拖曳方式在機台之間鋪輸送帶。' },
      { en: 'Compare the rate of good sheet sales with the capacity of each station. Allow time for the first sheets to reach the dock.', zh: '比較鋼板良品的銷售速率與各站產能。第一批鋼板需要時間才能到達銷售站。' },
    ],
    debrief: {
      en: 'At base speed a melter makes 30 billets/min and a roller turns one billet into a sheet every 3 seconds. One roller can supply 20 sheets/min. That is its capacity. Actual sales can be lower if the roller waits for billets or its output is blocked.',
      zh: '基礎速度下，熔爐每分鐘可製造 30 塊鋼坯，軋延機每 3 秒可將 1 塊鋼坯加工成 1 片鋼板。因此一台軋延機的產能是每分鐘 20 片。若缺料或出料受阻，實際銷售速率可能更低。',
    },
    map: lineMap('practice-1', 600),
    rules: { allowed: BASIC },
    setup: [],
    timeLimitSec: 300,
    goal: { type: 'sell', item: 'steel_sheet', count: 20 },
    stars: [{ type: 'timeUnder', sec: 150 }, { type: 'spentUnder', amount: 460 }],
    starText: [{ en: 'Finish within 2:30', zh: '2 分 30 秒內完成' }, { en: 'Spend no more than $460', zh: '花費不超過 $460' }],
  },
  {
    id: 'slow-machine',
    number: 2,
    title: { en: 'The slow machine', zh: '最慢的機台' },
    concept: { en: 'Bottlenecks and the Theory of Constraints', zh: '瓶頸與限制理論（TOC）' },
    skill: { en: 'Read machine statistics and upgrade a machine', zh: '讀取機台統計並升級機台' },
    brief: {
      en: 'Raise output to at least 28 sheets per minute for 30 seconds. Your budget is limited, so spend it where it matters.',
      zh: '把產出提高到每分鐘至少 28 片並維持 30 秒。預算有限，請把錢花在關鍵處。',
    },
    hints: [
      { en: 'The red outline marks the busiest station above 85% utilisation. Check for a queue before it and idle time after it. Does increasing its capacity raise sheet sales?', zh: '紅色虛線標示利用率超過 85% 且最忙的機台。觀察上游是否排隊、下游是否缺料。提高這台機器的產能後，鋼板銷售速率有增加嗎？' },
      { en: 'Each upgrade adds 25% of base speed. Compare the new capacity with the next station before spending more.', zh: '每次升級增加基礎速度的 25%。再次投資前，先比較升級後的產能與下一站的產能。' },
      { en: 'After you lift one bottleneck, check again: the constraint may move to another station.', zh: '解除一個瓶頸後再檢查一次：限制可能轉移到另一個工作站。' },
    ],
    debrief: {
      en: 'Start by finding what limits sheet sales. Keep that station supplied, pace the other stations to match it, then add capacity if needed. Check again after each change because the constraint can move.',
      zh: '先找出限制鋼板銷售速率的環節，讓該站保持供料，並調整其他站的節奏與它配合。必要時再增加產能。每次調整後都要重新檢查，因為瓶頸可能轉移。',
    },
    map: lineMap('practice-2', 500),
    rules: { allowed: BASIC },
    setup: SHEET_LINE,
    timeLimitSec: 360,
    goal: { type: 'rate', item: 'steel_sheet', perMin: 28, holdSec: 30 },
    stars: [{ type: 'spentUnder', amount: 450 }, { type: 'timeUnder', sec: 180 }],
    starText: [{ en: 'No wasted upgrades (spend $450 or less)', zh: '沒有浪費的升級（花費 $450 以內）' }, { en: 'Finish within 3:00', zh: '3 分鐘內完成' }],
  },
  {
    id: 'meeting-demand',
    number: 3,
    title: { en: 'Meeting demand', zh: '滿足需求' },
    concept: { en: 'Capacity planning and line balancing', zh: '產能規劃與產線平衡' },
    skill: { en: 'Add machines in parallel and split a flow', zh: '並聯機台並分流' },
    brief: {
      en: 'A new customer needs 36 sheets per minute. Reach 36 per minute for 30 seconds without overspending.',
      zh: '新客戶每分鐘需要 36 片鋼板。在不超支的情況下達到每分鐘 36 片並維持 30 秒。',
    },
    hints: [
      { en: 'A splitter sends items to its front, right and left in turn. Use it to feed a second roller.', zh: '分流器會輪流把物料送往前方、右方與左方，可用來供應第二台軋延機。' },
      { en: 'Two identical rollers in parallel double rolling capacity if both have a steady supply of billets. Check the melter too.', zh: '兩台相同的軋延機並聯，且供料充足時，軋延站的產能可加倍。也要檢查熔爐的產能。' },
      { en: 'Balance the line: once the rollers are fast enough, the melter becomes the limit.', zh: '平衡產線：軋延機夠快之後，熔爐就會成為限制。' },
    ],
    debrief: {
      en: 'For 36 sheets/min, each requiring 3 seconds on a base roller, you need 108 seconds of rolling per minute. Divide by 60 seconds per machine and round 1.8 up to two rollers. Together they can make 40 sheets/min if fed enough billets.',
      zh: '每分鐘需要 36 片鋼板，每片需占用基礎軋延機 3 秒，合計每分鐘需要 108 秒的軋延時間。每台每分鐘可用 60 秒，108 ÷ 60 = 1.8，向上取整後需要 2 台。供料充足時，兩台每分鐘可製造 40 片。',
    },
    map: lineMap('practice-3', 900),
    rules: { allowed: [...BASIC, 'splitter', 'merger'], demand: { steel_sheet: 60 } },
    setup: SHEET_LINE,
    timeLimitSec: 420,
    goal: { type: 'rate', item: 'steel_sheet', perMin: 36, holdSec: 30 },
    stars: [{ type: 'spentUnder', amount: 350 }, { type: 'timeUnder', sec: 240 }],
    starText: [{ en: 'Spend $350 or less', zh: '花費 $350 以內' }, { en: 'Finish within 4:00', zh: '4 分鐘內完成' }],
  },
  {
    id: 'crowded-belts',
    number: 4,
    title: { en: 'Crowded belts', zh: '擁擠的輸送帶' },
    concept: { en: "Work in progress, inventory and Little's Law", zh: '在製品、存貨與利特爾法則' },
    skill: { en: 'Set the release limit and buffer sizes', zh: '設定投料上限與緩衝區大小' },
    brief: {
      en: 'The extractor releases far more billets than the roller can handle. Keep at least 18 sheets per minute while cutting the average lead time to 12 seconds or less, for 30 seconds.',
      zh: '開採機投入的鋼坯遠多於軋延機能處理的量。請維持每分鐘至少 18 片，同時把平均前置時間降到 12 秒以內，並維持 30 秒。',
    },
    hints: [
      { en: 'This level starts with a level 3 roller. It handles one billet every 2 seconds, or 30/min. Try matching the extractor to that rate.', zh: '本關一開始就有一台 3 級軋延機，每 2 秒加工 1 塊鋼坯，每分鐘能處理 30 塊。試著讓開採機的投料速率與它一致。' },
      { en: 'If a queue has already formed, release fewer than 30 billets/min until it drains. A smaller input buffer can move the queue back onto the belt.', zh: '若已出現排隊，先將投料速率降到每分鐘 30 塊以下，讓積壓的鋼坯逐漸消化。縮小輸入緩衝區可能只會把隊伍移到輸送帶上。' },
      { en: 'For steady one-to-one flow, average WIP = throughput per minute × average lead time in seconds ÷ 60. Compare averages over the same interval once the line settles.', zh: '在穩定且一進一出的產線上，平均在製品數 = 每分鐘產出率 × 平均前置時間（秒）÷ 60。等產線穩定後，使用同一時段的平均值比較。' },
    ],
    debrief: {
      en: 'On the starting layout, 11 belt cells take 5.5 seconds and rolling takes 2 seconds. With no waiting, each sheet takes 7.5 seconds. At a steady 30 sheets/min, Little’s Law gives 30 × 7.5 ÷ 60 = 3.75 units of average WIP. The first minute includes startup. Extra releases build a queue without raising roller capacity.',
      zh: '初始配置有 11 格輸送帶，運送需 5.5 秒，軋延需 2 秒。若無排隊，每片前置時間為 7.5 秒。穩定產出每分鐘 30 片時，依利特爾法則，平均在製品數為 30 × 7.5 ÷ 60 = 3.75 件。第一分鐘包含啟動時間。加快投料只會造成排隊，無法提高軋延機產能。',
    },
    map: {
      id: 'practice-4', name: 'practice-4', width: 20, height: 10, startCash: 300, blocked: [],
      deposits: scrapDeposit(1, 2).map((d) => ({ ...d, item: 'steel_billet' })),
    },
    rules: { allowed: ['conveyor'] },
    setup: [
      { type: 'place', machine: 'extractor', x: 1, y: 2, dir: 0 },
      ...beltPath(run(3, 2, 12, 2), 0),
      { type: 'place', machine: 'roller', x: 13, y: 2, dir: 0 },
      { type: 'upgrade', x: 13, y: 2 },
      { type: 'upgrade', x: 13, y: 2 },
      { type: 'setBufferCap', x: 13, y: 2, cap: 10 },
      ...beltPath(run(15, 2, 15, 2), 0),
      { type: 'place', machine: 'sales_dock', x: 16, y: 2, dir: 0 },
    ],
    timeLimitSec: 420,
    goal: { type: 'leanFlow', item: 'steel_sheet', minPerMin: 18, maxLeadSec: 12, holdSec: 30 },
    stars: [{ type: 'timeUnder', sec: 240 }, { type: 'timeUnder', sec: 150 }],
    starText: [{ en: 'Finish within 4:00', zh: '4 分鐘內完成' }, { en: 'Finish within 2:30', zh: '2 分 30 秒內完成' }],
  },
  {
    id: 'rearrange-floor',
    number: 5,
    title: { en: 'Rearrange the floor', zh: '重新規劃廠房' },
    concept: { en: 'Facility layout', zh: '設施佈置' },
    skill: { en: 'Move machines and shorten conveyors', zh: '移動機台並縮短輸送帶' },
    brief: {
      en: 'The previous manager scattered the machines across the floor. Reach at least 18 sheets per minute with an average lead time of 12 seconds or less, for 30 seconds.',
      zh: '前任主管把機台散布在整個廠房。請達到每分鐘至少 18 片，且平均前置時間在 12 秒以內，並維持 30 秒。',
    },
    hints: [
      { en: 'Every conveyor cell adds half a second of travel and holds an item that costs money to keep.', zh: '每格輸送帶會增加半秒運輸時間，也會存放需要持有成本的物料。' },
      { en: 'Select a machine and choose Sell to get half its price back, then place it next to the previous station.', zh: '點選機台並選擇「出售」可退回一半費用，再把它放到前一站旁邊。' },
      { en: 'Machines can deliver straight into the next machine with no conveyor at all.', zh: '機台可以直接把物料送進下一台機台，完全不需要輸送帶。' },
      { en: 'A short line still fills up if the extractor releases too much. Use the release limit you learned in level 4.', zh: '即使產線很短，開採機投料過多仍會塞滿。請運用第 4 關學到的投料上限。' },
    ],
    debrief: {
      en: 'A product layout places stations in the order of the process, so material moves a short, straight path. Long transport adds lead time, WIP and handling cost without adding value. Layout is one of the cheapest ways to improve flow.',
      zh: '產品式佈置依製程順序排列工作站，讓物料以短而直的路徑移動。過長的搬運會增加前置時間、在製品與搬運成本，卻不增加價值。改善佈置是提升流動最便宜的方法之一。',
    },
    map: { id: 'practice-5', name: 'practice-5', width: 20, height: 12, startCash: 400, deposits: scrapDeposit(1, 1), blocked: [] },
    rules: { allowed: [...BASIC, 'splitter', 'merger'] },
    setup: [
      { type: 'place', machine: 'extractor', x: 1, y: 1, dir: 0 },
      ...beltPath([...run(3, 1, 17, 1), ...run(17, 2, 17, 4)], 1),
      { type: 'place', machine: 'melter', x: 17, y: 5, dir: 2 },
      ...beltPath([...run(16, 5, 3, 5), ...run(3, 6, 3, 8)], 1),
      { type: 'place', machine: 'roller', x: 3, y: 9, dir: 0 },
      ...beltPath(run(5, 9, 14, 9), 0),
      { type: 'place', machine: 'sales_dock', x: 15, y: 9, dir: 0 },
    ],
    timeLimitSec: 420,
    goal: { type: 'leanFlow', item: 'steel_sheet', minPerMin: 18, maxLeadSec: 12, holdSec: 30 },
    stars: [{ type: 'conveyorsAtMost', n: 6 }, { type: 'timeUnder', sec: 240 }],
    starText: [{ en: 'Use 6 conveyor cells or fewer', zh: '輸送帶不超過 6 格' }, { en: 'Finish within 4:00', zh: '4 分鐘內完成' }],
  },
  {
    id: 'breakdowns-defects',
    number: 6,
    title: { en: 'Breakdowns and defects', zh: '故障與不良品' },
    concept: { en: 'Reliability, OEE and the cost of quality', zh: '可靠度、OEE 與品質成本' },
    skill: { en: 'Use buffers and an inspection station', zh: '運用緩衝區與檢驗站' },
    brief: {
      en: 'The melter breaks down now and then, and the roller makes about 1 defective sheet in 10. Deliver 40 good sheets, with no more than 2 defective sheets reaching customers.',
      zh: '熔爐不時故障，軋延機約每 10 片就有 1 片不良。請交付 40 片良品，且送到客戶手上的不良品不超過 2 片。',
    },
    hints: [
      { en: 'Place an inspection station just before the sales dock. It removes defective sheets; a returned sheet costs 1.5 times its price.', zh: '在銷售站前放一個檢驗站，它會剔除不良品；被退貨的鋼板要付出 1.5 倍售價的成本。' },
      { en: 'When the melter is broken (grey outline) the roller starves. A bigger input buffer at the roller keeps it working during repairs.', zh: '熔爐故障時（灰色外框），軋延機會缺料。加大軋延機的輸入緩衝區，可讓它在維修期間繼續運作。' },
      { en: 'OEE = availability x performance x quality. Breakdowns lower availability; defects lower quality.', zh: 'OEE = 稼動率 × 效能 × 良率。故障降低稼動率；不良品降低良率。' },
    ],
    debrief: {
      en: 'Overall equipment effectiveness (OEE) multiplies availability, performance and quality. A buffer in front of the bottleneck protects it from upstream breakdowns. Catching defects before the customer is far cheaper than handling returns: prevention and appraisal cost less than external failure.',
      zh: '整體設備效率（OEE）是稼動率、效能與良率的乘積。在瓶頸前設置緩衝可保護它不受上游故障影響。在客戶之前攔下不良品，遠比處理退貨便宜：預防與鑑定成本低於外部失敗成本。',
    },
    map: lineMap('practice-6', 400),
    rules: {
      allowed: [...BASIC, 'splitter', 'merger', 'inspector'],
      breakdowns: { melter: { mtbfSec: 40, repairSec: 12 } },
      defects: { roller: 0.1 },
    },
    setup: SHEET_LINE,
    timeLimitSec: 360,
    goal: { type: 'quality', item: 'steel_sheet', good: 40, maxDefects: 2 },
    stars: [{ type: 'defectsAtMost', n: 0 }, { type: 'timeUnder', sec: 200 }],
    starText: [{ en: 'No defective sheet reaches a customer', zh: '沒有任何不良品送到客戶' }, { en: 'Finish within 3:20', zh: '3 分 20 秒內完成' }],
  },
  {
    id: 'zero-returns',
    number: 7,
    title: { en: 'Zero customer returns', zh: '零退貨挑戰' },
    concept: { en: 'Outgoing quality and inspection', zh: '出貨品質與檢驗' },
    skill: { en: 'Protect every shipment', zh: '確保每批出貨品質' },
    brief: { en: 'Ship 100 good steel sheets within 8 minutes. The first customer return ends the run. The roller starts with a 10% defect chance. One cell is open before the sales dock.', zh: '在 8 分鐘內交付 100 片合格鋼板。只要客戶退貨一次，挑戰就會結束。軋延機起始不良率為 10%，銷售站前留有一格空位。' },
    hints: [
      { en: 'Put an inspection station in the gap before the dock, facing right.', zh: '在銷售站前的空格放置朝右的檢驗站。' },
      { en: 'Every route into the dock needs inspection, including any new lines you build.', zh: '每條通往銷售站的產線都要經過檢驗，包括新建的產線。' },
      { en: 'Compare units caught at inspection with units returned by customers in the Quality dashboard.', zh: '在品質面板比較檢驗剔除件數與客戶退貨件數。' },
    ],
    debrief: { en: 'Compare good shipments, rejects caught at inspection and customer returns. Inspection can prevent a return, but the rejected sheet still consumed steel and machine time. Improving the roller reduces defects at the source.', zh: '比較良品出貨量、檢驗剔除件數與客戶退貨件數。檢驗可避免退貨，但被剔除的鋼板仍耗用了鋼材與機台時間。改善軋延機能從源頭減少不良品。' },
    map: lineMap('practice-7', 500),
    rules: { allowed: [...BASIC, 'inspector'], defects: { roller: 0.1 } },
    setup: SHEET_LINE.filter(a => !(a.type === 'place' && a.x === 12 && a.y === 2)),
    timeLimitSec: 480,
    goal: { type: 'quality', item: 'steel_sheet', good: 100, maxDefects: 0 },
    stars: [{ type: 'timeUnder', sec: 400 }, { type: 'spentUnder', amount: 150 }],
    starText: [{ en: 'Finish within 6:40', zh: '6 分 40 秒內完成' }, { en: 'Spend at most $150 on equipment', zh: '設備支出不超過 $150' }],
  },
];

/** Create a game for a level with its pre-built factory placed free of charge. */
export function createLevelGame(level: LevelDef, data: GameData, seed = level.number * 1000 + 7): GameState {
  const state = createGame(level.map, seed, { ...level.rules, allowed: undefined, capitalBudget: undefined });
  state.cash = 1e9;
  for (const a of level.setup) {
    const r = applyAction(state, data, a);
    if (!r.ok) throw new Error(`Level ${level.id} setup failed at ${JSON.stringify(a)}: ${r.error}`);
  }
  state.replay = { events: [] }; // The starting layout is provided by the lesson.
  state.rules = structuredClone(level.rules);
  state.cash = level.map.startCash;
  state.stats.buildCost = 0;
  state.stats.capitalSpent = 0;
  if (level.goal.type === 'leanFlow') state.stats.goalLead = { item: level.goal.item, ticks: [] };
  for (const k in state.entities) state.entities[k].spent = Math.min(state.entities[k].spent, data.machines[state.entities[k].type].cost);
  return state;
}

export function newProgress(): LevelProgress {
  return { holdTicks: 0, done: false, failed: false, finishTick: 0, stars: 0, ratio: 0 };
}

function starMet(state: GameState, data: GameData, rule: StarRule, finishTick: number): boolean {
  switch (rule.type) {
    case 'timeUnder':
      return finishTick <= rule.sec * data.tickRate;
    case 'spentUnder':
      return state.stats.buildCost <= rule.amount;
    case 'conveyorsAtMost':
      return Object.values(state.entities).filter((e) => e.type === 'conveyor').length <= rule.n;
    case 'defectsAtMost':
      return state.stats.defectsShipped <= rule.n;
  }
}

function goalLeadSec(state: GameState, data: GameData): number | undefined {
  const ticks = state.stats.goalLead?.ticks;
  return ticks?.length ? ticks.reduce((sum, t) => sum + t, 0) / ticks.length / data.tickRate : undefined;
}

/** Evaluate the level goal after a simulation step. Returns the updated progress. */
export function updateLevel(state: GameState, data: GameData, level: LevelDef, p: LevelProgress): LevelProgress {
  if (p.done || p.failed) return p;
  const g = level.goal;
  const holdNeed = 'holdSec' in g ? g.holdSec * data.tickRate : 0;
  let met = false;
  switch (g.type) {
    case 'sell': {
      const n = state.stats.sold[g.item] ?? 0;
      p.ratio = Math.min(1, n / g.count);
      met = n >= g.count;
      break;
    }
    case 'rate': {
      const ok = state.tick >= 30 * data.tickRate && salesRate(state, data, 30, g.item) >= g.perMin;
      p.holdTicks = ok ? p.holdTicks + 1 : 0;
      p.ratio = p.holdTicks / holdNeed;
      met = p.holdTicks >= holdNeed;
      break;
    }
    case 'leanFlow': {
      const ok = state.tick >= 30 * data.tickRate
        && salesRate(state, data, 30, g.item) >= g.minPerMin
        && (goalLeadSec(state, data) ?? Infinity) <= g.maxLeadSec;
      p.holdTicks = ok ? p.holdTicks + 1 : 0;
      p.ratio = p.holdTicks / holdNeed;
      met = p.holdTicks >= holdNeed;
      break;
    }
    case 'quality': {
      const n = state.stats.sold[g.item] ?? 0;
      p.ratio = Math.min(1, n / g.good);
      if (state.stats.defectsShipped > g.maxDefects) {
        p.failed = true;
        p.finishTick = state.tick;
        return p;
      }
      met = n >= g.good;
      break;
    }
  }
  if (met) {
    p.done = true;
    p.ratio = 1;
    p.finishTick = state.tick;
    p.stars = 1 + level.stars.filter((r) => starMet(state, data, r, state.tick)).length;
  } else if (state.tick >= level.timeLimitSec * data.tickRate) {
    p.failed = true;
    p.finishTick = state.tick;
  }
  return p;
}

/** Live view of how a level goal stands, for the level panel. */
export function goalStatus(state: GameState, data: GameData, level: LevelDef): { label: LocalText; value: string }[] {
  const g = level.goal;
  switch (g.type) {
    case 'sell':
      return [{ label: { en: 'Sheets sold', zh: '已售出' }, value: `${state.stats.sold[g.item] ?? 0} / ${g.count}` }];
    case 'rate':
      return [{ label: { en: 'Sheets sold (last 30 s)', zh: '鋼板銷售（近 30 秒）' }, value: `${salesRate(state, data, 30, g.item).toFixed(1)} / ≥${g.perMin} /min` }];
    case 'leanFlow':
      return [
        { label: { en: 'Sheets sold (last 30 s)', zh: '鋼板銷售（近 30 秒）' }, value: `${salesRate(state, data, 30, g.item).toFixed(1)} / ≥${g.minPerMin} /min` },
        { label: { en: 'Sheet lead time (last 20)', zh: '鋼板前置時間（近 20 件）' }, value: `${goalLeadSec(state, data)?.toFixed(1) ?? '—'} / ≤${g.maxLeadSec} s` },
      ];
    case 'quality':
      return [
        { label: { en: 'Good sheets sold', zh: '良品售出' }, value: `${state.stats.sold[g.item] ?? 0} / ${g.good}` },
        { label: { en: 'Caught at inspection', zh: '檢驗剔除' }, value: String(state.stats.defectsCaught) },
        { label: { en: 'Defects shipped', zh: '不良品出貨' }, value: `${state.stats.defectsShipped} / ≤${g.maxDefects}` },
      ];
  }
}


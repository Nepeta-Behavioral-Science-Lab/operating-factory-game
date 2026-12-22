import { DEFAULT_DATA as data, STARTER_MAP, bomTotals, createGame, machineFor, productionRates, recipeFor, startAtTier } from '../engine';
import type { RoomInfo, Scenario } from '../shared/protocol';
import { safe, tr } from './ops-common';
import { DEFAULT_COMPETITION as base, readScenario, scenarioFields } from './scenario';

type Exercise = Pick<RoomInfo, 'durationSec' | 'preparationSec' | 'scoring' | 'challenge' | 'startTier' | 'maxTier' |
  'expansion' | 'defectRate' | 'creditLimit' | 'scenario'>;

// These are editable starting values. The server receives ordinary competition
// settings, so a host can change any field without changing the scoring rules.
export const exercises = {
  inventory: base,
  quality: { ...base, startTier: 2, maxTier: 2, defectRate: 0.05,
    scenario: { seed: 7, startCash: 800, capitalBudget: 520 } },
  bottleneck: { ...base, scoring: 'throughput', scenario: { seed: 7, capitalBudget: 600 } },
  lean: { ...base, scoring: 'wip', scenario: { seed: 7, capitalBudget: 400 } },
  supply: { ...base, scoring: 'operating', challenge: { ...base.challenge, quantity: 100 },
    scenario: { seed: 7, advanced: true, capitalBudget: 700, demand: { steel_sheet: 12 } } },
  maintenance: { ...base, scoring: 'throughput', challenge: { ...base.challenge, quantity: 100 },
    scenario: { seed: 7, advanced: true, capitalBudget: 500, mtbfSec: 60, repairSec: 20 } },
  profit: { ...base, scoring: 'profit', challenge: undefined, scenario: { seed: 7, capitalBudget: 800 } },
} satisfies Record<string, Exercise>;

export function exercisePicker(previous: boolean) {
  const labels: Record<keyof typeof exercises, string> = {
    inventory: tr('Inventory efficiency', '存貨效率'),
    quality: tr('Quality control', '品質管制'),
    bottleneck: tr('Bottleneck management', '瓶頸管理'),
    lean: tr('Lean production', '精實生產'),
    supply: tr('Supply chain', '供應鏈管理'),
    maintenance: tr('Preventive maintenance', '預防保養'),
    profit: tr('Profit maximization', '利潤最大化'),
  };
  return `<label class="inline-label">${tr('Exercise preset', '練習範本')}
    <select name="exercise"><option value="" disabled ${previous ? 'selected' : ''}>${tr('Custom', '自訂')}</option>
      ${Object.entries(labels).map(([id,label]) => `<option value="${id}">${label}</option>`).join('')}
    </select></label>
    <p class="muted small">${tr('Choosing a preset replaces the production and scoring settings. You can edit them before creating the competition.',
      '選用範本會重設生產與計分條件，建立競賽前仍可調整。')}</p>`;
}

export function applyExercise(form: HTMLFormElement, id: string) {
  const exercise: Exercise = exercises[id as keyof typeof exercises];
  const field = (key: string) => form.elements.namedItem(key) as HTMLInputElement;
  field('preparation').value = String((exercise.preparationSec ?? 0) / 60);
  field('duration').value = String(exercise.durationSec / 60);
  field('expansion').checked = exercise.expansion;
  for (const key of ['startTier', 'maxTier', 'creditLimit', 'defectRate', 'scoring'] as const) {
    field(key).value = String(exercise[key]);
  }
  field('challengeEnabled').checked = !!exercise.challenge;
  const target = exercise.challenge ?? base.challenge;
  field('challengeItem').value = target.item;
  field('challengeQuantity').value = String(target.quantity);
  field('challengeQuality').value = String(target.minQuality);
  // Reset every sparse override, including hidden prices and demand.
  form.querySelector('.scenario-fields')!.outerHTML = scenarioFields(exercise.scenario);
}

export interface Reference {
  item: string; quantity: number; minQuality: number; minutes: number;
  tier: number; credit: number; defects: number; scenario?: Scenario;
}

/** One base machine per processor type, one extractor per raw material and
 * one sales dock. This is a comparison route, never a global feasibility test.
 * Use the actual tier research and whole-tick recipe durations. */
export function referenceLine({item, quantity, minQuality, minutes, tier, credit, defects, scenario}: Reference) {
  const state = startAtTier(createGame(STARTER_MAP, 1), data, tier);
  const cost = (id: string) => scenario?.machineCosts?.[id] ?? data.machines[id].cost;
  const cash = scenario?.startCash ?? state.cash;
  const cap = scenario?.capitalBudget ?? Infinity;
  const bom = bomTotals(data, item);
  const loads = new Map<string, number>();
  let research = false;
  for (const part of [{item, qty: 1}, ...bom.parts]) {
    const recipe = recipeFor(data, part.item)!;
    const machine = machineFor(data, recipe.id)!;
    if ([machine.research, recipe.research].some(key => key && !state.researched.includes(key))) research = true;
    const seconds = productionRates(state, data, machine.id, 1, recipe).seconds;
    const load = seconds * part.qty / recipe.outputs[part.item];
    loads.set(machine.id, (loads.get(machine.id) ?? 0) + load);
  }
  const capacity = 60 / Math.max(...loads.values());
  const needed = quantity / minutes;
  const line = cost('sales_dock') + cost('extractor') * bom.raws.length + [...loads.keys()].reduce((n, id) => n + cost(id), 0);
  const inspect = defects > 0 && minQuality === 100;
  const qcResearch = inspect && !state.researched.includes('quality_control');
  const equipment = line + (inspect ? cost('inspector') : 0) + (research || qcResearch ? cost('research_lab') : 0);
  const reserve = cash - equipment + credit;
  const warnings: string[] = [];
  if (needed >= capacity) warnings.push(tr('This target leaves no time for startup on this line.',
    '此產線依目標產量推算，沒有預留啟動時間。'));
  else if (needed >= 0.9 * capacity) warnings.push(tr('The target requires at least 90% of ideal processing capacity. Allow for setup and interruptions.',
    '目標需要至少九成的理想加工產能，請預留啟動及中斷時間。'));
  if (research || (data.items[item].tier ?? 1) > tier) warnings.push(tr('The product requires research or a floor unavailable at the starting tier.',
    '起始層級尚未解鎖此產品所需的研究或樓層。'));
  if (inspect) warnings.push(tr('One eligible return rules out 100% acceptance. The estimate includes a final inspector.',
    '只要有一件計分產品遭退貨，就無法達到 100% 良率。估算已計入末端檢驗站。'));
  else if (defects > 0 && minQuality >= (1 - defects) * 100) warnings.push(tr(
    'The minimum acceptance rate meets or exceeds the expected yield of the final processing step alone, before inspection or upgrades.',
    '最低交貨良率已達或超過末道加工的預期良率，此估計尚未考慮檢驗或升級。'));
  if (qcResearch) {
    const sales = data.milestones.first_customers.target;
    warnings.push(tr(`Inspection needs quality research. The lab requires $${sales} in sales and is included in the estimate.`,
      `檢驗站需要品質管制研究。研究室須先達到 ${sales} 元銷售額才能解鎖，估算已計入研究室。`));
  }
  if (cap < equipment) warnings.push(tr(`The $${cap} capital limit falls short by $${equipment - cap}.`,
    `資本預算 ${cap} 元，尚差 ${equipment - cap} 元。`));
  if (cash < equipment) warnings.push(tr(`Starting cash of $${cash} cannot buy all this equipment. Credit covers materials only.`,
    `起始現金 ${cash} 元不足以買齊設備。信用額度只適用於物料。`));
  else if (reserve <= bom.rawCost) warnings.push(tr(
    `Only $${reserve} remains including credit. Raw materials average $${bom.rawCost.toFixed(2)} per unit before operating costs. Allow for startup inventory.`,
    `含信用額度僅餘 ${reserve} 元。每件平均原料成本為 ${bom.rawCost.toFixed(2)} 元，尚須預留運轉成本及啟動存貨。`));
  return { equipment, capacity, needed, warnings };
}

export function updateExerciseReview(form: HTMLFormElement) {
  const box = form.querySelector<HTMLElement>('[data-exercise-review]')!;
  box.hidden = true;
  const fd = new FormData(form);
  const challenge = fd.has('challengeItem');
  if (!challenge && !fd.has('manufacturedOnly')) return;
  const item = String(fd.get(challenge ? 'challengeItem' : 'deliveryItem'));
  const quantity = Number(fd.get(challenge ? 'challengeQuantity' : 'deliveryQuantity'));
  const minutes = Number(fd.get('duration'));
  if (!recipeFor(data, item) || !(quantity > 0) || !(minutes > 0)) return;
  let scenario: Scenario | undefined;
  try { scenario = readScenario(fd); } catch (e) {
    box.textContent = (e as Error).message;
    box.hidden = false;
    return;
  }
  const { equipment, capacity, needed, warnings } = referenceLine({
    item, quantity, minutes, scenario, minQuality: Number(fd.get('challengeQuality')), tier: Number(fd.get('startTier')),
    credit: Number(fd.get('creditLimit')), defects: Number(fd.get('defectRate')),
  });
  box.innerHTML = `<strong>${tr('Instructor estimate', '教師試算')}</strong>
    <p>${tr(`Target ${needed.toFixed(2)}/min · Processor capacity ${capacity.toFixed(2)}/min · Equipment $${equipment}`,
      `目標每分鐘 ${needed.toFixed(2)} 件 · 加工上限每分鐘 ${capacity.toFixed(2)} 件 · 設備 ${equipment} 元`)}</p>
    <p class="muted">${tr('One level 1 machine per processor type, one extractor per raw material and one sales dock. Assumes continuous processing. Excludes transport, land, startup time, defects and downtime.',
      '每種加工設備各一台（等級一），每種原料各一台採集機，另加一座銷售站。假設連續加工，未計運輸、土地、啟動時間、瑕疵及停機。')}</p>
    ${warnings.map(w => `<p class="warn">${safe(w)}</p>`).join('')}`;
  box.hidden = false;
}

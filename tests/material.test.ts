import { describe, expect, it } from 'vitest';
import { DEFAULT_DATA, applyAction, canBuild, createGame, deserialize, getEntity, kpis, marketQuote, milestoneProgress, salesRate, serialize, step, stepMany, type MapDef } from '../src/engine';

const data = DEFAULT_DATA;
const map = (cash: number): MapDef => ({
  id: 'material-test', name: 'Material test', width: 12, height: 8, startCash: cash,
  deposits: [0, 1].flatMap((dx) => [0, 1].map((dy) => ({ x: 1 + dx, y: 1 + dy, item: 'steel_scrap' }))),
  blocked: [],
});

describe('raw material cost', () => {
  it('charges the buy price for every unit an extractor releases', () => {
    const s = createGame(map(1000), 1, {});
    applyAction(s, data, { type: 'place', machine: 'extractor', x: 1, y: 1, dir: 0 });
    applyAction(s, data, { type: 'place', machine: 'conveyor', x: 3, y: 1, dir: 0 });
    const before = s.cash;
    stepMany(s, data, 100);
    const bought = s.stats.materialCost;
    expect(bought).toBeGreaterThan(0);
    expect(bought).toBe(bought | 0);
    // Cash pays for the material as well as running and holding costs.
    expect(before - s.cash).toBeCloseTo(bought + s.stats.runningCost + s.stats.holdingCost, 5);
    expect(kpis(s, data).profit).toBeCloseTo(-(s.stats.buildCost + s.stats.runningCost + s.stats.holdingCost + bought), 5);
  });

  it('a lower release limit buys less material', () => {
    const run = (perMin: number | null) => {
      const s = createGame(map(1000), 1, {});
      applyAction(s, data, { type: 'place', machine: 'extractor', x: 1, y: 1, dir: 0 });
      for (let x = 3; x < 11; x++) applyAction(s, data, { type: 'place', machine: 'conveyor', x, y: 1, dir: 0 });
      applyAction(s, data, { type: 'place', machine: 'sales_dock', x: 9, y: 3, dir: 0 });
      if (perMin) applyAction(s, data, { type: 'setRate', x: 1, y: 1, perMin });
      stepMany(s, data, 300);
      return s.stats.materialCost;
    };
    expect(run(10)).toBeLessThan(run(null));
  });

  it('waits when there is no cash, and the cost survives a save', () => {
    const s = createGame(map(50), 1, {});
    applyAction(s, data, { type: 'place', machine: 'extractor', x: 1, y: 1, dir: 0 });
    expect(s.cash).toBe(0);
    stepMany(s, data, 30);
    const e = getEntity(s, 1, 1)!;
    expect(e.status).toBe('noCash');
    expect(e.outBuf).toHaveLength(0);
    expect(s.stats.materialCost).toBe(0);
    const old = JSON.parse(serialize(s));
    delete old.stats.materialCost;
    expect(deserialize(JSON.stringify(old)).stats.materialCost).toBe(0);
  });
});

describe('market demand', () => {
  it('prices a sale exactly one minute later at full price and discounts another in the same tick', () => {
    const s = createGame(map(1000), 1, { demand: { steel_billet: 1 } });
    const item = 'steel_billet';
    for (const y of [1, 4]) {
      expect(applyAction(s, data, { type: 'place', machine: 'conveyor', x: 1, y, dir: 0 }).ok).toBe(true);
      expect(applyAction(s, data, { type: 'place', machine: 'sales_dock', x: 2, y, dir: 0 }).ok).toBe(true);
    }
    const ready = (y: number) => {
      getEntity(s, 1, y)!.belt = { item, birth: s.tick, progress: data.beltTicks };
    };
    ready(1);
    stepMany(s, data, 60 * data.tickRate - 1);
    expect(marketQuote(s, data, item).nextPrice).toBe(1.2);
    step(s, data);
    expect(marketQuote(s, data, item)).toMatchObject({ nextPrice: 4, fullSales: 1 });
    ready(1);
    ready(4);
    step(s, data);
    expect(s.stats.recentSales.map(sale => sale.full)).toEqual([true, false]);
    expect(s.stats.revenue).toBeCloseTo(9.2);
  });

  it('counts the oldest completed tick in both throughput windows', () => {
    const s = createGame(map(1000));
    s.tick = 619;
    for (let tick = 19; tick < s.tick; tick += 10) s.stats.recentSales.push({ tick, item: 'steel_scrap' });
    expect(salesRate(s, data, 60)).toBe(60);
    expect(salesRate(s, data, 30, 'steel_scrap')).toBe(60);
    step(s, data);
    expect(salesRate(s, data, 60)).toBe(59);
    expect(salesRate(s, data, 30, 'steel_scrap')).toBe(58);
  });

  it('quotes exactly what the next good unit earns across docks and after demand recovers', () => {
    const s = createGame(map(1000), 1, { demand: { steel_billet: 1 } });
    for (const y of [2, 5]) {
      expect(applyAction(s, data, { type: 'place', machine: 'conveyor', x: 3, y, dir: 0 }).ok).toBe(true);
      expect(applyAction(s, data, { type: 'place', machine: 'sales_dock', x: 4, y, dir: 0 }).ok).toBe(true);
    }
    const ship = (item: string, y: number, defect = false) => {
      getEntity(s, 3, y)!.belt = { item, birth: s.tick, progress: data.beltTicks, defect };
      const revenue = s.stats.revenue;
      const quote = marketQuote(s, data, item);
      step(s, data);
      expect(s.stats.revenue - revenue).toBeCloseTo(defect ? 0 : quote.nextPrice);
    };
    const quote = () => marketQuote(s, data, 'steel_billet');
    expect(quote()).toEqual({ fullPrice: 4, excessPrice: 1.2, demand: 1, fullSales: 0, excessSales: 0, nextPrice: 4 });
    ship('steel_billet', 2, true);
    expect(quote().fullSales).toBe(0);
    ship('steel_billet', 2);
    expect(quote().nextPrice).toBe(1.2);
    ship('steel_billet', 5);
    ship('steel_sheet', 5);
    expect(quote()).toMatchObject({ nextPrice: 1.2, fullSales: 1, excessSales: 1 });
    stepMany(s, data, 60 * data.tickRate - 2);
    expect(quote()).toMatchObject({ nextPrice: 4, fullSales: 0, excessSales: 1 });
    ship('steel_billet', 5);
  });

  it('reads old full-price sales and honors a zero-demand market', () => {
    const s = createGame(map(1000), 1, { demand: { steel_sheet: 0 } });
    s.stats.recentSales.push({ item: 'steel_billet', tick: 0 });
    expect(marketQuote(s, data, 'steel_billet').fullSales).toBe(1);
    expect(marketQuote(s, data, 'steel_sheet')).toMatchObject({ demand: 0, fullSales: 0, nextPrice: 7 * data.oversupplyPriceFactor });
  });

  it('a line selling at demand keeps the full price', () => {
    // Extractor -> melter -> sales dock: about 30 billets a minute against a demand of 30.
    const s = createGame({ ...map(1000), width: 14 }, 1, {});
    s.milestones.push('first_customers');
    const p = (machine: string, x: number, y: number) => applyAction(s, data, { type: 'place', machine, x, y, dir: 0 });
    p('extractor', 1, 1); p('conveyor', 3, 1); p('conveyor', 4, 1); p('melter', 5, 1);
    p('conveyor', 7, 1); p('conveyor', 8, 1); p('sales_dock', 9, 1);
    stepMany(s, data, 3000);
    const sold = s.stats.sold.steel_billet ?? 0;
    expect(sold).toBeGreaterThan(100);
    expect(s.stats.revenue).toBe(sold * 4);
    expect(kpis(s, data).operatingProfit).toBeGreaterThan(0);
  });
});

describe('research lab', () => {
  const line = (sink: string) => {
    const s = createGame({ ...map(1000), width: 14 }, 1, {});
    s.milestones.push('first_customers');
    const p = (machine: string, x: number, y: number) => applyAction(s, data, { type: 'place', machine, x, y, dir: 0 });
    p('extractor', 1, 1); p('conveyor', 3, 1); p('conveyor', 4, 1); p('melter', 5, 1);
    p('conveyor', 7, 1); p('conveyor', 8, 1); p(sink, 9, 1);
    stepMany(s, data, 1200);
    return s;
  };

  it('turns made goods into research points: half the sale price each', () => {
    const s = line('research_lab');
    expect(s.stats.labUnits).toBeGreaterThan(20);
    // Product bonus on top of the funded base rate.
    expect(s.rp - s.stats.labBasePoints).toBeCloseTo(s.stats.labUnits * 4 * 0.5, 5);
    expect(s.stats.revenue).toBe(0);
  });

  it('sales no longer give research points', () => {
    const s = line('sales_dock');
    expect(s.stats.revenue).toBeGreaterThan(0);
    expect(s.rp).toBe(0);
  });

  it('does not accept raw materials', () => {
    const s = createGame({ ...map(1000), width: 14 }, 1, {});
    s.milestones.push('first_customers');
    const p = (machine: string, x: number, y: number) => applyAction(s, data, { type: 'place', machine, x, y, dir: 0 });
    p('extractor', 1, 1); p('conveyor', 3, 1); p('conveyor', 4, 1); p('research_lab', 5, 1);
    stepMany(s, data, 600);
    expect(s.rp).toBeCloseTo(s.stats.labBasePoints, 5);
    expect(s.stats.labUnits).toBe(0);
  });

  const labs = (cash: number, count: number, level = 1) => {
    const s = createGame({ ...map(cash), deposits: [] }, 1, {});
    s.milestones.push('first_customers');
    for (let i = 0; i < count; i++) {
      expect(applyAction(s, data, { type: 'place', machine: 'research_lab', x: 1 + 3 * i, y: 4, dir: 0 }).ok).toBe(true);
      for (let l = 1; l < level; l++) expect(applyAction(s, data, { type: 'upgrade', x: 1 + 3 * i, y: 4 }).ok).toBe(true);
    }
    return s;
  };

  it('makes base research points while its running cost is paid', () => {
    const s = labs(1000, 1);
    const cash = s.cash;
    stepMany(s, data, 600); // one minute
    expect(s.rp).toBeCloseTo(10, 5);
    expect(cash - s.cash).toBeCloseTo(20, 5);
    expect(s.stats.runningCost).toBeCloseTo(20, 5);
  });

  it('adds up across labs, and an upgrade raises both rate and cost', () => {
    const two = labs(2000, 2);
    stepMany(two, data, 600);
    expect(two.rp).toBeCloseTo(20, 5);
    const up = labs(2000, 1, 3);
    const cash = up.cash;
    stepMany(up, data, 600);
    expect(up.rp).toBeCloseTo(30, 5);
    expect(cash - up.cash).toBeCloseTo(60, 5);
  });

  it('pauses without cash and charges nothing', () => {
    const s = labs(150, 1);
    expect(s.cash).toBe(0);
    stepMany(s, data, 600);
    expect(s.rp).toBe(0);
    expect(s.cash).toBe(0);
    expect(Object.values(s.entities)[0].status).toBe('noCash');
  });
});

describe('milestones', () => {
  it('keeps the research lab locked until the first $300 of sales', () => {
    const s = createGame({ ...map(1000), width: 14 }, 1, {});
    const p = (machine: string, x: number, y: number) => applyAction(s, data, { type: 'place', machine, x, y, dir: 0 });
    expect(canBuild(s, data.machines.research_lab)).toBe(false);
    expect(p('research_lab', 9, 4).ok).toBe(false);
    p('extractor', 1, 1); p('conveyor', 3, 1); p('conveyor', 4, 1); p('melter', 5, 1);
    p('conveyor', 7, 1); p('conveyor', 8, 1); p('sales_dock', 9, 1);
    let minutes = 0;
    while (!s.milestones.includes('first_customers') && minutes < 10) {
      stepMany(s, data, 600);
      minutes += 1;
    }
    // A basic billet line gets there in a few minutes.
    expect(minutes).toBeGreaterThanOrEqual(2);
    expect(minutes).toBeLessThanOrEqual(4);
    expect(s.stats.revenue).toBeGreaterThanOrEqual(300);
    expect(milestoneProgress(s, data, 'first_customers').done).toBe(true);
    expect(p('research_lab', 9, 4).ok).toBe(true);
  });

  it('survives a save and load, and old saves start with none', () => {
    const s = createGame(map(1000), 1, {});
    s.milestones.push('first_customers');
    expect(deserialize(serialize(s)).milestones).toEqual(['first_customers']);
    const old = JSON.parse(serialize(s));
    delete old.milestones;
    expect(deserialize(JSON.stringify(old)).milestones).toEqual([]);
  });

  it('practice levels follow their own allowed list', () => {
    const s = createGame(map(1000), 1, { allowed: ['research_lab'] });
    expect(canBuild(s, data.machines.research_lab)).toBe(true);
  });
});

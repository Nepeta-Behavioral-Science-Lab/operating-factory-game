// Game content definitions. All names, numbers and recipes are original to this game.
// Ratios, speeds and prices are placeholders to be tuned in play-testing.

export type ItemKind = 'raw' | 'part' | 'product';

export interface ItemDef {
  id: string;
  name: string;
  kind: ItemKind;
  /** Base sale price in game dollars. */
  price: number;
  /** Market demand (units per minute) that sells at full price. */
  demandPerMin: number;
  /** Raw materials only: price paid for each unit an extractor releases. */
  buyPrice?: number;
  /** Tier (and floor) the item belongs to. Defaults to 1. */
  tier?: number;
  color: string;
}

export interface RecipeDef {
  id: string;
  name: string;
  inputs: Record<string, number>;
  outputs: Record<string, number>;
  /** Base processing time in ticks. */
  ticks: number;
  /** Research node that unlocks this recipe; undefined means available from the start. */
  research?: string;
}

export type MachineKind = 'extractor' | 'converter' | 'seller' | 'conveyor' | 'splitter' | 'merger' | 'inspector' | 'lab' | 'elevator' | 'purchaser';

export interface MachineDef {
  id: string;
  name: string;
  kind: MachineKind;
  cost: number;
  /** Running cost in game dollars per minute while placed. */
  runCostPerMin: number;
  /** Recipes this machine can run (converters only). The first unlocked one is the default. */
  recipes?: string[];
  /** Ticks per extracted unit for each covered deposit cell (extractors), or per inspected unit (inspectors). */
  extractTicks?: number;
  research?: string;
  /** Milestone that must be reached before this machine can be built. */
  milestone?: string;
  /** Square footprint: size x size cells. Defaults to 1. */
  size?: number;
  /** Rectangular footprint when facing right: w cells along the flow, h cells across it.
   *  Overrides `size`. The footprint turns with the machine. */
  w?: number;
  h?: number;
  /** Short label drawn on the machine. */
  label: string;
  color: string;
  /** Build panel tab this machine is listed under. */
  category: string;
  /** Factory floor where this machine can be built; undefined means any floor. */
  floor?: number;
  /** Freight elevators: the floor they deliver to, relative to the floor they stand on (1 up, -1 down). */
  lift?: 1 | -1;
}

export interface ResearchDef {
  id: string;
  name: string;
  description: string;
  cost: number;
  requires: string[];
  /** Milestone that must be reached before this can be researched. */
  milestone?: string;
  /** Multiplier applied to conveyor speed when researched. */
  beltSpeed?: number;
  /** Multiplier applied to all machine speeds when researched. */
  machineSpeed?: number;
}

/** What a milestone measures: total sales revenue, or units sold to customers. */
export type MilestoneMetric = 'revenue' | 'unitsSold';

/** An achievement reached by playing, not bought with research points. Reaching it unlocks machines
 *  whose `milestone` names it. Useful for things research depends on, such as the research lab. */
export interface MilestoneDef {
  id: string;
  name: string;
  description: string;
  metric: MilestoneMetric;
  target: number;
}

/** A tab in the Build panel. Machines list under their category in data order. */
export interface CategoryDef {
  id: string;
  name: string;
}

/** A factory floor. The Build panel shows only the machines of the current floor. */
export interface FloorDef {
  id: number;
  name: string;
  /** Milestone that opens this floor for building; undefined means open from the start. */
  milestone?: string;
}

/** A tier a competition or free game can start at, with what is already done by then. */
export interface StartTierDef {
  tier: number;
  /** Starting cash; undefined keeps the map's own. */
  cash?: number;
  /** Research already done. */
  research: string[];
  /** Milestones already reached. */
  milestones: string[];
}

export interface GameData {
  tickRate: number;
  items: Record<string, ItemDef>;
  recipes: Record<string, RecipeDef>;
  machines: Record<string, MachineDef>;
  research: Record<string, ResearchDef>;
  milestones: Record<string, MilestoneDef>;
  /** Build panel tabs, in display order. */
  categories: CategoryDef[];
  /** Factory floors, in display order. */
  floors: FloorDef[];
  /** Tiers a game can start at, lowest first. */
  startTiers: StartTierDef[];
  /** Ticks for a freight elevator to carry an item to the other floor. */
  liftTicks: number;
  /** Ticks for an item to cross one conveyor cell at base speed. */
  beltTicks: number;
  /** Holding cost in game dollars per item per second of work in progress. */
  holdingCostPerItemSec: number;
  /** Running cost (runCostPerMin) is set at 0.5% of a machine's price per minute while it works,
   *  in steps of $0.50 and at least $0.50 (the research lab has its own per-level fee).
   *  Share of a machine's running cost (runCostPerMin) charged while it stands idle, starved, blocked
   *  or broken; the full cost is charged only while it works. */
  idleCostShare: number;
  /** Share of the price paid for units sold above market demand. */
  oversupplyPriceFactor: number;
  /** Research points earned per game dollar of revenue. */
  researchPerRevenue: number;
  /** Research points a funded research lab makes per minute at level 1; each level adds the same again.
   *  The lab's running cost (runCostPerMin) is also charged per level, and only while there is cash to pay it. */
  labRpPerMinPerLevel: number;
  /** Research points a research lab gives per dollar of the sale price of each unit it studies. */
  labPointsPerDollar: number;
  /** A purchasing dock pays this multiple of an item's sale price for each unit it buys. */
  purchaseMarkup: number;
  /** Refund share when a machine is removed. */
  refundRate: number;
  maxLevel: number;
}

const list = <T extends { id: string }>(arr: T[]): Record<string, T> =>
  Object.fromEntries(arr.map((x) => [x.id, x]));

export const DEFAULT_DATA: GameData = {
  tickRate: 10,
  beltTicks: 5,
  liftTicks: 15,
  holdingCostPerItemSec: 0.005,
  idleCostShare: 0,
  oversupplyPriceFactor: 0.3,
  // Research points come from the research lab, not from sales.
  researchPerRevenue: 0,
  labRpPerMinPerLevel: 10,
  labPointsPerDollar: 0.5,
  purchaseMarkup: 1.5,
  refundRate: 0.5,
  maxLevel: 5,
  milestones: list<MilestoneDef>([
    { id: 'first_customers', name: 'First customers', description: 'Earn $300 from sales. Unlocks the research lab.', metric: 'revenue', target: 300 },
    { id: 'regional_supplier', name: 'Regional supplier', description: 'Earn $10,000 from sales. Opens floor 2 and electronics research.', metric: 'revenue', target: 10000 },
    { id: 'national_brand', name: 'National brand', description: 'Earn $60,000 from sales. Opens floor 3 and e-mobility research.', metric: 'revenue', target: 60000 },
  ]),
  startTiers: [
    { tier: 1, research: [], milestones: [] },
    {
      tier: 2, cash: 6000,
      research: ['rods_bolts', 'welding', 'quality_control', 'fast_belts', 'tuning_1', 'woodworking', 'electronics'],
      milestones: ['first_customers', 'regional_supplier'],
    },
    {
      tier: 3, cash: 20000,
      research: ['rods_bolts', 'welding', 'quality_control', 'fast_belts', 'tuning_1', 'woodworking', 'electronics', 'semiconductors', 'computing', 'batteries'],
      milestones: ['first_customers', 'regional_supplier', 'national_brand'],
    },
  ],
  categories: [
    { id: 'logistics', name: 'Logistics' },
    { id: 'metal', name: 'Metal' },
    { id: 'wood', name: 'Wood' },
    { id: 'electronics', name: 'Electronics' },
    { id: 'mobility', name: 'Mobility' },
    { id: 'assembly', name: 'Assembly' },
    { id: 'trade', name: 'Sales & R&D' },
  ],
  floors: [
    { id: 1, name: 'Floor 1' },
    { id: 2, name: 'Floor 2', milestone: 'regional_supplier' },
    { id: 3, name: 'Floor 3', milestone: 'national_brand' },
  ],
  items: list<ItemDef>([
    // Floor 1, metal shop
    { id: 'steel_scrap', name: 'Steel scrap', kind: 'raw', price: 1, buyPrice: 1, demandPerMin: 60, color: '#8a8f98' },
    { id: 'steel_billet', name: 'Steel billet', kind: 'part', price: 4, demandPerMin: 30, color: '#b0563a' },
    { id: 'steel_sheet', name: 'Steel sheet', kind: 'part', price: 7, demandPerMin: 30, color: '#6d9fd1' },
    { id: 'steel_rod', name: 'Steel rod', kind: 'part', price: 6, demandPerMin: 20, color: '#4b6c8f' },
    { id: 'bolt', name: 'Bolt', kind: 'part', price: 2, demandPerMin: 60, color: '#d9c05a' },
    { id: 'frame', name: 'Frame', kind: 'part', price: 40, demandPerMin: 6, color: '#2f5f8a' },
    { id: 'storage_shelf', name: 'Storage shelf', kind: 'product', price: 80, demandPerMin: 8, color: '#1f7a6b' },
    // Floor 2, wood shop
    { id: 'timber', name: 'Timber', kind: 'raw', price: 2, buyPrice: 2, demandPerMin: 40, color: '#7a5230' },
    { id: 'pine_resin', name: 'Pine resin', kind: 'raw', price: 1, buyPrice: 1, demandPerMin: 40, color: '#e0a83a' },
    { id: 'plank', name: 'Plank', kind: 'part', price: 4, demandPerMin: 30, color: '#c99a5b' },
    { id: 'glue', name: 'Glue', kind: 'part', price: 4, demandPerMin: 20, color: '#f2e6b3' },
    { id: 'board', name: 'Board', kind: 'part', price: 16, demandPerMin: 10, color: '#a87a44' },
    { id: 'chair', name: 'Chair', kind: 'product', price: 90, demandPerMin: 6, color: '#8c4a2f' },
    { id: 'desk', name: 'Desk', kind: 'product', price: 170, demandPerMin: 4, color: '#5a3b22' },
    // Floor 2, electronics
    { id: 'silica_sand', name: 'Silica sand', tier: 2, kind: 'raw', price: 1, buyPrice: 1, demandPerMin: 60, color: '#d9c48f' },
    { id: 'copper_ore', name: 'Copper ore', tier: 2, kind: 'raw', price: 2, buyPrice: 2, demandPerMin: 60, color: '#b8693a' },
    { id: 'polymer_pellets', name: 'Polymer pellets', tier: 2, kind: 'raw', price: 1, buyPrice: 1, demandPerMin: 60, color: '#6fb3d9' },
    { id: 'copper_wire', name: 'Copper wire', tier: 2, kind: 'part', price: 2, demandPerMin: 60, color: '#d9813a' },
    { id: 'silicon_wafer', name: 'Silicon wafer', tier: 2, kind: 'part', price: 12, demandPerMin: 15, color: '#7d8fb3' },
    { id: 'plastic_casing', name: 'Plastic casing', tier: 2, kind: 'part', price: 6, demandPerMin: 30, color: '#e8ecef' },
    { id: 'chip', name: 'Chip', tier: 2, kind: 'part', price: 15, demandPerMin: 20, color: '#2d3640' },
    { id: 'circuit_board', name: 'Circuit board', tier: 2, kind: 'part', price: 70, demandPerMin: 8, color: '#2f8f4e' },
    { id: 'electric_motor', name: 'Electric motor', tier: 2, kind: 'part', price: 45, demandPerMin: 10, color: '#4a6c8c' },
    { id: 'desk_fan', name: 'Desk fan', tier: 2, kind: 'product', price: 220, demandPerMin: 6, color: '#3a9bb8' },
    { id: 'radio', name: 'Radio', tier: 2, kind: 'product', price: 260, demandPerMin: 6, color: '#b8533a' },
    { id: 'laptop', name: 'Laptop', tier: 2, kind: 'product', price: 700, demandPerMin: 4, color: '#59626d' },
    // Floor 3, e-mobility and robots
    { id: 'bauxite', name: 'Bauxite', tier: 3, kind: 'raw', price: 2, buyPrice: 2, demandPerMin: 60, color: '#b5523b' },
    { id: 'lithium_brine', name: 'Lithium brine', tier: 3, kind: 'raw', price: 3, buyPrice: 3, demandPerMin: 60, color: '#7fd0d9' },
    { id: 'latex', name: 'Latex', tier: 3, kind: 'raw', price: 2, buyPrice: 2, demandPerMin: 60, color: '#efe9d6' },
    { id: 'aluminium_ingot', name: 'Aluminium ingot', tier: 3, kind: 'part', price: 10, demandPerMin: 20, color: '#c3ccd6' },
    { id: 'battery_cell', name: 'Battery cell', tier: 3, kind: 'part', price: 14, demandPerMin: 20, color: '#3f9a5a' },
    { id: 'tire', name: 'Tire', tier: 3, kind: 'part', price: 12, demandPerMin: 15, color: '#2b2b2b' },
    { id: 'battery_pack', name: 'Battery pack', tier: 3, kind: 'part', price: 220, demandPerMin: 4, color: '#2f6b48' },
    { id: 'servo', name: 'Servo', tier: 3, kind: 'part', price: 110, demandPerMin: 6, color: '#d99a2b' },
    { id: 'chassis', name: 'Chassis', tier: 3, kind: 'part', price: 180, demandPerMin: 3, color: '#6b7682' },
    { id: 'e_scooter', name: 'E-scooter', tier: 3, kind: 'product', price: 950, demandPerMin: 5, color: '#2bb3a3' },
    { id: 'robot_arm', name: 'Robot arm', tier: 3, kind: 'product', price: 1600, demandPerMin: 3, color: '#e08a1e' },
    { id: 'e_car', name: 'E-car', tier: 3, kind: 'product', price: 4800, demandPerMin: 2, color: '#2f6fd1' },
  ]),
  recipes: list<RecipeDef>([
    { id: 'melt', name: 'Melt scrap', inputs: { steel_scrap: 2 }, outputs: { steel_billet: 1 }, ticks: 20 },
    { id: 'roll', name: 'Roll sheet', inputs: { steel_billet: 1 }, outputs: { steel_sheet: 1 }, ticks: 30 },
    { id: 'draw_rod', name: 'Draw rod', inputs: { steel_billet: 1 }, outputs: { steel_rod: 1 }, ticks: 20, research: 'rods_bolts' },
    { id: 'head_bolts', name: 'Make bolts', inputs: { steel_rod: 1 }, outputs: { bolt: 4 }, ticks: 20, research: 'rods_bolts' },
    { id: 'weld_frame', name: 'Weld frame', inputs: { steel_sheet: 2, bolt: 4 }, outputs: { frame: 1 }, ticks: 50, research: 'welding' },
    { id: 'assemble_shelf', name: 'Storage shelf', inputs: { frame: 1, steel_sheet: 2 }, outputs: { storage_shelf: 1 }, ticks: 40, research: 'welding' },
    { id: 'saw', name: 'Saw planks', inputs: { timber: 1 }, outputs: { plank: 3 }, ticks: 30, research: 'woodworking' },
    { id: 'cook_glue', name: 'Cook glue', inputs: { pine_resin: 2 }, outputs: { glue: 1 }, ticks: 30, research: 'woodworking' },
    { id: 'press_board', name: 'Press board', inputs: { plank: 2, glue: 1 }, outputs: { board: 1 }, ticks: 40, research: 'woodworking' },
    { id: 'assemble_chair', name: 'Chair', inputs: { plank: 4, bolt: 8, glue: 1 }, outputs: { chair: 1 }, ticks: 60, research: 'woodworking' },
    { id: 'assemble_desk', name: 'Desk', inputs: { board: 2, frame: 1, bolt: 8 }, outputs: { desk: 1 }, ticks: 80, research: 'woodworking' },
    { id: 'draw_wire', name: 'Draw wire', inputs: { copper_ore: 1 }, outputs: { copper_wire: 3 }, ticks: 20, research: 'electronics' },
    { id: 'mold_casing', name: 'Mould casing', inputs: { polymer_pellets: 2 }, outputs: { plastic_casing: 1 }, ticks: 30, research: 'electronics' },
    { id: 'wind_motor', name: 'Wind motor', inputs: { copper_wire: 8, steel_rod: 1, bolt: 2 }, outputs: { electric_motor: 1 }, ticks: 50, research: 'electronics' },
    { id: 'grow_wafer', name: 'Grow wafer', inputs: { silica_sand: 4 }, outputs: { silicon_wafer: 1 }, ticks: 40, research: 'semiconductors' },
    { id: 'etch_chip', name: 'Etch chips', inputs: { silicon_wafer: 1, copper_wire: 2 }, outputs: { chip: 4 }, ticks: 60, research: 'semiconductors' },
    { id: 'print_board', name: 'Print circuit board', inputs: { chip: 2, copper_wire: 4, plastic_casing: 1 }, outputs: { circuit_board: 1 }, ticks: 50, research: 'semiconductors' },
    { id: 'assemble_fan', name: 'Desk fan', inputs: { electric_motor: 1, plastic_casing: 3, bolt: 4 }, outputs: { desk_fan: 1 }, ticks: 60, research: 'electronics' },
    { id: 'assemble_radio', name: 'Radio', inputs: { circuit_board: 1, plastic_casing: 2, copper_wire: 4 }, outputs: { radio: 1 }, ticks: 60, research: 'semiconductors' },
    { id: 'assemble_laptop', name: 'Laptop', inputs: { circuit_board: 2, chip: 4, plastic_casing: 2, steel_sheet: 2 }, outputs: { laptop: 1 }, ticks: 100, research: 'computing' },
    { id: 'smelt_aluminium', name: 'Smelt aluminium', inputs: { bauxite: 2 }, outputs: { aluminium_ingot: 1 }, ticks: 30, research: 'batteries' },
    { id: 'make_cell', name: 'Make battery cell', inputs: { lithium_brine: 2, copper_wire: 1 }, outputs: { battery_cell: 1 }, ticks: 30, research: 'batteries' },
    { id: 'press_tire', name: 'Press tire', inputs: { latex: 3 }, outputs: { tire: 1 }, ticks: 40, research: 'batteries' },
    { id: 'build_pack', name: 'Build battery pack', inputs: { battery_cell: 6, circuit_board: 1, plastic_casing: 1 }, outputs: { battery_pack: 1 }, ticks: 80, research: 'batteries' },
    { id: 'build_servo', name: 'Build servo', inputs: { electric_motor: 1, chip: 2, aluminium_ingot: 1 }, outputs: { servo: 1 }, ticks: 50, research: 'automation' },
    { id: 'build_chassis', name: 'Build chassis', inputs: { aluminium_ingot: 6, frame: 1 }, outputs: { chassis: 1 }, ticks: 100, research: 'e_vehicles' },
    { id: 'assemble_scooter', name: 'E-scooter', inputs: { battery_pack: 1, electric_motor: 1, tire: 2, frame: 1 }, outputs: { e_scooter: 1 }, ticks: 100, research: 'batteries' },
    { id: 'assemble_arm', name: 'Robot arm', inputs: { servo: 4, aluminium_ingot: 3, circuit_board: 1 }, outputs: { robot_arm: 1 }, ticks: 120, research: 'automation' },
    { id: 'assemble_car', name: 'E-car', inputs: { chassis: 1, battery_pack: 4, electric_motor: 2, tire: 4, servo: 2, circuit_board: 1 }, outputs: { e_car: 1 }, ticks: 200, research: 'e_vehicles' },
  ]),
  machines: list<MachineDef>([
    { id: 'conveyor', name: 'Conveyor', kind: 'conveyor', category: 'logistics', cost: 5, runCostPerMin: 0, label: '', color: '#3a3f47' },
    { id: 'extractor', name: 'Extractor', kind: 'extractor', category: 'logistics', size: 2, cost: 50, runCostPerMin: 0.5, extractTicks: 20, label: 'EX', color: '#5c6b3a' },
    { id: 'splitter', name: 'Splitter', kind: 'splitter', category: 'logistics', cost: 20, runCostPerMin: 0, label: 'SP', color: '#5b5f97' },
    { id: 'merger', name: 'Merger', kind: 'merger', category: 'logistics', cost: 20, runCostPerMin: 0, label: 'MG', color: '#3f7f8c' },
    { id: 'inspector', name: 'Inspection station', kind: 'inspector', category: 'assembly', cost: 120, runCostPerMin: 0.5, extractTicks: 8, research: 'quality_control', label: 'QC', color: '#7b3f8c' },
    { id: 'sales_dock', name: 'Sales dock', kind: 'seller', category: 'trade', size: 2, cost: 100, runCostPerMin: 0, label: '$', color: '#2e7d32' },
    { id: 'melter', floor: 1, name: 'Melter', kind: 'converter', category: 'metal', size: 2, cost: 100, runCostPerMin: 0.5, recipes: ['melt'], label: 'ML', color: '#a5402d' },
    { id: 'roller', floor: 1, name: 'Roller', kind: 'converter', category: 'metal', size: 2, cost: 150, runCostPerMin: 1, recipes: ['roll'], label: 'RL', color: '#3d6fa3' },
    { id: 'rod_drawer', floor: 1, name: 'Rod drawer', kind: 'converter', category: 'metal', w: 3, h: 1, cost: 150, runCostPerMin: 1, recipes: ['draw_rod'], research: 'rods_bolts', label: 'RD', color: '#35577a' },
    { id: 'bolt_header', floor: 1, name: 'Bolt header', kind: 'converter', category: 'metal', cost: 150, runCostPerMin: 1, recipes: ['head_bolts'], research: 'rods_bolts', label: 'BH', color: '#9c8a2e' },
    { id: 'welder', floor: 1, name: 'Welder', kind: 'converter', category: 'metal', w: 2, h: 3, cost: 300, runCostPerMin: 1.5, recipes: ['weld_frame'], research: 'welding', label: 'WD', color: '#274d73' },
    { id: 'assembly_bench', floor: 1, name: 'Assembly bench', kind: 'converter', category: 'assembly', size: 3, cost: 250, runCostPerMin: 1.5, recipes: ['assemble_shelf', 'assemble_chair', 'assemble_desk'], research: 'welding', label: 'AB', color: '#1f6b5e' },
    { id: 'sawmill', floor: 1, name: 'Sawmill', kind: 'converter', category: 'wood', w: 3, h: 2, cost: 150, runCostPerMin: 1, recipes: ['saw'], research: 'woodworking', label: 'SW', color: '#6b4626' },
    { id: 'glue_cooker', floor: 1, name: 'Glue cooker', kind: 'converter', category: 'wood', w: 1, h: 2, cost: 120, runCostPerMin: 0.5, recipes: ['cook_glue'], research: 'woodworking', label: 'GC', color: '#b08a2a' },
    { id: 'board_press', floor: 1, name: 'Board press', kind: 'converter', category: 'wood', size: 2, cost: 200, runCostPerMin: 1, recipes: ['press_board'], research: 'woodworking', label: 'BP', color: '#8a6234' },
    // Floor 2, electronics
    { id: 'wire_drawer', floor: 2, name: 'Wire drawer', kind: 'converter', category: 'electronics', w: 4, h: 1, cost: 400, runCostPerMin: 2, recipes: ['draw_wire'], research: 'electronics', label: 'WR', color: '#b3622b' },
    { id: 'injection_molder', floor: 2, name: 'Injection molder', kind: 'converter', category: 'electronics', w: 2, h: 3, cost: 500, runCostPerMin: 2.5, recipes: ['mold_casing'], research: 'electronics', label: 'IM', color: '#3f86b3' },
    { id: 'motor_winder', floor: 2, name: 'Motor winder', kind: 'converter', category: 'electronics', size: 2, cost: 800, runCostPerMin: 4, recipes: ['wind_motor'], research: 'electronics', label: 'MW', color: '#4a6c8c' },
    { id: 'crystal_furnace', floor: 2, name: 'Crystal furnace', kind: 'converter', category: 'electronics', size: 3, cost: 1200, runCostPerMin: 6, recipes: ['grow_wafer'], research: 'semiconductors', label: 'CF', color: '#6a5fb3' },
    { id: 'chip_fab', floor: 2, name: 'Chip fab', kind: 'converter', category: 'electronics', w: 4, h: 2, cost: 1800, runCostPerMin: 9, recipes: ['etch_chip'], research: 'semiconductors', label: 'CH', color: '#2d3640' },
    { id: 'board_printer', floor: 2, name: 'Board printer', kind: 'converter', category: 'electronics', w: 2, h: 4, cost: 1200, runCostPerMin: 6, recipes: ['print_board'], research: 'semiconductors', label: 'BP', color: '#2f8f4e' },
    { id: 'electronics_bench', floor: 2, name: 'Electronics bench', kind: 'converter', category: 'assembly', w: 4, h: 3, cost: 1500, runCostPerMin: 7.5, recipes: ['assemble_fan', 'assemble_radio', 'assemble_laptop'], research: 'electronics', label: 'EB', color: '#2b7a8c' },
    // Floor 3, e-mobility and robots
    { id: 'smelter', floor: 3, name: 'Smelter', kind: 'converter', category: 'mobility', size: 3, cost: 2000, runCostPerMin: 10, recipes: ['smelt_aluminium'], research: 'batteries', label: 'SM', color: '#a04a35' },
    { id: 'cell_line', floor: 3, name: 'Cell line', kind: 'converter', category: 'mobility', w: 5, h: 2, cost: 2400, runCostPerMin: 12, recipes: ['make_cell'], research: 'batteries', label: 'CL', color: '#3f9a5a' },
    { id: 'tire_press', floor: 3, name: 'Tire press', kind: 'converter', category: 'mobility', size: 2, cost: 1200, runCostPerMin: 6, recipes: ['press_tire'], research: 'batteries', label: 'TP', color: '#3a3a3a' },
    { id: 'pack_assembler', floor: 3, name: 'Pack assembler', kind: 'converter', category: 'mobility', w: 3, h: 2, cost: 2800, runCostPerMin: 14, recipes: ['build_pack'], research: 'batteries', label: 'PA', color: '#2f6b48' },
    { id: 'servo_bench', floor: 3, name: 'Servo bench', kind: 'converter', category: 'mobility', w: 2, h: 3, cost: 2400, runCostPerMin: 12, recipes: ['build_servo'], research: 'automation', label: 'SV', color: '#d99a2b' },
    { id: 'chassis_jig', floor: 3, name: 'Chassis jig', kind: 'converter', category: 'mobility', size: 4, cost: 4000, runCostPerMin: 20, recipes: ['build_chassis'], research: 'e_vehicles', label: 'CJ', color: '#5b6672' },
    { id: 'final_line', floor: 3, name: 'Final assembly line', kind: 'converter', category: 'assembly', w: 6, h: 3, cost: 6000, runCostPerMin: 30, recipes: ['assemble_scooter', 'assemble_arm', 'assemble_car'], research: 'batteries', label: 'FA', color: '#2f5fa8' },
    { id: 'lift_up', name: 'Freight elevator (up)', kind: 'elevator', category: 'logistics', lift: 1, cost: 150, runCostPerMin: 1, label: 'UP', color: '#4f5d6e' },
    { id: 'lift_down', name: 'Freight elevator (down)', kind: 'elevator', category: 'logistics', lift: -1, cost: 150, runCostPerMin: 1, label: 'DN', color: '#4f5d6e' },
    { id: 'purchasing_dock', name: 'Purchasing dock', kind: 'purchaser', category: 'trade', size: 2, cost: 150, runCostPerMin: 1, extractTicks: 10, label: 'PD', color: '#7a5c2e' },
    { id: 'research_lab', name: 'Research lab', kind: 'lab', category: 'trade', size: 2, cost: 150, runCostPerMin: 20, extractTicks: 10, milestone: 'first_customers', label: 'LB', color: '#6a3f9c' },
  ]),
  research: list<ResearchDef>([
    { id: 'rods_bolts', name: 'Rods and bolts', description: 'Unlocks the rod drawer and bolt header.', cost: 20, requires: [] },
    { id: 'welding', name: 'Welding', description: 'Unlocks the welder, assembly bench and storage shelves.', cost: 60, requires: ['rods_bolts'] },
    { id: 'quality_control', name: 'Quality control', description: 'Unlocks the inspection station, which removes defective units before they reach customers. A unit returned by a customer costs 1.5 times its price.', cost: 60, requires: ['rods_bolts'] },
    { id: 'fast_belts', name: 'Faster conveyors', description: 'Travel time per belt cell falls from 0.5 to 0.4 seconds.', cost: 80, requires: ['rods_bolts'], beltSpeed: 1.6 },
    { id: 'tuning_1', name: 'Machine tuning', description: 'Processing speed rises by 25%. Cycle times round up to the next 0.1 second.', cost: 120, requires: ['welding'], machineSpeed: 1.25 },
    { id: 'woodworking', name: 'Woodworking', description: 'Unlocks the sawmill, glue cooker, board press, chairs and desks.', cost: 150, requires: ['welding'] },
    { id: 'electronics', name: 'Electronics', description: 'Unlocks the wire drawer, injection molder, motor winder, electronics bench and desk fans (floor 2).', cost: 1000, requires: ['woodworking'], milestone: 'regional_supplier' },
    { id: 'semiconductors', name: 'Semiconductors', description: 'Unlocks the crystal furnace, chip fab, board printer and radios.', cost: 800, requires: ['electronics'] },
    { id: 'computing', name: 'Computing', description: 'Unlocks laptops on the electronics bench.', cost: 1500, requires: ['semiconductors'] },
    { id: 'batteries', name: 'Batteries', description: 'Unlocks the smelter, cell line, tire press, pack assembler, final assembly line and e-scooters (floor 3).', cost: 4000, requires: ['computing'], milestone: 'national_brand' },
    { id: 'automation', name: 'Automation', description: 'Unlocks the servo bench and robot arms.', cost: 4000, requires: ['batteries'] },
    { id: 'e_vehicles', name: 'E-vehicles', description: 'Unlocks the chassis jig and e-cars.', cost: 8000, requires: ['automation'] },
  ]),
};

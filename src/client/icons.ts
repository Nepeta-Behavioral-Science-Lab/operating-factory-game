// Icons come in packs ("icon mods"). The classic pack is the approved illustration set in
// assets/icons; extra packs live in assets/icon-packs/<id>/ with a pack.json that names them.
// A pack may leave icons out: any missing picture falls back to the classic one.
// Canvas callers select a cached raster variant suited to the actual drawing size.
type IconGroup = 'machines' | 'items';

export interface IconPack {
  id: string;
  name: { en: string; zh: string };
  /** Who or what drew the pack, shown in the menu. */
  credit?: string;
}

interface PackManifest {
  name?: { en?: string; zh?: string };
  credit?: string;
  order?: number;
}

export const CLASSIC_PACK = 'classic';
const PACK_KEY = 'factory-ops-icon-pack';

// File URLs, keyed "pack/group/name-size" (name includes any -horizontal/-vertical suffix).
// `?no-inline` keeps even the smallest rasters as separate files instead of data URLs.
const FILES = new Map<string, string>();
const classicFiles = import.meta.glob<string>('./assets/icons/*/*.webp', { eager: true, query: '?no-inline', import: 'default' });
for (const [path, url] of Object.entries(classicFiles)) {
  const m = /\/icons\/(machines|items)\/([^/]+)\.webp$/.exec(path);
  if (m) FILES.set(`${CLASSIC_PACK}/${m[1]}/${m[2]}`, url);
}
const packFiles = import.meta.glob<string>('./assets/icon-packs/*/*/*.webp', { eager: true, query: '?no-inline', import: 'default' });
for (const [path, url] of Object.entries(packFiles)) {
  const m = /\/icon-packs\/([a-z0-9-]+)\/(machines|items)\/([^/]+)\.webp$/.exec(path);
  if (m && m[1] !== CLASSIC_PACK) FILES.set(`${m[1]}/${m[2]}/${m[3]}`, url);
}
const manifests = import.meta.glob<PackManifest>('./assets/icon-packs/*/pack.json', { eager: true, import: 'default' });

const PACKS: IconPack[] = [{ id: CLASSIC_PACK, name: { en: 'Classic', zh: '經典' } }];
const extra: (IconPack & { order: number })[] = [];
for (const [path, manifest] of Object.entries(manifests)) {
  const id = /\/icon-packs\/([a-z0-9-]+)\/pack\.json$/.exec(path)?.[1];
  if (!id || id === CLASSIC_PACK) continue;
  const en = manifest.name?.en ?? id;
  extra.push({ id, name: { en, zh: manifest.name?.zh ?? en }, credit: manifest.credit, order: manifest.order ?? 0 });
}
extra.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
for (const { order: _order, ...pack } of extra) PACKS.push(pack);

/** The icon packs players can choose from, classic first. */
export function iconPacks(): readonly IconPack[] {
  return PACKS;
}

function loadPack(): string {
  try {
    const saved = globalThis.localStorage?.getItem(PACK_KEY);
    if (saved && PACKS.some((p) => p.id === saved)) return saved;
  } catch {
    /* storage unavailable */
  }
  return CLASSIC_PACK;
}

let activePack = loadPack();

export const getIconPack = () => activePack;

/** Switch to another pack. Callers re-render HTML; canvas drawing picks it up on the next frame. */
export function setIconPack(id: string) {
  if (!PACKS.some((p) => p.id === id)) id = CLASSIC_PACK;
  activePack = id;
  try {
    globalThis.localStorage?.setItem(PACK_KEY, id);
  } catch {
    /* storage unavailable */
  }
}

const MACHINES = new Set([

  "extractor",
  "sales_dock",
  "melter",
  "roller",
  "rod_drawer",
  "bolt_header",
  "welder",
  "assembly_bench",
  "sawmill",
  "glue_cooker",
  "board_press",
  "splitter",
  "merger",
  "inspector",
  "lift_up",
  "lift_down",
  "research_lab",
  "purchasing_dock",
  "wire_drawer",
  "injection_molder",
  "motor_winder",
  "crystal_furnace",
  "chip_fab",
  "board_printer",
  "electronics_bench",
  "smelter",
  "cell_line",
  "tire_press",
  "pack_assembler",
  "servo_bench",
  "chassis_jig",
  "final_line",
]);
const ITEMS = new Set([
  "steel_scrap",
  "steel_billet",
  "steel_sheet",
  "steel_rod",
  "bolt",
  "frame",
  "storage_shelf",
  "timber",
  "pine_resin",
  "plank",
  "glue",
  "board",
  "chair",
  "desk",
  "silica_sand",
  "copper_ore",
  "polymer_pellets",
  "copper_wire",
  "silicon_wafer",
  "plastic_casing",
  "chip",
  "circuit_board",
  "electric_motor",
  "desk_fan",
  "radio",
  "laptop",
  "bauxite",
  "lithium_brine",
  "latex",
  "aluminium_ingot",
  "battery_cell",
  "tire",
  "battery_pack",
  "servo",
  "chassis",
  "robot_arm",
  "e_scooter",
  "e_car",
]);

// These six footprints can draw wider than 128 CSS pixels at maximum zoom.
const LARGE_MACHINES = new Set([
  "assembly_bench",
  "crystal_furnace",
  "electronics_bench",
  "smelter",
  "chassis_jig",
  "final_line",
]);

export type MachineOrientation = 'horizontal' | 'vertical';

const RECTANGULAR_MACHINES = new Set([
  'rod_drawer', 'welder', 'sawmill', 'glue_cooker', 'wire_drawer',
  'injection_molder', 'chip_fab', 'board_printer', 'electronics_bench',
  'cell_line', 'pack_assembler', 'servo_bench', 'final_line',
]);

export function machineIconBox(w: number, h: number, cell: number, scale = w !== h ? 0.84 : w === 1 ? 0.94 : 0.74) {
  return {
    width: w * cell * scale,
    height: h * cell * scale,
    orientation: w === h ? undefined : w > h ? 'horizontal' as const : 'vertical' as const,
  };
}

function iconUrl(group: IconGroup, id: string, size: number): string {
  const name = `${group}/${id}-${size}`;
  return FILES.get(`${activePack}/${name}`) ?? FILES.get(`${CLASSIC_PACK}/${name}`) ?? '';
}

function rasterSize(cssSize: number, maximum: number): number {
  const pixels = cssSize * (window.devicePixelRatio || 1);
  if (pixels <= 32) return 32;
  if (pixels <= 64) return 64;
  if (pixels <= 128) return 128;
  return maximum;
}

// Each source/resolution is decoded once. Rectangular views use their long edge for sizing.
const cache = new Map<string, HTMLImageElement>();

function image(group: IconGroup, id: string, cssSize: number, maximum: number): HTMLImageElement {
  const size = rasterSize(cssSize, maximum);
  const key = `${activePack}:${group}:${id}:${size}`;
  let img = cache.get(key);
  if (!img) {
    img = new Image();
    img.decoding = 'async';
    img.src = iconUrl(group, id, size);
    cache.set(key, img);
  }
  return img;
}

export function machineIcon(type: string, size = 32, orientation?: MachineOrientation): HTMLImageElement | null {
  if (!MACHINES.has(type)) return null;
  if (orientation && RECTANGULAR_MACHINES.has(type)) return image('machines', type + '-' + orientation, size, 256);
  return image('machines', type, size, LARGE_MACHINES.has(type) ? 256 : 128);
}

export function itemIcon(item: string, size = 16): HTMLImageElement | null {
  return ITEMS.has(item) ? image('items', item, size, 128) : null;
}

function iconHtml(group: IconGroup, id: string, size: number, maximum: number): string {
  const sizes = maximum === 256 ? [32, 64, 128, 256] : [32, 64, 128];
  const srcset = sizes.map((pixels) => `${iconUrl(group, id, pixels)} ${pixels}w`).join(', ');
  return `<img class="icon" src="${iconUrl(group, id, rasterSize(size, maximum))}" srcset="${srcset}" sizes="${size}px" width="${size}" height="${size}" decoding="async" alt="">`;
}

export function machineIconHtml(type: string, size = 18): string {
  return MACHINES.has(type) ? iconHtml('machines', type, size, LARGE_MACHINES.has(type) ? 256 : 128) : '';
}

export function itemIconHtml(item: string, size = 16): string {
  return ITEMS.has(item) ? iconHtml('items', item, size, 128) : '';
}

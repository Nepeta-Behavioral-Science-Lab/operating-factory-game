// Writes scripts/icon-pack/icons.json: every picture an icon pack can supply, with a short
// subject description for the image model and the canvas shape the classic pack uses.
// Run from the repository root: npm run icons:list
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_DATA, dimsOf } from '../../src/engine';

// Run from the repository root (the npm script does).
const root = process.cwd();
const classic = join(root, 'src/client/assets/icons');
const data = DEFAULT_DATA;

const list = (items: Record<string, number>) =>
  Object.keys(items).map((id) => data.items[id]?.name.toLowerCase() ?? id).join(', ');

function machineSubject(id: string): string {
  const m = data.machines[id];
  const recipes = (m.recipes ?? []).map((r) => data.recipes[r]).filter(Boolean);
  const work = recipes.length
    ? recipes.map((r) => `turns ${list(r.inputs)} into ${list(r.outputs)}`).join('; ')
    : ({
      extractor: 'pulls raw materials out of the ground and puts them on a conveyor',
      seller: 'a loading dock where finished goods are packed and shipped to customers',
      splitter: 'a conveyor junction that divides one belt into several',
      merger: 'a conveyor junction that joins several belts into one',
      inspector: 'a quality-control station with a camera or magnifier that checks parts',
      lab: 'a research laboratory with test benches, flasks and a computer',
      purchaser: 'a receiving dock where bought materials arrive in crates',
    } as Record<string, string>)[m.kind] ?? (id === 'lift_up' ? 'a freight elevator carrying goods up one floor' : id === 'lift_down' ? 'a freight elevator carrying goods down one floor' : m.kind);
  return `${m.name}: a factory machine that ${work}`;
}

function itemSubject(id: string): string {
  const it = data.items[id];
  const kind = it.kind === 'raw' ? 'a raw material' : it.kind === 'part' ? 'an intermediate part' : 'a finished product';
  const made = Object.values(data.recipes).find((r) => r.outputs[id]);
  return `${it.name}: ${kind}${made ? `, made from ${list(made.inputs)}` : ''}`;
}

type Entry = { file: string; group: 'machines' | 'items'; id: string; view: 'square' | 'horizontal' | 'vertical'; width: number; height: number; sizes: number[]; subject: string };
const entries: Entry[] = [];
for (const group of ['machines', 'items'] as const) {
  const names = new Map<string, number[]>();
  for (const f of readdirSync(join(classic, group))) {
    const m = /^(.+)-(\d+)\.webp$/.exec(f);
    if (!m) continue;
    names.set(m[1], [...(names.get(m[1]) ?? []), Number(m[2])].sort((a, b) => a - b));
  }
  for (const [name, sizes] of [...names].sort(([a], [b]) => a.localeCompare(b))) {
    const view = name.endsWith('-horizontal') ? 'horizontal' : name.endsWith('-vertical') ? 'vertical' : 'square';
    const id = name.replace(/-(horizontal|vertical)$/, '');
    let width = 1, height = 1;
    if (view !== 'square') {
      const { w, h } = dimsOf(data, id, 0);
      const long = Math.max(w, h), short = Math.min(w, h);
      [width, height] = view === 'horizontal' ? [long, short] : [short, long];
    }
    let subject = group === 'machines' ? machineSubject(id) : itemSubject(id);
    if (view !== 'square') subject += `. Long machine laid out ${view === 'horizontal' ? 'left to right' : 'top to bottom'}, footprint ${width} wide by ${height} tall`;
    entries.push({ file: `${group}/${name}`, group, id, view, width, height, sizes, subject });
  }
}
writeFileSync(join(root, 'scripts/icon-pack/icons.json'), JSON.stringify(entries, null, 2) + '\n');
console.log(`${entries.length} pictures written to scripts/icon-pack/icons.json`);

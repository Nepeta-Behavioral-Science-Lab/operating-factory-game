import type { Entity } from '../engine';
import { getLang } from './i18n';

export const tr = (en: string, zh: string) => getLang() === 'zh' ? zh : en;
export const safe = (v: unknown) => String(v).replace(/[&<>"']/g, c => '&#'+c.charCodeAt(0)+';');

type StationTarget = Pick<Entity, 'id' | 'x' | 'y'>;

export function stationInputs(e: StationTarget): string {
  return `<input type="hidden" name="id" value="${safe(e.id)}">
    <input type="hidden" name="x" value="${safe(e.x)}">
    <input type="hidden" name="y" value="${safe(e.y)}">`;
}

export function stationTarget(form: FormData): StationTarget | undefined {
  const fields = ['id', 'x', 'y'].map(k => form.get(k));
  if (!fields.every(v => typeof v === 'string' && /^\d+$/.test(v) && Number.isSafeInteger(Number(v)))) return;
  const [id, x, y] = fields.map(Number);
  return { id, x, y };
}

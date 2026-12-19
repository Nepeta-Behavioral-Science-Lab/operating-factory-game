import { getLang } from './i18n';

export const tr = (en: string, zh: string) => getLang() === 'zh' ? zh : en;
export const safe = (v: unknown) => String(v).replace(/[&<>"']/g, c => '&#'+c.charCodeAt(0)+';');

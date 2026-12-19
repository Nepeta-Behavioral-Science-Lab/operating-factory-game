import { describe, expect, it } from 'vitest';
import { FreeSaveSlots } from '../src/client/free-save-slots';

function browser() {
  const values = new Map<string, string>();
  const store = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
  return { store, open: () => new FreeSaveSlots(() => store) };
}

describe('local free-play save slots', () => {
  it('uses the original save keys only in slot one, including damaged data', () => {
    const { store, open } = browser();
    store.setItem('factory-ops-save-v1', 'legacy');
    const slots = open();
    expect(slots.read()).toBe('legacy');
    store.setItem('factory-ops-save-v2', '');
    expect(slots.read()).toBe('');
    slots.activate(2);
    expect(slots.read()).toBeNull();
    slots.write('two');
    expect(slots.clear()).toBe(true);
    expect(slots.read(1)).toBe('');
    expect(store.getItem('factory-ops-save-v1')).toBe('legacy');
    slots.activate(1);
    slots.clear();
    expect(slots.read()).toBeNull();
  });

  it('keeps autosave, end-game and reload tied to the last opened slot during a menu preview', () => {
    const { open } = browser();
    const slots = open();
    slots.write('one');
    slots.activate(2);
    slots.write('two');
    slots.activate(3);
    slots.select('1');
    slots.write('three');
    expect(slots.read()).toBe('one');
    expect(open().read()).toBe('three');
    slots.select('2');
    slots.clear();
    expect([slots.read(1), slots.read(2), slots.read(3)]).toEqual(['one', 'two', null]);
  });

  it('keeps slot one as the default for an invalid preference and reports unavailable storage', () => {
    const { store, open } = browser();
    store.setItem('factory-ops-last-slot', '4');
    expect(open().selected).toBe(1);
    const blocked = new FreeSaveSlots(() => { throw new Error('denied'); });
    blocked.activate(2);
    expect(blocked.active).toBe(2);
    expect(blocked.read()).toBeUndefined();
    expect(blocked.write('factory')).toBe(false);
    expect(blocked.clear()).toBe(false);
  });

  it('retains the previous save when the storage quota is exceeded', () => {
    const { store, open } = browser();
    const slots = open();
    slots.write('first');
    store.setItem = () => { throw new Error('quota'); };
    expect(slots.write('second')).toBe(false);
    expect(slots.read()).toBe('first');
  });
});

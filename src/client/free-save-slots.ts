export const FREE_SLOTS = [1, 2, 3] as const;
export type FreeSlot = typeof FREE_SLOTS[number];
const LAST_SLOT = 'factory-ops-last-slot';
const OLD_SAVE = 'factory-ops-save-v1';
const saveKey = (slot: FreeSlot) => slot === 1 ? 'factory-ops-save-v2' : `factory-ops-save-v2-slot-${slot}`;
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** Menu selection is a preview. Autosave and end-game always target the factory actually open. */
export class FreeSaveSlots {
  active: FreeSlot = 1;
  selected: FreeSlot = 1;

  constructor(private storage: () => Store = () => localStorage) {
    try {
      this.select(this.storage().getItem(LAST_SLOT));
      this.active = this.selected;
    } catch {
      // Browsers can block even reading the storage property.
    }
  }

  select(value: string | null) {
    const slot = FREE_SLOTS.find(n => String(n) === value);
    if (slot) this.selected = slot;
  }

  activate(slot: FreeSlot) {
    this.active = this.selected = slot;
    try {
      this.storage().setItem(LAST_SLOT, String(slot));
    } catch {
      // A preference write must never prevent opening or exporting a factory.
    }
  }

  /** Null is empty. Undefined means unknown occupancy, so replacement needs confirmation. */
  read(slot = this.selected): string | null | undefined {
    try {
      return this.storage().getItem(saveKey(slot)) ?? (slot === 1 ? this.storage().getItem(OLD_SAVE) : null);
    } catch {
      return undefined;
    }
  }

  write(raw: string): boolean {
    try {
      this.storage().setItem(saveKey(this.active), raw);
      return true;
    } catch {
      return false;
    }
  }

  clear(): boolean {
    try {
      if (this.active === 1) this.storage().removeItem(OLD_SAVE);
      this.storage().removeItem(saveKey(this.active));
      return true;
    } catch {
      return false;
    }
  }
}

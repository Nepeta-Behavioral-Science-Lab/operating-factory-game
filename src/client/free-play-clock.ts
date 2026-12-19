import { DEFAULT_DATA, deserialize, type GameState } from '../engine';

/** Unprocessed ticks belong to this open page and expire when it is left. */
export class FreePlayClock {
  private rate = 0;
  private last: number;
  private ticks = 0;

  constructor(private now = () => performance.now()) {
    this.last = now();
  }

  reset() {
    this.ticks = 0;
    this.last = this.now();
    this.rate = 0;
  }

  pending(): number {
    const now = this.now();
    this.ticks += (now - this.last) * this.rate / 1000;
    this.last = now;
    return this.ticks;
  }

  setRate(ticksPerSecond: number) {
    this.pending();
    this.rate = ticksPerSecond;
  }

  /** Leave excess work for the next frame or checkpoint when a tab wakes after a long absence. */
  advance(step: () => void): number {
    const count = Math.min(200, Math.floor(this.pending()));
    const deadline = this.last + 8;
    for (let i = 0; i < count; i++) {
      step();
      this.ticks--;
      if (this.now() >= deadline) break;
    }
    return this.ticks;
  }
}

export function decodeFreeSave(raw: string): GameState {
  const game: GameState & { pendingFreeTicks?: number } = deserialize(raw);
  // Validate the core layout and histories before replacing the active factory.
  const cells = game.width * game.height;
  const wip = game.stats?.wipWindow;
  const maxSamples = 60 * DEFAULT_DATA.tickRate;
  if (wip !== undefined && (!wip || !Array.isArray(wip.values) || wip.values.length > maxSamples
    || !Number.isInteger(wip.next) || wip.next < 0 || wip.next >= maxSamples
    || (wip.values.length < maxSamples && wip.next !== wip.values.length)
    || wip.values.some(n => !Number.isInteger(n) || n < 0))) {
    throw new Error('Invalid work-in-progress history.');
  }
  if (!Number.isInteger(game.width) || game.width <= 0 || !Number.isInteger(game.height) || game.height <= 0
    || !Number.isInteger(game.tick) || game.tick < 0 || !Number.isFinite(game.cash)
    || !game.entities || typeof game.entities !== 'object' || Array.isArray(game.entities)
    || !Array.isArray(game.floors) || !game.floors.length || !Array.isArray(game.researched)
    || !Array.isArray(game.stats.recentSales) || !Array.isArray(game.stats.recentLead)
    || [game.deposits, game.blocked, game.terrain, game.locked].some(grid => !Array.isArray(grid) || grid.length !== cells)) {
    throw new Error('Incomplete factory save.');
  }
  // Older saves included unfinished work from the previous page.
  delete game.pendingFreeTicks;
  return game;
}

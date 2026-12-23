import type { CounterState } from './counter.js';

/** Don't guess across a longer gap than this. It is longer than the longest wait between readings. */
const MAX_GAP = 10 * 60_000;

/**
 * Adds up live battery power into energy, for batteries with no meter of their own.
 * Energy that moves while Homebridge is off is not counted.
 */
export class BatteryEnergy {
  private last?: { watts: number; at: number };

  constructor(private readonly charged: { state?: CounterState }, private readonly discharged: { state?: CounterState }) {}

  /** Positive is charging, negative is discharging. */
  update(watts: number, at: number): void {
    const gap = this.last ? at - this.last.at : 0;
    // Average the two ends of the gap, each direction on its own.
    const energy = (sign: 1 | -1) => this.last && gap > 0 && gap <= MAX_GAP
      ? (Math.max(0, sign * watts) + Math.max(0, sign * this.last.watts)) / 2 * gap / 3_600_000
      : 0;
    this.add(this.charged, energy(1), at);
    this.add(this.discharged, energy(-1), at);
    this.last = { watts, at };
  }

  private add(counter: { state?: CounterState }, energy: number, at: number): void {
    const total = (counter.state?.total ?? 0) + energy;
    counter.state = { source: 'live-power', raw: total, total, at };
  }
}

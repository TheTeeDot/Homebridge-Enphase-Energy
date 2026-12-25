import { createHash } from 'node:crypto';

export interface CounterState {
  /** Fingerprint of where the readings come from. */
  source: string;
  /** Last accepted reading, in watt-hours. */
  raw: number;
  /** What Apple Home is told, in watt-hours. Starts at zero and never falls. */
  total: number;
  /** When `raw` was accepted, in milliseconds. */
  at: number;
}

/** More than any home could use or make, so anything bigger is a bad reading. */
export const MAX_WATTS = 100_000;
const RISE_ALLOWANCE_WH = 5_000;
/** A bigger rise, up to this much, is counted once a few readings agree: the clock may be wrong after a power cut. */
const LARGE_RISE_WH = 100_000;
const LARGE_RISE_READINGS = 3;
/** Small dips are measurement noise. The total waits for the meter to catch up. */
const DIP_ALLOWANCE_WH = 1_000;
/** Accept a new level after this many readings agree on it, as when an Envoy is replaced. */
const AGREEING_READINGS = 10;

/** Turns a meter's lifetime reading into a total that only ever rises. */
export class EnergyCounter {
  private pending?: { raw: number; count: number };

  constructor(public state?: CounterState) {}

  update(source: string, raw: number, now: number): number {
    // Hashed because the source contains the Envoy's serial number and the state is saved.
    const id = createHash('sha256').update(source).digest('hex').slice(0, 16);
    const last = this.state;
    if (!last || last.source !== id) {
      this.pending = undefined;
      return this.accept({ source: id, raw, total: last?.total ?? 0, at: now });
    }

    const change = raw - last.raw;
    const possible = MAX_WATTS * Math.max(0, now - last.at) / 3_600_000;
    if (change >= 0 && change <= RISE_ALLOWANCE_WH + possible) {
      this.pending = undefined;
      return this.accept({ source: id, raw, total: last.total + change, at: now });
    }
    if (change < 0 && change >= -DIP_ALLOWANCE_WH) {
      this.pending = undefined;
      return last.total;
    }

    const agrees = this.pending !== undefined && Math.abs(raw - this.pending.raw) <= RISE_ALLOWANCE_WH;
    this.pending = { raw, count: agrees ? this.pending!.count + 1 : 1 };
    if (change > 0 && change <= LARGE_RISE_WH + possible && this.pending.count >= LARGE_RISE_READINGS) {
      this.pending = undefined;
      return this.accept({ source: id, raw, total: last.total + change, at: now });
    }
    if (this.pending.count >= AGREEING_READINGS) {
      this.pending = undefined;
      return this.accept({ source: id, raw, total: last.total, at: now });
    }
    return last.total;
  }

  private accept(state: CounterState): number {
    this.state = state;
    return state.total;
  }
}

export function isCounterState(value: unknown): value is CounterState {
  const state = value as CounterState | undefined;
  return typeof state?.source === 'string'
    && [state.raw, state.total, state.at].every(Number.isFinite) && state.total >= 0;
}

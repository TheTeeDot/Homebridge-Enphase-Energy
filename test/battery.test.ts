import { expect, test } from 'vitest';

import { BatteryEnergy } from '../src/battery.js';
import type { CounterState } from '../src/counter.js';

const MINUTE = 60_000;

function battery() {
  const charged: { state?: CounterState } = {};
  const discharged: { state?: CounterState } = {};
  const energy = new BatteryEnergy(charged, discharged);
  return { energy, totals: () => [charged.state?.total, discharged.state?.total].map((total) => Math.round(total!)) };
}

test('adds up charging and discharging separately', () => {
  const { energy, totals } = battery();
  for (let minute = 0; minute <= 60; minute += 1) {
    energy.update(3000, minute * MINUTE);
  }
  expect(totals()).toEqual([3000, 0]);
  for (let minute = 61; minute <= 121; minute += 1) {
    energy.update(-1200, minute * MINUTE);
  }
  // The minute in which it changed direction is split between the two.
  expect(totals()).toEqual([3025, 1210]);
});

test('does not guess across a long gap', () => {
  const { energy, totals } = battery();
  energy.update(3000, 0);
  energy.update(3000, 60 * MINUTE);
  expect(totals()).toEqual([0, 0]);
});

test('a clock that moves back adds nothing', () => {
  const { energy, totals } = battery();
  energy.update(3000, 60 * MINUTE);
  energy.update(3000, 0);
  expect(totals()).toEqual([0, 0]);
});

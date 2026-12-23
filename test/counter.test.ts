import { expect, test } from 'vitest';

import { EnergyCounter } from '../src/counter.js';

const POLL = 30_000;

function feed(counter: EnergyCounter, values: number[], start = 0): number[] {
  return values.map((value, index) => counter.update('a', value, start + index * POLL));
}

test('starts at zero and follows the meter', () => {
  expect(feed(new EnergyCounter(), [5_000_000, 5_000_010, 5_000_010, 5_000_025.5])).toEqual([0, 10, 10, 25.5]);
});

test('counts what happened while Homebridge was off', () => {
  const before = new EnergyCounter();
  feed(before, [1000, 1100]);
  expect(new EnergyCounter(before.state).update('a', 31_100, 24 * 3_600_000)).toBe(30_100);
});

test('a small dip holds the total without counting energy twice', () => {
  expect(feed(new EnergyCounter(), [1000, 1100, 1095, 1098, 1105])).toEqual([0, 100, 100, 100, 105]);
});

test('a brief zero or a wild spike changes nothing', () => {
  expect(feed(new EnergyCounter(), [5_000_000, 5_000_100, 0, 5_000_110, 9e12, 5_000_120])).toEqual([0, 100, 100, 110, 110, 120]);
});

test('a meter that restarts from zero carries on from the old total', () => {
  const reset = Array.from({ length: 10 }, (_, index) => index);
  const totals = feed(new EnergyCounter(), [5_000_000, 5_000_100, ...reset, 19]);
  expect(totals.at(-2)).toBe(100);
  expect(totals.at(-1)).toBe(110);
});

test('a different source starts a new baseline but keeps the total', () => {
  const counter = new EnergyCounter();
  feed(counter, [1000, 1100]);
  expect(counter.update('b', 800_000, POLL)).toBe(100);
  expect(counter.update('b', 800_050, 2 * POLL)).toBe(150);
});

test('never falls, whatever the meter says', () => {
  const values = Array.from({ length: 2000 }, (_, index) => (index * 7919) % 1_000_003);
  const totals = feed(new EnergyCounter(), values);
  expect(totals.every((total, index) => index === 0 || total >= totals[index - 1]!)).toBe(true);
});

test('does not save the serial number', () => {
  const counter = new EnergyCounter();
  counter.update('123456789012:meter', 5, 0);
  expect(JSON.stringify(counter.state)).not.toContain('123456789012');
});

test('one false jump is not counted, but a lasting one is', () => {
  expect(feed(new EnergyCounter(), [1000, 1100, 91_100, 1110])).toEqual([0, 100, 100, 110]);
  // As after a power cut, when the clock can be wrong and hours of energy arrive at once.
  expect(feed(new EnergyCounter(), [1000, 1100, 21_100, 21_110, 21_120])).toEqual([0, 100, 100, 100, 20_120]);
});

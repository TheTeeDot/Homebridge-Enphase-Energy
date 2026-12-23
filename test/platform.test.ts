import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { API, Logging, PlatformConfig } from 'homebridge';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { info, jwt, meters, readings, SERIAL } from './samples.js';

const send = vi.hoisted(() => vi.fn());
vi.mock('../src/envoy/http.js', () => ({ send, envoySend: () => send }));
const { EnphaseEnergyPlatform } = await import('../src/platform.js');

let storage: string;
let live: typeof readings | undefined;
let batteryPower: number | undefined;
let running: EventEmitter[] = [];
const token = jwt(Date.now() + 1e9);

beforeEach(async () => {
  storage = await mkdtemp(join(tmpdir(), 'enphase-'));
  live = structuredClone(readings);
  batteryPower = 0;
  send.mockImplementation(async ({ url }: { url: string }) => {
    if (!live) {
      throw new Error('offline');
    }
    const path = new URL(url).pathname;
    if (path === '/ivp/ensemble/power') {
      return batteryPower === undefined
        ? { status: 404, body: '' }
        : { status: Number.isNaN(batteryPower) ? 500 : 200, body: JSON.stringify({ 'devices:': [{ real_power_mw: batteryPower }] }) };
    }
    const reply = path === '/info' ? info(true) : JSON.stringify(path === '/ivp/meters' ? meters : live);
    return { status: 200, body: reply };
  });
});

afterEach(() => {
  vi.useRealTimers();
  running.forEach((bus) => bus.emit('shutdown'));
  running = [];
});

function launch(options: Partial<PlatformConfig> = {}, restored: string[] = []) {
  const bus = new EventEmitter();
  running.push(bus);
  const states: Record<string, Record<string, never>> = {};
  const lines: string[] = [];
  const write = (message: string) => void lines.push(message);
  const log = { info: write, warn: write, error: write, debug: write } as unknown as Logging;
  const matter = {
    deviceTypes: { ElectricalMeter: 'ElectricalMeter', ElectricalSensor: 'ElectricalSensor' },
    registerPlatformAccessories: vi.fn(async (_plugin, _platform, [accessory]) => {
      states[accessory.UUID] = { ...accessory.clusters, type: accessory.deviceType };
    }),
    unregisterPlatformAccessories: vi.fn(async () => undefined),
    updateAccessoryState: vi.fn(async (uuid: string, cluster: string, value: never) => {
      states[uuid]![cluster] = value;
    }),
  };
  const api = {
    on: (event: string, listener: () => void) => bus.on(event, listener),
    user: { storagePath: () => storage },
    hap: { uuid: { generate: (id: string) => id } },
    matter,
  } as unknown as API;
  const platform = new EnphaseEnergyPlatform(log, { platform: 'EnphaseEnergy', token, ...options }, api);
  restored.forEach((UUID) => platform.configureMatterAccessory({ UUID } as never));
  bus.emit('didFinishLaunching');
  const power = (uuid: string) => (states[uuid]?.electricalPowerMeasurement as { activePower: number | null } | undefined)?.activePower;
  return { bus, matter, states, lines, power };
}

const saved = () => readFile(join(storage, 'homebridge-enphase-energy', 'energy.json'), 'utf8');

/** Shuts down and waits for the totals to be saved. */
async function stop({ bus }: { bus: EventEmitter }) {
  bus.emit('shutdown');
  let before;
  do {
    before = await saved();
    await new Promise((resolve) => setTimeout(resolve, 50));
  } while (before !== await saved());
}

/** Moves the clock through this many readings. */
async function pass(polls: number) {
  for (let poll = 0; poll < polls; poll += 1) {
    await vi.advanceTimersByTimeAsync(30_000);
    // Files are read and written outside the pretend clock.
    await new Promise((resolve) => setImmediate(resolve));
    await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0));
  }
}

const HOUSE = 'homebridge-enphase-energy:house:ElectricalMeter';
const GRID = 'homebridge-enphase-energy:grid:ElectricalSensor';
const BATTERY = 'homebridge-enphase-energy:battery:ElectricalSensor';
/** The grid before version 0.2, when it was the main meter. */
const OLD_GRID = 'homebridge-enphase-energy:grid:ElectricalMeter';
const SOLAR = 'homebridge-enphase-energy:solar:ElectricalSensor';

test('publishes the house as the only meter, with grid and solar as sensors', async () => {
  const { states, lines } = launch();
  await vi.waitFor(() => expect(Object.keys(states)).toHaveLength(4));
  // Making 3200.25 W and sending out 1500.5 W leaves this for the house.
  expect(states[HOUSE]).toMatchObject({
    type: 'ElectricalMeter',
    electricalPowerMeasurement: { activePower: 1_700_000 },
    electricalEnergyMeasurement: { cumulativeEnergyImported: { energy: 0 } },
  });
  expect(states[HOUSE]!.electricalEnergyMeasurement).not.toHaveProperty('cumulativeEnergyExported');
  expect(states[GRID]).toMatchObject({
    type: 'ElectricalSensor',
    electricalPowerMeasurement: { activePower: -1_500_000 },
    electricalEnergyMeasurement: { cumulativeEnergyImported: { energy: 0 }, cumulativeEnergyExported: { energy: 0 } },
  });
  expect(states[SOLAR]).toMatchObject({
    type: 'ElectricalSensor',
    electricalPowerMeasurement: { activePower: -3_200_000 },
  });
  expect(states[SOLAR]!.electricalEnergyMeasurement).not.toHaveProperty('cumulativeEnergyImported');
  expect(lines).toContain('Meters: production enabled, net-consumption enabled, total-consumption enabled');
  expect(lines.join('\n')).not.toContain(SERIAL);
  expect(lines.join('\n')).not.toContain(token);
});

test('totals carry on after a restart, and devices come back while the Envoy is offline', async () => {
  const first = launch();
  await vi.waitFor(() => expect(first.power(SOLAR)).toBe(-3_200_000));
  await stop(first);

  // 250 Wh from the grid plus 600 Wh of solar, less 100 Wh sent out.
  live![1]!.actEnergyDlvd += 250;
  live![1]!.actEnergyRcvd += 100;
  live![0]!.actEnergyDlvd += 600;
  const second = launch({}, [HOUSE, GRID, SOLAR, BATTERY]);
  await vi.waitFor(() => expect(second.states[HOUSE]).toMatchObject({
    electricalEnergyMeasurement: { cumulativeEnergyImported: { energy: 750_000 } },
  }));
  await vi.waitFor(() => expect(second.states[GRID]).toMatchObject({
    electricalEnergyMeasurement: { cumulativeEnergyImported: { energy: 250_000 } },
  }));
  await vi.waitFor(() => expect(second.power(SOLAR)).toBe(-3_200_000));
  await stop(second);

  live = undefined;
  const third = launch({}, [GRID, SOLAR]);
  await vi.waitFor(() => expect(third.states[GRID]).toMatchObject({
    electricalPowerMeasurement: { activePower: null },
    electricalEnergyMeasurement: { cumulativeEnergyImported: { energy: 250_000 } },
  }));
});

test('a device turned off in the settings is removed', async () => {
  const { matter, states } = launch({ solar: false }, [HOUSE, GRID, SOLAR]);
  await vi.waitFor(() => expect(Object.keys(states)).toEqual([HOUSE, GRID, BATTERY]));
  expect(matter.unregisterPlatformAccessories).toHaveBeenCalledWith(expect.anything(), expect.anything(), [{ UUID: SOLAR }]);
});

test('a pasted web address is refused with an explanation', () => {
  const { lines } = launch({ host: 'https://envoy.local/' });
  expect(lines[0]).toContain('only an IP address or host name');
});

test('battery charging is not house consumption, and discharging is', async () => {
  batteryPower = -1_000_000;
  const charging = launch();
  await vi.waitFor(() => expect(Object.keys(charging.states)).toHaveLength(4));
  expect(charging.states[BATTERY]).toMatchObject({ type: 'ElectricalSensor', electricalPowerMeasurement: { activePower: 1_000_000 } });
  expect(charging.states[HOUSE]).toMatchObject({ electricalPowerMeasurement: { activePower: 700_000 } });

  batteryPower = 500_000;
  const discharging = launch();
  await vi.waitFor(() => expect(discharging.states[BATTERY]).toMatchObject({ electricalPowerMeasurement: { activePower: -500_000 } }));
  expect(discharging.states[HOUSE]).toMatchObject({ electricalPowerMeasurement: { activePower: 2_200_000 } });
});

test('when the batteries do not answer, the house is left out and the rest carries on', async () => {
  batteryPower = NaN;
  const { states } = launch();
  await vi.waitFor(() => expect(Object.keys(states)).toEqual([GRID, SOLAR]));
});

test('updating from 0.1 replaces the old grid meter', async () => {
  const { matter, states } = launch({}, [OLD_GRID, SOLAR]);
  await vi.waitFor(() => expect(Object.keys(states)).toEqual([HOUSE, GRID, SOLAR, BATTERY]));
  expect(matter.unregisterPlatformAccessories).toHaveBeenCalledWith(expect.anything(), expect.anything(), [{ UUID: OLD_GRID }]);
});

/** Starts with a clock the test controls, and waits for the first reading. */
async function launchTimed(options: Partial<PlatformConfig> = {}) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const result = launch(options);
  await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0));
  return result;
}

test('when the totals cannot be saved, live power carries on', async () => {
  const { power, lines } = await launchTimed();
  const folder = join(storage, 'homebridge-enphase-energy');
  await rm(folder, { recursive: true });
  await writeFile(folder, 'in the way');
  live![1]!.activePower = 2000;
  live![1]!.actEnergyDlvd += 100;
  await pass(12);
  expect(power(GRID)).toBe(2_000_000);
  expect(lines.filter((line) => line.startsWith('Could not save'))).toHaveLength(1);
  live = undefined;
  await pass(12);
  expect(power(GRID)).toBeNull();
});

test('one bad battery reply does not blank anything', async () => {
  batteryPower = 500_000;
  const { power, lines } = await launchTimed();
  batteryPower = undefined;
  await pass(1);
  expect(power(HOUSE)).toBe(2_200_000);
  batteryPower = 400_000;
  await pass(1);
  expect(power(HOUSE)).toBe(2_100_000);
  expect(lines.join()).not.toContain('not giving');
});

test('a device that goes blank is always explained in the log, once', async () => {
  const { power, lines } = await launchTimed({ battery: false });
  batteryPower = NaN;
  await pass(6);
  expect(power(HOUSE)).toBeNull();
  expect(power(GRID)).toBe(-1_500_000);
  expect(lines.filter((line) => line.includes('not giving any battery readings'))).toHaveLength(1);
  batteryPower = 0;
  await pass(1);
  expect(power(HOUSE)).toBe(1_700_000);
  expect(lines).toContain('The Envoy is giving battery readings again');

  live = [];
  await pass(6);
  expect(power(GRID)).toBeNull();
  expect(lines.filter((line) => /not giving any (grid|solar) readings/.test(line))).toHaveLength(2);
});

test('damaged totals come back from the backup, and starting again from zero is logged', async () => {
  const folder = join(storage, 'homebridge-enphase-energy');
  await mkdir(folder);
  const counter = { source: 'x', raw: 5, total: 5000, at: 1 };
  const all = Object.fromEntries(['house', 'gridImport', 'gridExport', 'solar'].map((name) => [name, counter]));
  await writeFile(join(folder, 'energy.json'), '');
  await writeFile(join(folder, 'energy.backup.json'), JSON.stringify(all));
  const first = launch();
  await vi.waitFor(() => expect(first.states[SOLAR]).toMatchObject({
    electricalEnergyMeasurement: { cumulativeEnergyExported: { energy: 5_000_000 } },
  }));
  expect(first.lines.join()).toContain('the backup copy was used');
  await vi.waitFor(() => expect(first.power(BATTERY)).toBe(0));
  await stop(first);

  await writeFile(join(folder, 'energy.json'), '{"solar":');
  await writeFile(join(folder, 'energy.backup.json'), '');
  const second = launch();
  await vi.waitFor(() => expect(second.lines.join()).toContain('start again from zero'));
});

test('one device that Apple Home refuses does not hold up the others', async () => {
  const { matter, power, lines } = await launchTimed();
  const update = matter.updateAccessoryState.getMockImplementation()!;
  matter.updateAccessoryState.mockImplementation(async (uuid, cluster, value) => {
    if (uuid === HOUSE) {
      throw new Error('refused');
    }
    return update(uuid, cluster, value);
  });
  live![1]!.activePower = 900;
  await pass(2);
  expect(power(GRID)).toBe(900_000);
  expect(lines.filter((line) => line.includes('Could not update house'))).toHaveLength(1);
});

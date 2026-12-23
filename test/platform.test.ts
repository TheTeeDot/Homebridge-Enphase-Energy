import { EventEmitter } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { API, Logging, PlatformConfig } from 'homebridge';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { info, jwt, meters, readings, SERIAL } from './samples.js';

const send = vi.hoisted(() => vi.fn());
vi.mock('../src/envoy/http.js', () => ({ send }));
const { EnphaseEnergyPlatform } = await import('../src/platform.js');

let storage: string;
let live: typeof readings | undefined;
let batteryPower: number | undefined;
let running: EventEmitter[] = [];
const token = jwt(Date.now() + 1e9);

beforeEach(async () => {
  storage = await mkdtemp(join(tmpdir(), 'enphase-'));
  live = structuredClone(readings);
  batteryPower = undefined;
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
  return { matter, states, lines };
}

const HOUSE = 'homebridge-enphase-energy:house:ElectricalMeter';
const GRID = 'homebridge-enphase-energy:grid:ElectricalSensor';
const BATTERY = 'homebridge-enphase-energy:battery:ElectricalSensor';
/** The grid before version 0.2, when it was the main meter. */
const OLD_GRID = 'homebridge-enphase-energy:grid:ElectricalMeter';
const SOLAR = 'homebridge-enphase-energy:solar:ElectricalSensor';

test('publishes the house as the only meter, with grid and solar as sensors', async () => {
  const { states, lines } = launch();
  await vi.waitFor(() => expect(Object.keys(states)).toHaveLength(3));
  // Making 3200.25 W and sending out 1500.5 W leaves this for the house.
  expect(states[HOUSE]).toMatchObject({
    type: 'ElectricalMeter',
    electricalPowerMeasurement: { activePower: 1_699_750 },
    electricalEnergyMeasurement: { cumulativeEnergyImported: { energy: 0 } },
  });
  expect(states[HOUSE]!.electricalEnergyMeasurement).not.toHaveProperty('cumulativeEnergyExported');
  expect(states[GRID]).toMatchObject({
    type: 'ElectricalSensor',
    electricalPowerMeasurement: { activePower: -1_500_500 },
    electricalEnergyMeasurement: { cumulativeEnergyImported: { energy: 0 }, cumulativeEnergyExported: { energy: 0 } },
  });
  expect(states[SOLAR]).toMatchObject({
    type: 'ElectricalSensor',
    electricalPowerMeasurement: { activePower: -3_200_250 },
  });
  expect(states[SOLAR]!.electricalEnergyMeasurement).not.toHaveProperty('cumulativeEnergyImported');
  expect(lines).toContain('Meters: production enabled, net-consumption enabled, total-consumption enabled');
  expect(lines.join('\n')).not.toContain(SERIAL);
  expect(lines.join('\n')).not.toContain(token);
});

test('totals carry on after a restart, and devices come back while the Envoy is offline', async () => {
  const first = launch();
  await vi.waitFor(() => expect(Object.keys(first.states)).toHaveLength(3));
  running.forEach((bus) => bus.emit('shutdown'));

  // 250 Wh from the grid plus 600 Wh of solar, less 100 Wh sent out.
  live![1]!.actEnergyDlvd += 250;
  live![1]!.actEnergyRcvd += 100;
  live![0]!.actEnergyDlvd += 600;
  const second = launch({}, [HOUSE, GRID, SOLAR]);
  await vi.waitFor(() => expect(second.states[HOUSE]).toMatchObject({
    electricalEnergyMeasurement: { cumulativeEnergyImported: { energy: 750_000 } },
  }));
  await vi.waitFor(() => expect(second.states[GRID]).toMatchObject({
    electricalEnergyMeasurement: { cumulativeEnergyImported: { energy: 250_000 } },
  }));
  running.forEach((bus) => bus.emit('shutdown'));

  live = undefined;
  const third = launch({}, [GRID, SOLAR]);
  await vi.waitFor(() => expect(third.states[GRID]).toMatchObject({
    electricalPowerMeasurement: { activePower: null },
    electricalEnergyMeasurement: { cumulativeEnergyImported: { energy: 250_000 } },
  }));
});

test('a device turned off in the settings is removed', async () => {
  const { matter, states } = launch({ solar: false }, [HOUSE, GRID, SOLAR]);
  await vi.waitFor(() => expect(Object.keys(states)).toEqual([HOUSE, GRID]));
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
  expect(charging.states[HOUSE]).toMatchObject({ electricalPowerMeasurement: { activePower: 699_750 } });

  batteryPower = 500_000;
  const discharging = launch();
  await vi.waitFor(() => expect(discharging.states[BATTERY]).toMatchObject({ electricalPowerMeasurement: { activePower: -500_000 } }));
  expect(discharging.states[HOUSE]).toMatchObject({ electricalPowerMeasurement: { activePower: 2_199_750 } });
});

test('when the batteries do not answer, the house is left out and the rest carries on', async () => {
  batteryPower = NaN;
  const { states } = launch();
  await vi.waitFor(() => expect(Object.keys(states)).toEqual([GRID, SOLAR]));
});

test('updating from 0.1 replaces the old grid meter', async () => {
  const { matter, states } = launch({}, [OLD_GRID, SOLAR]);
  await vi.waitFor(() => expect(Object.keys(states)).toEqual([HOUSE, GRID, SOLAR]));
  expect(matter.unregisterPlatformAccessories).toHaveBeenCalledWith(expect.anything(), expect.anything(), [{ UUID: OLD_GRID }]);
});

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
let running: EventEmitter[] = [];
const token = jwt(Date.now() + 1e9);

beforeEach(async () => {
  storage = await mkdtemp(join(tmpdir(), 'enphase-'));
  live = structuredClone(readings);
  send.mockImplementation(async ({ url }: { url: string }) => {
    if (!live) {
      throw new Error('offline');
    }
    const path = new URL(url).pathname;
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

const GRID = 'homebridge-enphase-energy:grid:ElectricalMeter';
const SOLAR = 'homebridge-enphase-energy:solar:ElectricalSensor';

test('publishes the grid as a meter and solar as a sensor', async () => {
  const { states, lines } = launch();
  await vi.waitFor(() => expect(Object.keys(states)).toHaveLength(2));
  expect(states[GRID]).toMatchObject({
    type: 'ElectricalMeter',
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
  await vi.waitFor(() => expect(Object.keys(first.states)).toHaveLength(2));
  running.forEach((bus) => bus.emit('shutdown'));

  live![1]!.actEnergyDlvd += 250;
  const second = launch({}, [GRID, SOLAR]);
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
  const { matter, states } = launch({ solar: false }, [GRID, SOLAR]);
  await vi.waitFor(() => expect(Object.keys(states)).toEqual([GRID]));
  expect(matter.unregisterPlatformAccessories).toHaveBeenCalledWith(expect.anything(), expect.anything(), [{ UUID: SOLAR }]);
});

test('a pasted web address is refused with an explanation', () => {
  const { lines } = launch({ host: 'https://envoy.local/' });
  expect(lines[0]).toContain('only an IP address or host name');
});

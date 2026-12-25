import { expect, test, vi } from 'vitest';

import { EnvoyClient } from '../src/envoy/client.js';
import { fakeSend, info, meters, production, readings } from './samples.js';

const tokens = () => ({ get: vi.fn(async () => 'secret'), reject: vi.fn() });

const metered = {
  '/info': info(true), '/ivp/meters': meters, '/ivp/meters/readings': readings, '/api/v1/production': production,
  '/ivp/ensemble/power': { 'devices:': [{ serial_num: '1', real_power_mw: -532_000 }, { serial_num: '2', real_power_mw: -552_000 }] },
};

test('reads grid and solar from their meters', async () => {
  const send = fakeSend(metered);
  const result = await new EnvoyClient('envoy.local', tokens(), send).read();
  expect(result.grid).toMatchObject({ watts: -1500.5, importedWh: 2_000_000, exportedWh: 3_000_000 });
  expect(result.solar).toMatchObject({ watts: 3200.25, producedWh: 5_000_000.5 });
});

test('only ever sends GET requests, over HTTPS, with the token kept off /info', async () => {
  const send = fakeSend(metered);
  await new EnvoyClient('envoy.local', tokens(), send).read();
  expect(send.requests.length).toBeGreaterThan(2);
  for (const request of send.requests) {
    expect(request.method ?? 'GET').toBe('GET');
    expect(request.url).toMatch(/^https:/);
    expect(request.headers?.Authorization).toBe(request.url.endsWith('/info') ? undefined : 'Bearer secret');
  }
});

test('without meters, solar comes from the microinverters and there is no grid', async () => {
  const send = fakeSend({ '/info': info(true), '/api/v1/production': production });
  const result = await new EnvoyClient('envoy.local', tokens(), send).read();
  expect(result.grid).toBeNull();
  expect(result.solar).toMatchObject({ watts: 3100, producedWh: 4_900_000 });
});

test('a meter that is turned off is not used', async () => {
  const off = meters.map((meter) => ({ ...meter, state: 'disabled' }));
  const result = await new EnvoyClient('envoy.local', tokens(), fakeSend({ ...metered, '/ivp/meters': off })).read();
  expect(result.grid).toBeNull();
  expect(result.solar?.producedWh).toBe(4_900_000);
});

test('panels using a little power at night are not negative production', async () => {
  const night = readings.map((reading) => ({ ...reading, activePower: -4 }));
  const result = await new EnvoyClient('envoy.local', tokens(), fakeSend({ ...metered, '/ivp/meters/readings': night })).read();
  expect(result.solar?.watts).toBe(0);
  expect(result.grid?.watts).toBe(-4);
});

test('an incomplete reading is left out, not counted as zero', async () => {
  const broken = [{ eid: readings[0]!.eid, activePower: 5 }, readings[1]];
  const result = await new EnvoyClient('envoy.local', tokens(), fakeSend({ ...metered, '/ivp/meters/readings': broken })).read();
  expect(result.solar).toBeUndefined();
  expect(result.grid).toBeDefined();
});

test('a refused token is replaced once', async () => {
  let refused = false;
  const source = tokens();
  const send = fakeSend({ ...metered, '/ivp/meters/readings': () => refused ? readings : (refused = true, 401) });
  const result = await new EnvoyClient('envoy.local', source, send).read();
  expect(source.reject).toHaveBeenCalledOnce();
  expect(result.grid).toBeDefined();
});

test('older firmware uses HTTP without a token', async () => {
  const send = fakeSend({ ...metered, '/info': info(false) });
  const refusing = async (request: Parameters<typeof send>[0]) => {
    if (request.url.startsWith('https:')) {
      throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
    }
    return send(request);
  };
  const source = tokens();
  expect((await new EnvoyClient('envoy.local', source, refusing).read()).grid).toBeDefined();
  expect(source.get).not.toHaveBeenCalled();
});

test('a token is never sent over plain HTTP', async () => {
  const source = tokens();
  const send = async (request: { url: string }) => {
    if (request.url.startsWith('https:')) {
      throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
    }
    return { status: 200, body: info(true) };
  };
  await expect(new EnvoyClient('envoy.local', source, send).read()).rejects.toThrow('secure connection');
  expect(source.get).not.toHaveBeenCalled();
});

test('adds the batteries together, with charging as positive', async () => {
  expect((await new EnvoyClient('envoy.local', tokens(), fakeSend(metered)).read()).battery).toEqual({ watts: 1084 });
  const discharging = { ...metered, '/ivp/ensemble/power': { devices: [{ real_power_mw: 700_000 }] } };
  expect((await new EnvoyClient('envoy.local', tokens(), fakeSend(discharging)).read()).battery).toEqual({ watts: -700 });
});

/** Reads this many times and gives the last result. */
async function batteryAfter(reads: number, reply: object | number, hasBatteries = false) {
  const client = new EnvoyClient('envoy.local', tokens(), fakeSend({ ...metered, '/ivp/ensemble/power': reply }), { hasBatteries: () => hasBatteries });
  let result = await client.read();
  for (let read = 1; read < reads; read += 1) {
    result = await client.read();
  }
  expect(result.grid).toBeDefined();
  return result.battery;
}

test('no batteries is different from batteries that did not answer', async () => {
  for (const none of [404, { 'devices:': [] }]) {
    expect(await batteryAfter(2, none)).toBeUndefined();
    expect(await batteryAfter(3, none)).toBeNull();
    expect(await batteryAfter(10, none, true)).toBeUndefined();
  }
  expect(await batteryAfter(5, 500)).toBeUndefined();
  expect(await batteryAfter(5, { 'devices:': [{ real_power_mw: 5000 }, {}] })).toBeUndefined();
});

test('batteries come back straight after a bad reply', async () => {
  let reply: object | number = metered['/ivp/ensemble/power'];
  const client = new EnvoyClient('envoy.local', tokens(), fakeSend({ ...metered, '/ivp/ensemble/power': () => reply }), { hasBatteries: () => true });
  await client.read();
  reply = 404;
  expect((await client.read()).battery).toBeUndefined();
  reply = metered['/ivp/ensemble/power'];
  expect((await client.read()).battery).toEqual({ watts: 1084 });
});

test('a crafted reply full of spaces does not hold up Homebridge', async () => {
  const send = fakeSend({ '/info': `<sn>${' '.repeat(1_000_000)}` });
  const started = performance.now();
  await expect(new EnvoyClient('envoy.local', tokens(), send).read()).rejects.toThrow('not like an Envoy');
  expect(performance.now() - started).toBeLessThan(1000);
});

test('impossible power is a missing reading, not a real one', async () => {
  const absurd = readings.map((reading) => ({ ...reading, activePower: 1e9 }));
  const result = await new EnvoyClient('envoy.local', tokens(), fakeSend({
    ...metered, '/ivp/meters/readings': absurd, '/ivp/ensemble/power': { devices: [{ real_power_mw: -1.7e308 }, { real_power_mw: -1.7e308 }] },
  })).read();
  expect(result).toEqual({ grid: undefined, solar: undefined, battery: undefined });
});

test('text from the Envoy cannot fake log lines, control a terminal or flood the log', async () => {
  const onConnect = vi.fn();
  await new EnvoyClient('envoy.local', tokens(), fakeSend({
    ...metered,
    '/info': '<sn>1</sn><software>D8\n[Homebridge] fake \u001b[2J\u202e</software>',
    '/ivp/meters': Array.from({ length: 5000 }, () => ({ ...meters[0], meteringStatus: `bad\r\n${'x'.repeat(5000)}` })),
  }), { onConnect }).read().catch(() => undefined);
  const { firmware, meters: found } = onConnect.mock.calls[0]![0];
  expect(firmware).toBe('D8 [Homebridge] fake [2J');
  expect(found.length).toBeLessThan(50);
  expect(found[0].status).toMatch(/^bad x+$/);
  expect(found[0].status.length).toBeLessThan(100);
});

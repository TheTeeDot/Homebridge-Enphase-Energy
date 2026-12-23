import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeEach, expect, test } from 'vitest';

import { TokenSource } from '../src/envoy/auth.js';
import { fakeSend, jwt, SERIAL } from './samples.js';

const HOUR = 3_600_000;
const START = 1_766_520_000_000;
const account = { username: 'someone@example.com', password: 'hunter2' };
const token = jwt(START + 365 * 24 * HOUR);

let file: string;
beforeEach(async () => {
  file = join(await mkdtemp(join(tmpdir(), 'enphase-')), 'token.json');
});

const cloud = () => fakeSend({ '/login/login.json': { session_id: 'abc' }, '/tokens': token });

test('signs in once, then reuses the saved token after a restart', async () => {
  const send = cloud();
  expect(await new TokenSource(account, file, send, () => START).get(SERIAL)).toBe(token);
  expect(await new TokenSource(account, file, send, () => START).get(SERIAL)).toBe(token);
  expect(send.requests).toHaveLength(2);
  expect(send.requests.every((request) => request.url.startsWith('https:'))).toBe(true);
});

test('the saved file is private and holds no password, email or serial number', async () => {
  await new TokenSource(account, file, cloud(), () => START).get(SERIAL);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  const saved = await readFile(file, 'utf8');
  for (const secret of [account.username, account.password, SERIAL]) {
    expect(saved).not.toContain(secret);
  }
});

test('a token that is about to run out is renewed', async () => {
  let now = START;
  const send = cloud();
  const source = new TokenSource(account, file, send, () => now);
  await source.get(SERIAL);
  now += 365 * 24 * HOUR - 60_000;
  await source.get(SERIAL).catch(() => undefined);
  expect(send.requests).toHaveLength(4);
});

test('a refused login is not tried again for an hour', async () => {
  let now = START;
  const send = fakeSend({ '/login/login.json': 401 });
  const source = new TokenSource(account, file, send, () => now);
  await expect(source.get(SERIAL)).rejects.toThrow('refused');
  await expect(source.get(SERIAL)).rejects.toThrow('refused');
  expect(send.requests).toHaveLength(1);
  now += HOUR;
  await expect(source.get(SERIAL)).rejects.toThrow('refused');
  expect(send.requests).toHaveLength(2);
});

test('a new token that the Envoy refuses does not cause more logins', async () => {
  const source = new TokenSource(account, file, cloud(), () => START);
  await source.get(SERIAL);
  expect(() => source.reject()).toThrow('refused a new access token');
});

test('a pasted token needs no login, and an expired one is explained', async () => {
  const send = cloud();
  expect(await new TokenSource({ token }, file, send, () => START).get(SERIAL)).toBe(token);
  await expect(new TokenSource({ token: jwt(START - 1000) }, file, send, () => START).get(SERIAL)).rejects.toThrow('expired');
  await expect(new TokenSource({ token: 'nonsense' }, file, send, () => START).get(SERIAL)).rejects.toThrow('not a valid');
  expect(send.requests).toHaveLength(0);
});

test('a renewal that fails keeps the old token in use, and waits before trying again', async () => {
  let now = START;
  let working = true;
  const old = jwt(START + 365 * 24 * HOUR, START);
  const fresh = jwt(START + 800 * 24 * HOUR, START);
  const send = fakeSend({
    '/login/login.json': () => working ? { session_id: 'abc' } : 503,
    '/tokens': () => now === START ? old : fresh,
  });
  const source = new TokenSource(account, file, send, () => now);
  expect(await source.get(SERIAL)).toBe(old);
  now += 350 * 24 * HOUR;
  expect(await source.get(SERIAL)).toBe(old);
  expect(send.requests).toHaveLength(2);

  now += 9 * 24 * HOUR;
  working = false;
  expect(await source.get(SERIAL)).toBe(old);
  expect(await source.get(SERIAL)).toBe(old);
  expect(send.requests).toHaveLength(3);

  now += HOUR;
  working = true;
  expect(await source.get(SERIAL)).toBe(fresh);
});

test('a short-lived token is not renewed at every reading', async () => {
  const send = fakeSend({ '/login/login.json': { session_id: 'abc' }, '/tokens': jwt(START + 12 * HOUR, START) });
  let now = START;
  const source = new TokenSource(account, file, send, () => now);
  await source.get(SERIAL);
  now += 10 * HOUR;
  await source.get(SERIAL);
  expect(send.requests).toHaveLength(2);
});

test('a busy sign-in service is left alone for an hour', async () => {
  let now = START;
  const send = fakeSend({ '/login/login.json': 429 });
  const source = new TokenSource(account, file, send, () => now);
  await expect(source.get(SERIAL)).rejects.toThrow('429');
  now += HOUR - 1;
  await expect(source.get(SERIAL)).rejects.toThrow('429');
  expect(send.requests).toHaveLength(1);
});

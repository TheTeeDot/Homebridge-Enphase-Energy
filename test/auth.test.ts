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
  expect(send.requests.every((request) => request.url.startsWith('https:') && !request.selfSigned)).toBe(true);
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

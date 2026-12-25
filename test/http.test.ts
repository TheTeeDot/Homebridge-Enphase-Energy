import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, test } from 'vitest';

import { CertificateCheck, certificateCode } from '../src/envoy/certificate.js';
import { envoySend, send } from '../src/envoy/http.js';

function makeCertificate() {
  const folder = mkdtempSync(join(tmpdir(), 'enphase-cert-'));
  const [key, cert] = [join(folder, 'key.pem'), join(folder, 'cert.pem')];
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=envoy'], { stdio: 'ignore' });
  return { key: readFileSync(key), cert: readFileSync(cert) };
}

const own = makeCertificate();
const other = makeCertificate();
const code = ({ cert }: typeof own) => certificateCode(new X509Certificate(cert));

let file: string;
let servers: https.Server[] = [];

beforeEach(async () => {
  file = join(await mkdtemp(join(tmpdir(), 'enphase-')), 'certificate.json');
});

afterEach(() => {
  servers.forEach((server) => {
    server.close();
    server.closeAllConnections();
  });
  servers = [];
});

async function serve(certificate = own, onRequest: (path: string) => string | undefined = () => 'ok') {
  const seen = { requests: [] as string[], connections: 0 };
  const server = https.createServer(certificate, (request, response) => {
    seen.requests.push(request.url!);
    const reply = onRequest(request.url!);
    if (reply === undefined) {
      request.socket.destroy();
    } else {
      response.end(reply);
    }
  });
  server.on('secureConnection', () => {
    seen.connections += 1;
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `https://127.0.0.1:${(server.address() as AddressInfo).port}/`, seen, server };
}

test('keeps the connection to the Envoy open between readings', async () => {
  const { url, seen } = await serve();
  const get = envoySend(new CertificateCheck(file, 'envoy'));
  for (let reading = 0; reading < 3; reading += 1) {
    expect(await get({ url })).toEqual({ status: 200, body: 'ok' });
  }
  expect(seen.connections).toBe(1);
});

test('opens a new connection when the Envoy has dropped the old one', async () => {
  let drop = false;
  const { url, seen } = await serve(own, () => {
    const dropped = drop;
    drop = false;
    return dropped ? undefined : 'ok';
  });
  const get = envoySend(new CertificateCheck(file, 'envoy'));
  await get({ url });
  drop = true;
  expect((await get({ url })).body).toBe('ok');
  expect(seen.connections).toBe(2);
});

test('a changed certificate is refused before anything is sent, until it is accepted', async () => {
  const first = new CertificateCheck(file, 'envoy');
  await envoySend(first)({ url: (await serve()).url });
  await first.remember();

  const { url, seen } = await serve(other);
  await expect(envoySend(new CertificateCheck(file, 'envoy'))({ url, headers: { Authorization: 'secret' } })).rejects.toThrow(code(other));
  expect(seen.requests).toHaveLength(0);

  const accepting = new CertificateCheck(file, 'envoy', code(other));
  expect((await envoySend(accepting)({ url })).body).toBe('ok');
  await accepting.remember();
  expect((await envoySend(new CertificateCheck(file, 'envoy'))({ url })).body).toBe('ok');
});

test('a different address in the settings starts afresh', async () => {
  const first = new CertificateCheck(file, 'envoy');
  await first.check('aaa');
  await first.remember();
  await expect(new CertificateCheck(file, 'envoy').check('bbb')).rejects.toThrow('has changed');
  await expect(new CertificateCheck(file, 'new-envoy').check('bbb')).resolves.toBeUndefined();
});

test('the strict sender, used for Enphase, refuses a certificate nobody vouches for', async () => {
  const { url, seen } = await serve();
  await expect(send({ url })).rejects.toThrow('self-signed');
  expect(seen.requests).toHaveLength(0);
});

test('a reply that is too large is dropped', async () => {
  const { url } = await serve(own, () => 'x'.repeat(3_000_000));
  await expect(envoySend(new CertificateCheck(file, 'envoy'))({ url })).rejects.toThrow('too large');
});

test('a refused connection keeps its error code, which older firmware depends on', async () => {
  const { url, server } = await serve();
  await new Promise((resolve) => server.close(resolve));
  await expect(envoySend(new CertificateCheck(file, 'envoy'))({ url })).rejects.toMatchObject({ code: 'ECONNREFUSED' });
});

test('a device that answers before it has been checked is not believed', async () => {
  const { url, server } = await serve();
  server.on('secureConnection', (socket) => socket.write('HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nfake'));
  const slow = { check: () => new Promise<void>((resolve) => setTimeout(resolve, 100)) } as unknown as CertificateCheck;
  await expect(envoySend(slow)({ url })).rejects.toThrow('before anything was asked');
});

test('the strict sender stays strict when verification is turned off for all of Homebridge', async () => {
  const { url, seen } = await serve();
  const before = https.globalAgent.options.rejectUnauthorized;
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  https.globalAgent.options.rejectUnauthorized = false;
  try {
    await expect(send({ url, method: 'POST', body: 'password' })).rejects.toThrow('self-signed');
  } finally {
    delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    https.globalAgent.options.rejectUnauthorized = before;
  }
  expect(seen.requests).toHaveLength(0);
});

test('an insecure connection is only used if the Envoy has never had a secure one', async () => {
  let requests = 0;
  const server = http.createServer((_request, response) => {
    requests += 1;
    response.end('ok');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  try {
    expect((await envoySend(new CertificateCheck(file, 'envoy'))({ url })).body).toBe('ok');
    await expect(envoySend(new CertificateCheck(file, 'envoy', 'abc'))({ url })).rejects.toThrow('refusing secure');

    const first = new CertificateCheck(file, 'envoy');
    await first.check('aaa');
    await first.remember();
    await expect(envoySend(new CertificateCheck(file, 'envoy'))({ url })).rejects.toThrow('refusing secure');
    expect(requests).toBe(1);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

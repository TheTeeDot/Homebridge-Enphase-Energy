import http from 'node:http';
import https from 'node:https';
import type { TLSSocket } from 'node:tls';

import { type CertificateCheck, certificateCode } from './certificate.js';

export interface Request {
  url: string;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
}

export interface Response {
  status: number;
  body: string;
}

export type Send = (request: Request) => Promise<Response>;

const TIMEOUT = 20_000;
const MAX_BYTES = 2_000_000;

/** The Envoy had closed an idle connection, which only shows when it is next used. At most one is kept. */
class StaleConnection extends Error {}

/**
 * For Enphase's website, which gets the password. Its certificate is always verified: the agent is our own and says so,
 * because another plugin or an environment variable can turn verification off for everything that relies on the defaults.
 */
const verifying = new https.Agent({ rejectUnauthorized: true });
export const send: Send = (request) => exchange(request, verifying);

/** For the Envoy. Connections are kept open between readings, and its certificate is checked before anything is sent. */
export function envoySend(certificate: CertificateCheck): Send {
  const options = { keepAlive: true, maxFreeSockets: 1 };
  const plain = new http.Agent(options);
  // Sessions aren't resumed, so that every connection shows its certificate.
  const secure = new https.Agent({ ...options, maxCachedSessions: 0, rejectUnauthorized: false });
  return async (request) => {
    const isSecure = request.url.startsWith('https:');
    if (!isSecure) {
      await certificate.allowInsecure();
    }
    const once = () => isSecure ? exchange(request, secure, certificate) : exchange(request, plain);
    try {
      return await once();
    } catch (error) {
      if (error instanceof StaleConnection) {
        return once();
      }
      throw error;
    }
  };
}

async function checkCertificate(socket: TLSSocket, certificate: CertificateCheck): Promise<void> {
  const shown = socket.getPeerX509Certificate();
  if (!shown) {
    throw new Error('The Envoy did not show a certificate');
  }
  await certificate.check(certificateCode(shown));
}

/** Redirects are not followed, so a token or password only goes to the address it was meant for. */
function exchange({ url, method = 'GET', headers, body }: Request, agent?: http.Agent, certificate?: CertificateCheck): Promise<Response> {
  return new Promise((resolve, reject) => {
    let sent = false;
    const fail = (error: Error) => {
      if (error.name === 'AbortError' || error.name === 'TimeoutError') {
        reject(new Error(`No reply from ${new URL(url).host} within ${TIMEOUT / 1000} seconds`));
      } else if (request.reusedSocket && ['ECONNRESET', 'EPIPE'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        reject(new StaleConnection('The connection had been closed'));
      } else {
        reject(error);
      }
    };
    const options = { method, headers, agent, signal: AbortSignal.timeout(TIMEOUT) };
    const request = (url.startsWith('https:') ? https : http).request(url, options, (response) => {
      if (!sent) {
        request.destroy(new Error('A reply came before anything was asked'));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BYTES) {
          request.destroy(new Error('The reply was too large'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      response.on('error', fail);
    });
    // Nothing leaves before this, not even the headers.
    const go = () => {
      sent = true;
      request.end(body);
    };
    request.on('error', fail);
    if (!certificate) {
      go();
      return;
    }
    request.on('socket', (socket) => {
      if (request.reusedSocket) {
        go(); // Checked when it was opened.
        return;
      }
      socket.once('secureConnect', () => {
        checkCertificate(socket as TLSSocket, certificate).then(go).catch((error: Error) => request.destroy(error));
      });
    });
  });
}

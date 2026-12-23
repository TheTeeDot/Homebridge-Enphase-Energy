import http from 'node:http';
import https from 'node:https';
import type { Duplex } from 'node:stream';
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
/** An idle connection that the Envoy has closed only shows when it is next used. At most one is kept. */
const ATTEMPTS = 2;

class StaleConnection extends Error {}

/** For Enphase's website. Certificates are verified as usual. */
export const send: Send = (request) => exchange(request);

/** For the Envoy. Connections are kept open between readings, and its certificate is checked before anything is sent. */
export function envoySend(certificate: CertificateCheck): Send {
  const secure = new EnvoyAgent(certificate);
  const plain = new http.Agent({ keepAlive: true, maxFreeSockets: 1 });
  return async (request) => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await exchange(request, request.url.startsWith('https:') ? secure : plain);
      } catch (error) {
        if (!(error instanceof StaleConnection)) {
          throw error;
        }
        if (attempt === ATTEMPTS) {
          throw error.cause;
        }
      }
    }
  };
}

class EnvoyAgent extends https.Agent {
  constructor(private readonly certificate: CertificateCheck) {
    // Sessions aren't resumed, so that every connection shows its certificate.
    super({ keepAlive: true, maxFreeSockets: 1, maxCachedSessions: 0, rejectUnauthorized: false });
  }

  /** Hands the connection over only after the certificate has been checked. */
  override createConnection(
    options: https.RequestOptions, callback?: (error: Error | null, stream: Duplex) => void,
  ): undefined {
    const socket = super.createConnection(options) as TLSSocket;
    const fail = (error: Error) => {
      clearTimeout(timer);
      socket.destroy();
      callback?.(error, socket);
    };
    // The request gives up by itself, but it doesn't know about this connection yet.
    const timer = setTimeout(() => socket.destroy(new Error('The Envoy did not finish connecting')), TIMEOUT);
    socket.once('error', fail);
    socket.once('secureConnect', () => {
      const certificate = socket.getPeerX509Certificate();
      const checked = certificate
        ? this.certificate.check(certificateCode(certificate))
        : Promise.reject(new Error('The Envoy did not show a certificate'));
      checked.then(() => {
        clearTimeout(timer);
        socket.off('error', fail);
        callback?.(null, socket);
      }).catch(fail);
    });
    return undefined;
  }
}

/** Redirects are not followed, so a token or password only goes to the address it was meant for. */
function exchange({ url, method = 'GET', headers, body }: Request, agent?: http.Agent): Promise<Response> {
  return new Promise((resolve, reject) => {
    const fail = (error: Error) => {
      if (error.name === 'AbortError' || error.name === 'TimeoutError') {
        reject(new Error(`No reply from ${new URL(url).host} within ${TIMEOUT / 1000} seconds`));
      } else if (request.reusedSocket && ['ECONNRESET', 'EPIPE'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        reject(new StaleConnection('The connection had been closed', { cause: error }));
      } else {
        reject(error);
      }
    };
    const options = { method, headers, agent, signal: AbortSignal.timeout(TIMEOUT) };
    const request = (url.startsWith('https:') ? https : http).request(url, options, (response) => {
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
    request.on('error', fail);
    request.end(body);
  });
}

import http from 'node:http';
import https from 'node:https';

export interface Request {
  url: string;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  /** The Envoy signs its own certificate, so it can't be verified. Never set this for Enphase's website. */
  selfSigned?: boolean;
}

export interface Response {
  status: number;
  body: string;
}

export type Send = (request: Request) => Promise<Response>;

const TIMEOUT = 20_000;
const MAX_BYTES = 2_000_000;

/** Redirects are not followed, so a token or password only goes to the address it was meant for. */
export const send: Send = ({ url, method = 'GET', headers, body, selfSigned = false }) =>
  new Promise((resolve, reject) => {
    const options = { method, headers, signal: AbortSignal.timeout(TIMEOUT) };
    const onResponse = (response: http.IncomingMessage) => {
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
      response.on('error', reject);
    };
    const request = url.startsWith('https:')
      ? https.request(url, { ...options, rejectUnauthorized: !selfSigned }, onResponse)
      : http.request(url, options, onResponse);
    request.on('error', (error) => {
      reject(error.name === 'AbortError' || error.name === 'TimeoutError'
        ? new Error(`No reply from ${new URL(url).host} within ${TIMEOUT / 1000} seconds`)
        : error);
    });
    request.end(body);
  });

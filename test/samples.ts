import type { Request, Response, Send } from '../src/envoy/http.js';

// Made-up readings in the Envoy's format. The serial number is not a real one.
export const SERIAL = '000000000000';

export const info = (webTokens: boolean) => `<?xml version='1.0' encoding='UTF-8'?>
<envoy_info><time>1766520000</time><device><sn>${SERIAL}</sn><pn>800-00654-r08</pn>
<software>D8.3.5167</software><imeter>true</imeter></device>
<web-tokens>${webTokens}</web-tokens></envoy_info>`;

const meter = (eid: number, measurementType: string, state = 'enabled') =>
  ({ eid, state, measurementType, phaseMode: 'single', phaseCount: 1, meteringStatus: 'normal', statusFlags: [] });

export const meters = [
  meter(704643328, 'production'), meter(704643584, 'net-consumption'), meter(704643840, 'total-consumption'),
];

export const readings = [
  { eid: 704643328, timestamp: 1766520000, actEnergyDlvd: 5_000_000.5, actEnergyRcvd: 1200, activePower: 3200.25, channels: [] },
  { eid: 704643584, timestamp: 1766520000, actEnergyDlvd: 2_000_000, actEnergyRcvd: 3_000_000, activePower: -1500.5, channels: [] },
  { eid: 704643840, timestamp: 1766520000, actEnergyDlvd: 4_000_000, actEnergyRcvd: 0, activePower: 1699.75, channels: [] },
];

export const production = { wattHoursToday: 100, wattHoursSevenDays: 700, wattHoursLifetime: 4_900_000, wattsNow: 3100 };

export function jwt(expiresAt: number, issuedAt?: number): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'ES256' })}.${part({ exp: Math.floor(expiresAt / 1000), ...(issuedAt === undefined ? {} : { iat: Math.floor(issuedAt / 1000) }) })}.signature`;
}

type Reply = object | string | number;

/** Answers by the end of the address. A number is a status with no body. */
export function fakeSend(replies: Record<string, Reply | ((request: Request) => Reply)>): Send & { requests: Request[] } {
  const requests: Request[] = [];
  const send = async (request: Request): Promise<Response> => {
    requests.push(request);
    const entry = replies[new URL(request.url).pathname];
    const reply = typeof entry === 'function' ? entry(request) : entry ?? 404;
    if (typeof reply === 'number') {
      return { status: reply, body: '' };
    }
    return { status: 200, body: typeof reply === 'string' ? reply : JSON.stringify(reply) };
  };
  return Object.assign(send, { requests });
}

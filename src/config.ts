export interface Config {
  host: string;
  username?: string;
  password?: string;
  token?: string;
  /** Set by the user to accept an Envoy whose certificate has changed. */
  certificateCode?: string;
  house: boolean;
  grid: boolean;
  solar: boolean;
  battery: boolean;
  pollSeconds: number;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

export function parseConfig(raw: Record<string, unknown>): Config {
  const host = text(raw.host) ?? 'envoy.local';
  // Letters, digits, dots, hyphens and an optional port: anything else is a pasted URL or a typo.
  if (!/^[a-z0-9.-]+(:\d+)?$/i.test(host)) {
    throw new Error('The Envoy address must be only an IP address or host name, such as 192.168.1.50 or envoy.local.');
  }
  const poll = Number(raw.pollSeconds ?? 30);
  return {
    host,
    username: text(raw.username),
    // Not trimmed: a password may start or end with a space.
    password: typeof raw.password === 'string' && raw.password !== '' ? raw.password : undefined,
    token: text(raw.token)?.replace(/\s+/g, ''),
    certificateCode: text(raw.certificateCode)?.replace(/\s+/g, '').toLowerCase(),
    house: raw.house !== false,
    grid: raw.grid !== false,
    solar: raw.solar !== false,
    battery: raw.battery !== false,
    pollSeconds: Number.isFinite(poll) ? Math.min(300, Math.max(15, poll)) : 30,
  };
}

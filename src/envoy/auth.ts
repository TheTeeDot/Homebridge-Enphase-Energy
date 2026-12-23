import { createHash } from 'node:crypto';

import type { Config } from '../config.js';
import { readJson, writeJson } from '../files.js';
import type { Send } from './http.js';

const LOGIN_URL = 'https://enlighten.enphaseenergy.com/login/login.json';
const TOKEN_URL = 'https://entrez.enphaseenergy.com/tokens';
const HOUR = 3_600_000;
/** Renew a token this long before it runs out. */
const EXPIRY_MARGIN = 10 * 60_000;

/** A sign-in problem that needs the user, as opposed to a network fault. */
export class AuthError extends Error {}

/** When a token runs out, in milliseconds. Undefined if it isn't a readable token. */
export function tokenExpiry(token: string): number | undefined {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'));
    return typeof payload.exp === 'number' ? payload.exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/** Gets, keeps and renews the token that Envoy firmware 7 and later asks for. */
export class TokenSource {
  private token?: string;
  private loaded = false;
  private obtainedAt = -Infinity;
  private refusal?: { error: AuthError; at: number };

  constructor(
    private readonly config: Pick<Config, 'username' | 'password' | 'token'>,
    private readonly file: string,
    private readonly send: Send,
    private readonly now: () => number = Date.now,
  ) {}

  async get(serial: string): Promise<string> {
    if (this.config.token) {
      const expiry = tokenExpiry(this.config.token);
      if (expiry === undefined) {
        throw new AuthError('The access token in the settings is not a valid Enphase token. Copy the whole token again.');
      }
      if (expiry <= this.now()) {
        throw new AuthError('The access token in the settings has expired. Get a new one from https://entrez.enphaseenergy.com.');
      }
      return this.config.token;
    }

    // The saved token belongs to one account and one Envoy. Only a fingerprint of them is saved.
    const owner = createHash('sha256').update(`${this.config.username}\n${serial}`).digest('hex');
    if (!this.loaded) {
      this.loaded = true;
      const saved = await readJson(this.file) as { owner?: unknown; token?: unknown } | undefined;
      if (saved?.owner === owner && typeof saved.token === 'string') {
        this.token = saved.token;
      }
    }
    if (this.token && (tokenExpiry(this.token) ?? 0) > this.now() + EXPIRY_MARGIN) {
      return this.token;
    }

    // Repeated bad logins could lock the account, so wait an hour after a refusal.
    if (this.refusal && this.now() - this.refusal.at < HOUR) {
      throw this.refusal.error;
    }
    try {
      this.token = await this.login(serial);
    } catch (error) {
      if (error instanceof AuthError) {
        this.refusal = { error, at: this.now() };
      }
      throw error;
    }
    this.refusal = undefined;
    this.obtainedAt = this.now();
    await writeJson(this.file, { owner, token: this.token });
    return this.token;
  }

  /** The Envoy refused the token. Throws if a new one would not help. */
  reject(): void {
    if (this.config.token) {
      throw new AuthError('The Envoy refused the access token in the settings. Check that it was made for this Envoy.');
    }
    if (this.now() - this.obtainedAt < HOUR) {
      throw new AuthError('The Envoy refused a new access token. Check that this Enphase account can see this Envoy.');
    }
    this.token = undefined;
  }

  private async login(serial: string): Promise<string> {
    const { username, password } = this.config;
    if (!username || !password) {
      throw new AuthError('This Envoy needs a sign-in. Add your Enphase account email and password, or an access token, in the settings.');
    }
    const login = await this.send({
      url: LOGIN_URL,
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ 'user[email]': username, 'user[password]': password }).toString(),
    });
    if (login.status === 401 || login.status === 403) {
      throw new AuthError('Enphase refused the account email or password.');
    }
    if (login.status !== 200) {
      throw new Error(`Enphase's sign-in service replied with status ${login.status}`);
    }
    const session = sessionId(login.body);
    if (!session) {
      throw new AuthError('Enphase did not complete the sign-in. If the account uses multi-factor authentication, paste an access token instead.');
    }
    const reply = await this.send({
      url: TOKEN_URL,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: session, serial_num: serial, username }),
    });
    const token = reply.body.trim();
    if (reply.status !== 200) {
      throw new Error(`Enphase's token service replied with status ${reply.status}`);
    }
    if (tokenExpiry(token) === undefined) {
      throw new AuthError('Enphase did not return an access token for this Envoy. Check that this account can see it.');
    }
    return token;
  }
}

function sessionId(body: string): string | undefined {
  try {
    const id = JSON.parse(body).session_id;
    return typeof id === 'string' && id !== '' ? id : undefined;
  } catch {
    return undefined;
  }
}

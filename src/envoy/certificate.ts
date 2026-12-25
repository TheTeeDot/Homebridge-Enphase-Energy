import { createHash, type X509Certificate } from 'node:crypto';

import { readJson, writeJson } from '../files.js';

/** A short code for a certificate's key. A certificate that is renewed with the same key keeps its code. */
export function certificateCode(certificate: X509Certificate): string {
  const key = certificate.publicKey.export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(key).digest('hex').slice(0, 32);
}

/**
 * The Envoy signs its own certificate, so nobody vouches for it. Instead, the first one seen at an address is
 * remembered, and any other is refused until the user accepts it.
 */
export class CertificateCheck {
  private known?: string;
  private loading?: Promise<void>;
  private saved = false;

  constructor(private readonly file: string, private readonly host: string, private readonly accepted?: string) {}

  /** Throws if this is not the certificate that belongs to the Envoy. */
  async check(code: string): Promise<void> {
    await (this.loading ??= this.load());
    if (this.known !== undefined && code !== this.known && code !== this.accepted) {
      throw new Error('The Envoy\'s certificate has changed, so nothing was sent to it. This can happen after an Envoy firmware ' +
        'update or replacement. If that is what happened, enter this as the Envoy certificate code in the settings and restart: ' +
        code);
    }
    if (code !== this.known) {
      this.known = code;
      this.saved = false;
    }
  }

  /** Throws if the Envoy has used a secure connection before. Otherwise, blocking that one would get around the check. */
  async allowInsecure(): Promise<void> {
    await (this.loading ??= this.load());
    if (this.known !== undefined || this.accepted !== undefined) {
      throw new Error('The Envoy is refusing secure connections. It may be restarting. It has used them before, so an insecure one was not tried.');
    }
  }

  /** Called once the device has answered like an Envoy, so that a mistyped address is not remembered. */
  async remember(): Promise<void> {
    if (this.known !== undefined && !this.saved) {
      await writeJson(this.file, { host: this.host, code: this.known });
      this.saved = true;
    }
  }

  private async load(): Promise<void> {
    const saved = await readJson(this.file).catch(() => undefined) as { host?: unknown; code?: unknown } | undefined;
    if (saved?.host === this.host && typeof saved.code === 'string') {
      this.known = saved.code;
      this.saved = true;
    }
  }
}

import { createHmac, timingSafeEqual } from 'node:crypto';

export const ACCOUNT_ID_RE = /^[a-z0-9][a-z0-9_-]{2,39}$/;

/**
 * Stateless bearer tokens: `<accountId>.<hmac-sha256(accountId)>`. Good enough for a demo
 * venue and keeps auth state out of the deterministic engine; real deployments would put an
 * OIDC / API-key service in front (see roadmap).
 */
export class TokenService {
  constructor(private readonly secret: string) {}

  issue(accountId: string): string {
    if (!ACCOUNT_ID_RE.test(accountId)) throw new Error('invalid account id');
    return `${accountId}.${this.sign(accountId)}`;
  }

  verify(token: string | undefined): string | null {
    if (!token) return null;
    const dot = token.lastIndexOf('.');
    if (dot <= 0) return null;
    const accountId = token.slice(0, dot);
    if (!ACCOUNT_ID_RE.test(accountId)) return null;
    const given = Buffer.from(token.slice(dot + 1));
    const expected = Buffer.from(this.sign(accountId));
    return given.length === expected.length && timingSafeEqual(given, expected) ? accountId : null;
  }

  private sign(accountId: string): string {
    return createHmac('sha256', this.secret).update(accountId).digest('base64url');
  }
}

export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

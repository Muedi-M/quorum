import { randomBytes, timingSafeEqual } from 'node:crypto';
import { id, now, sha256 } from '../lib/ids.js';
import { ApiError } from '../lib/errors.js';

export const SCOPES = ['engine:read', 'engine:write', 'expert:work', 'koni:read', 'koni:write', 'lab:read', 'webhooks:write', 'admin'];

/** Returns the plaintext key exactly once. Stored: prefix (lookup) + sha256(secret). Keys are 192-bit random -> fast hash is sufficient (no KDF needed). */
export function issueKey(db, orgId, scopes, ratePerMin = 600) {
  const prefix = randomBytes(6).toString('hex'), secret = randomBytes(24).toString('base64url');
  db.run('INSERT INTO api_keys(id,org_id,prefix,hash,scopes,rate_per_min,created_at) VALUES (?,?,?,?,?,?,?)', id('key'), orgId, prefix, sha256(secret), scopes.join(' '), ratePerMin, now());
  return `qk_live_${prefix}_${secret}`;
}

export function authenticate(db, header) {
  const m = /^Bearer qk_live_([0-9a-f]{12})_([A-Za-z0-9_-]{32})$/.exec(header ?? '');
  if (!m) throw new ApiError(401, 'unauthenticated', 'missing or malformed API key');
  const k = db.get('SELECT * FROM api_keys WHERE prefix=? AND revoked_at IS NULL', m[1]);
  if (!k || !timingSafeEqual(Buffer.from(k.hash, 'hex'), Buffer.from(sha256(m[2]), 'hex'))) throw new ApiError(401, 'unauthenticated', 'invalid API key');
  return { keyId: k.id, orgId: k.org_id, scopes: new Set(k.scopes.split(' ')), ratePerMin: k.rate_per_min };
}

export const requireScope = (ctx, scope) => {
  if (!ctx.scopes.has(scope) && !ctx.scopes.has('admin')) throw new ApiError(403, 'insufficient_scope', `requires scope ${scope}`);
};

/** Token bucket per key, in-memory (single node). O(1). For multi-node, move to Redis with a Lua script. */
export class RateLimiter {
  buckets = new Map();
  take(key, perMin, cost = 1) {
    const t = performance.now(), cap = perMin, rate = perMin / 60_000;
    const b = this.buckets.get(key) ?? { tokens: cap, t };
    b.tokens = Math.min(cap, b.tokens + (t - b.t) * rate); b.t = t;
    if (b.tokens < cost) { this.buckets.set(key, b); return { ok: false, retryAfterS: Math.ceil((cost - b.tokens) / rate / 1000), remaining: 0 }; }
    b.tokens -= cost; this.buckets.set(key, b);
    return { ok: true, remaining: Math.floor(b.tokens), limit: cap };
  }
}

// Transactional outbox -> signed webhook delivery with exponential backoff + jitter.
import { createHmac } from 'node:crypto';
import { id, now } from './ids.js';
import { J } from '../db/index.js';

export function emit(db, orgId, type, payload) {
  const evId = id('evt'), t = now();
  db.run('INSERT INTO events(id,org_id,type,payload,created_at) VALUES (?,?,?,?,?)', evId, orgId, type, J.str(payload), t);
  for (const h of db.all('SELECT id, events FROM webhooks WHERE org_id=? AND active=1', orgId)) {
    const subs = J.parse(h.events, []);
    if (subs.includes('*') || subs.includes(type) || subs.some((s) => s.endsWith('.*') && type.startsWith(s.slice(0, -1))))
      db.run('INSERT INTO deliveries(id,webhook_id,event_id,next_attempt_at) VALUES (?,?,?,?)', id('dlv'), h.id, evId, t);
  }
  return evId;
}

/** Stripe-style signature: header `Quorum-Signature: t=<unix>,v1=<hex hmac_sha256(secret, t + "." + body)>`. */
export const sign = (secret, t, body) => createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');

export function startDispatcher(db, { intervalMs = 2000, maxAttempts = 8, fetchImpl = fetch } = {}) {
  let busy = false;
  const tick = async () => {
    if (busy) return; busy = true;
    try {
      const due = db.all(`SELECT d.id, d.attempts, w.url, w.secret, e.id eid, e.type, e.payload, e.created_at
        FROM deliveries d JOIN webhooks w ON w.id=d.webhook_id JOIN events e ON e.id=d.event_id
        WHERE d.status='pending' AND d.next_attempt_at<=? LIMIT 50`, now());
      await Promise.all(due.map(async (d) => {
        const body = JSON.stringify({ id: d.eid, type: d.type, created_at: d.created_at, data: J.parse(d.payload) });
        const t = Math.floor(Date.now() / 1000);
        try {
          const r = await fetchImpl(d.url, { method: 'POST', body, signal: AbortSignal.timeout(10_000),
            headers: { 'content-type': 'application/json', 'quorum-signature': `t=${t},v1=${sign(d.secret, t, body)}` } });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          db.run(`UPDATE deliveries SET status='delivered', attempts=attempts+1 WHERE id=?`, d.id);
        } catch (e) {
          const a = d.attempts + 1, backoff = Math.min(3600_000, 2 ** a * 1000) * (0.5 + Math.random());
          db.run(`UPDATE deliveries SET attempts=?, last_error=?, status=?, next_attempt_at=? WHERE id=?`,
            a, String(e.message).slice(0, 500), a >= maxAttempts ? 'dead' : 'pending', now() + backoff, d.id);
        }
      }));
    } finally { busy = false; }
  };
  const h = setInterval(tick, intervalMs); h.unref();
  return { stop: () => clearInterval(h), tick };
}

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRouter, } from './api/routes.js';
import { readJson, validate } from './http/router.js';
import { authenticate, requireScope, RateLimiter } from './http/auth.js';
import { ApiError } from './lib/errors.js';
import { id, now, sha256 } from './lib/ids.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const STATIC = { '/vendor/three/': join(ROOT, 'node_modules/three/build/'), '/vendor/three-addons/': join(ROOT, 'node_modules/three/examples/jsm/'), '/': join(ROOT, 'public/') };
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };
const IDEM_TTL = 24 * 3600_000;

export function createApp(db, { log = console } = {}) {
  const router = buildRouter(), rl = new RateLimiter();
  const spec = router.openapi({ title: 'Quorum API', version: '1.0.0',
    description: 'Human-data services (Data Engine), AI recruiter (Koni), and Research Lab evaluation harness.' });

  const send = (res, status, body, headers = {}) => {
    const raw = typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(raw);
  };

  async function serveStatic(req, res, path) {
    for (const [pre, dir] of Object.entries(STATIC)) {
      if (!path.startsWith(pre)) continue;
      const rel = normalize(path.slice(pre.length) || 'index.html').replace(/^(\.\.[/\\])+/, '');
      const file = join(dir, rel);
      if (!file.startsWith(dir)) return false;
      try { const buf = await readFile(file); res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'cache-control': pre === '/' ? 'no-cache' : 'public, max-age=86400' }); res.end(buf); return true; }
      catch { return false; }
    }
    return false;
  }

  const handler = async (req, res) => {
    const reqId = id('req'), t0 = performance.now();
    const url = new URL(req.url, 'http://x'), path = url.pathname.replace(/\/+$/, '') || '/';
    res.setHeader('x-request-id', reqId);
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'authorization, content-type, idempotency-key');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    try {
      if (req.method === 'OPTIONS') return send(res, 204, '');
      if (path === '/openapi.json') return send(res, 200, spec);
      if (path === '/healthz') return send(res, 200, { ok: true });
      if (!path.startsWith('/v1/')) {
        if (req.method === 'GET' && (await serveStatic(req, res, path === '/' ? '/index.html' : path))) return;
        throw new ApiError(404, 'not_found', 'no such route');
      }
      const m = router.match(req.method, path);
      if (!m) throw new ApiError(404, 'not_found', 'no such route');
      const { route, params } = m;
      let ctx = null;
      if (!route.public) { ctx = authenticate(db, req.headers.authorization); requireScope(ctx, route.scope); }
      const lim = rl.take(ctx?.keyId ?? `ip:${req.socket.remoteAddress}`, ctx?.ratePerMin ?? 60);
      res.setHeader('x-ratelimit-remaining', lim.remaining);
      if (!lim.ok) throw new ApiError(429, 'rate_limited', 'rate limit exceeded', { retry_after_s: lim.retryAfterS });
      let body = route.body ? validate(route.body, await readJson(req)) : (req.method === 'POST' ? await readJson(req) : undefined);

      // Idempotency: replay stored response for same (org,key); reject key reuse with a different body.
      const ik = route.idempotent && ctx && req.headers['idempotency-key'];
      let rh;
      if (ik) {
        rh = sha256(`${req.method} ${path} ${JSON.stringify(body)}`);
        const hit = db.get('SELECT * FROM idempotency WHERE org_id=? AND key=? AND created_at>?', ctx.orgId, ik, now() - IDEM_TTL);
        if (hit) { if (hit.request_hash !== rh) throw new ApiError(422, 'idempotency_mismatch', 'Idempotency-Key reused with different request'); return send(res, hit.status, hit.body, { 'idempotent-replayed': 'true' }); }
      }
      const out = await route.handler({ db, ctx, params, body, query: url.searchParams });
      if (out?.raw !== undefined) { res.writeHead(200, out.headers); return res.end(out.raw); }
      const status = req.method === 'POST' && route.op?.startsWith('create') ? 201 : 200;
      const raw = JSON.stringify(out);
      if (ik) db.run('INSERT OR REPLACE INTO idempotency(org_id,key,request_hash,status,body,created_at) VALUES (?,?,?,?,?,?)', ctx.orgId, ik, rh, status, raw, now());
      send(res, status, raw);
    } catch (e) {
      const err = e instanceof ApiError ? e : new ApiError(500, 'internal', 'internal error');
      if (!(e instanceof ApiError)) log.error?.(`[${reqId}]`, e);
      send(res, err.status, { error: { code: err.code, message: err.message, details: err.details, request_id: reqId } },
        err.status === 429 ? { 'retry-after': String(err.details.retry_after_s) } : {});
    } finally {
      log.info?.(`${req.method} ${path} ${res.statusCode} ${(performance.now() - t0).toFixed(1)}ms`);
    }
  };
  return { server: createServer(handler), router, spec };
}

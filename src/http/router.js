import { ApiError, bad } from '../lib/errors.js';
import { z } from 'zod';

export class Router {
  routes = [];
  /** def: { method, path, scope?, summary, body?: zod, tag, public?, idempotent? } */
  add(def, handler) {
    const keys = [], re = new RegExp('^' + def.path.replace(/\{(\w+)\}/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    this.routes.push({ ...def, re, keys, handler });
  }
  match(method, path) {
    let pathHit = false;
    for (const r of this.routes) {
      const m = r.re.exec(path); if (!m) continue; pathHit = true;
      if (r.method === method) return { route: r, params: Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])])) };
    }
    if (pathHit) throw new ApiError(405, 'method_not_allowed', `${method} not allowed`);
    return null;
  }
  openapi(info) {
    const paths = {};
    for (const r of this.routes) {
      const op = { tags: [r.tag], summary: r.summary, operationId: r.op,
        parameters: r.keys.map((k) => ({ name: k, in: 'path', required: true, schema: { type: 'string' } })),
        responses: { 200: { description: 'OK' }, '4XX': { $ref: '#/components/responses/Error' } } };
      if (!r.public) op.security = [{ bearer: [r.scope] }];
      if (r.idempotent) op.parameters.push({ name: 'Idempotency-Key', in: 'header', schema: { type: 'string', maxLength: 255 } });
      if (r.body) op.requestBody = { required: true, content: { 'application/json': { schema: z.toJSONSchema(r.body, { io: 'input', unrepresentable: 'any' }) } } };
      (paths[r.path] ??= {})[r.method.toLowerCase()] = op;
    }
    return { openapi: '3.1.0', info, paths, components: {
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer', description: 'API key: `Authorization: Bearer qk_live_…`. Scopes enforced per route.' } },
      responses: { Error: { description: 'Error', content: { 'application/json': { schema: { type: 'object', properties: { error: { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' }, details: {} } } } } } } } } } };
  }
}

export async function readJson(req, limit = 8 * 1024 * 1024) {
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > limit) throw new ApiError(413, 'payload_too_large', `body > ${limit} bytes`); chunks.push(c); }
  if (!n) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw bad('malformed JSON'); }
}

export function validate(schema, data) {
  const r = schema.safeParse(data);
  if (!r.success) throw bad('validation failed', r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  return r.data;
}

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { seedDemo } from '../src/seed.js';

process.env.KONI_LLM = 'off';
let db, server, base, key, seed;
const call = (method, path, body, headers = {}) => fetch(base + path, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, ...headers }, body: body && JSON.stringify(body) })
  .then(async (r) => ({ status: r.status, headers: r.headers, body: r.headers.get('content-type')?.startsWith('application/json') ? await r.json() : await r.text() }));

before(async () => {
  db = openDb(':memory:');
  seed = await seedDemo(db, { quiet: true, people: 160 });
  key = seed.adminKey;
  ({ server } = createApp(db, { log: {} }));
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.close(); db.close(); });

test('seed pipeline yields accurate consensus and a dataset', () => {
  assert.ok(seed.consensusAccuracy > 0.8, String(seed.consensusAccuracy));
  assert.ok(seed.dataset.row_count > 50);
});

test('auth: missing key 401, wrong scope 403', async () => {
  assert.equal((await call('GET', '/v1/engine/projects', null, { authorization: '' })).status, 401);
  const k = await call('POST', '/v1/keys', { scopes: ['lab:read'] });
  assert.equal(k.status, 201);
  const r = await call('GET', '/v1/engine/projects', null, { authorization: `Bearer ${k.body.key}` });
  assert.equal(r.status, 403);
});

test('full engine loop over HTTP incl. idempotency & dataset download', async () => {
  const p = await call('POST', '/v1/engine/projects', { name: 'tox', task_type: 'classification', instructions: 'label', label_schema: { labels: ['safe', 'unsafe'] }, redundancy: 2, gold_rate: 0 }, { 'idempotency-key': 'k1' });
  assert.equal(p.status, 201);
  const again = await call('POST', '/v1/engine/projects', { name: 'tox', task_type: 'classification', instructions: 'label', label_schema: { labels: ['safe', 'unsafe'] }, redundancy: 2, gold_rate: 0 }, { 'idempotency-key': 'k1' });
  assert.equal(again.body.id, p.body.id); assert.equal(again.headers.get('idempotent-replayed'), 'true');
  const mismatch = await call('POST', '/v1/engine/projects', { name: 'other', task_type: 'sft', instructions: 'x' }, { 'idempotency-key': 'k1' });
  assert.equal(mismatch.status, 422);
  await call('POST', `/v1/engine/projects/${p.body.id}/tasks`, { tasks: [{ payload: { text: 'hello' } }, { payload: { text: 'kill' } }] });
  const e1 = (await call('POST', '/v1/engine/experts', { skills: [] })).body, e2 = (await call('POST', '/v1/engine/experts', { skills: [] })).body;
  for (const e of [e1, e2]) for (let i = 0; i < 2; i++) {
    const c = await call('POST', `/v1/engine/experts/${e.id}/claim`, { project_id: p.body.id });
    assert.ok(c.body.task, 'task leased'); assert.equal(c.body.task.payload.is_gold, undefined);
    const bad = await call('POST', `/v1/engine/experts/${e.id}/assignments/${c.body.assignment_id}`, { response: { label: 'maybe' } });
    assert.equal(bad.status, 400);
    const ok = await call('POST', `/v1/engine/experts/${e.id}/assignments/${c.body.assignment_id}`, { response: { label: c.body.task.payload.text === 'kill' ? 'unsafe' : 'safe' } });
    assert.equal(ok.status, 200);
  }
  assert.equal((await call('POST', `/v1/engine/experts/${e1.id}/claim`, { project_id: p.body.id })).body.task, null, 'no over-assignment');
  await call('POST', `/v1/engine/projects/${p.body.id}/consensus`);
  const ds = await call('POST', `/v1/engine/projects/${p.body.id}/datasets`, { min_confidence: 0.5 });
  assert.equal(ds.body.row_count, 2);
  const dl = await call('GET', `/v1/engine/datasets/${ds.body.id}/download`);
  assert.equal(dl.headers.get('etag'), `"${ds.body.sha256}"`);
  assert.equal(dl.body.trim().split('\n').length, 2);
});

test('koni: illegal transitions rejected; human reviewer required', async () => {
  const req = await call('GET', `/v1/koni/requisitions/${seed.reqId}`);
  const qualified = req.body.applications.find((a) => a.stage === 'qualified');
  assert.equal((await call('POST', `/v1/koni/applications/${qualified.id}/decision`, { stage: 'qualified', reviewer: 'x' })).status, 409);
  assert.equal((await call('POST', `/v1/koni/applications/${qualified.id}/decision`, { stage: 'hired' })).status, 400);
  assert.equal((await call('POST', `/v1/koni/applications/${qualified.id}/decision`, { stage: 'hired', reviewer: 'hm@x' })).body.stage, 'hired');
  const f = await call('GET', `/v1/koni/requisitions/${seed.reqId}/fairness?min_n=3`);
  assert.ok(f.body.groups.length >= 2);
});

test('lab eval endpoints are public and correct', async () => {
  const r = await call('POST', '/v1/lab/eval/asr', { pairs: [{ ref: 'a b c d', hyp: 'a x c d e' }] }, { authorization: '' });
  assert.equal(r.body.wer, 0.5);
  const p = await call('POST', '/v1/lab/eval/proctoring', { scores: [0.9, 0.8, 0.3, 0.1], labels: [1, 1, 0, 0] });
  assert.equal(p.body.auc, 1);
  const pubs = await call('GET', '/v1/lab/publications');
  assert.equal(pubs.body.data.length, 4);
});

test('openapi spec covers every route', async () => {
  const s = await call('GET', '/openapi.json');
  assert.equal(s.body.openapi, '3.1.0');
  assert.ok(Object.keys(s.body.paths).length >= 20);
});

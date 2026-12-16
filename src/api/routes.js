import { z } from 'zod';
import { randomBytes } from 'node:crypto';
import { Router } from '../http/router.js';
import * as E from '../engine/engine.js';
import * as K from '../koni/koni.js';
import { asrEval, proctoringEval, recruiterEval } from '../lab/metrics.js';
import { J } from '../db/index.js';
import { id, now } from '../lib/ids.js';
import { notFound, bad } from '../lib/errors.js';
import { issueKey, SCOPES } from '../http/auth.js';
import { trustMean } from '../engine/quality.js';

const s = {
  project: z.object({
    name: z.string().min(1).max(200), task_type: z.enum(['classification', 'preference', 'rubric', 'sft', 'transcription']),
    instructions: z.string().min(1).max(20000), label_schema: z.record(z.string(), z.any()).optional(),
    required_skills: z.array(z.string()).max(20).optional(), redundancy: z.number().int().min(1).max(15).optional(),
    gold_rate: z.number().min(0).max(0.5).optional(), min_trust: z.number().min(0).max(1).optional(), pay_cents_per_task: z.number().int().min(0).optional(),
  }),
  tasks: z.object({ tasks: z.array(z.object({ payload: z.record(z.string(), z.any()), is_gold: z.boolean().optional(), gold_answer: z.record(z.string(), z.any()).optional(), priority: z.number().int().optional() })).min(1).max(5000) }),
  claim: z.object({ project_id: z.string().optional() }),
  submit: z.object({ response: z.record(z.string(), z.any()) }),
  expert: z.object({ talent_id: z.string().optional(), skills: z.array(z.string()).max(50) }),
  dataset: z.object({ format: z.enum(['sft', 'dpo', 'labels']).optional(), min_confidence: z.number().min(0).max(1).optional() }),
  talent: z.object({ talent: z.array(z.object({ name: z.string(), email: z.string().email().optional(), country: z.string().length(2).optional(), timezone: z.string().optional(),
    languages: z.array(z.string()).optional(), skills: z.record(z.string(), z.number().min(0).max(5)).optional(), years_exp: z.number().optional(),
    headline: z.string().max(300).optional(), profile_text: z.string().max(50000).optional(), source: z.string().optional(),
    demographics: z.record(z.string(), z.string()).optional().describe('Self-reported, opt-in. Used only for adverse-impact audits; never read by scoring.') })).min(1).max(10000) }),
  req: z.object({ title: z.string().min(1), description: z.string().min(1), must_have: z.array(z.string()).optional(), nice_to_have: z.array(z.string()).optional(),
    countries: z.array(z.string()).optional(), languages: z.array(z.string()).optional(), volume: z.number().int().min(1).optional(),
    purpose: z.enum(['client_hire', 'data_engine']).optional(), project_id: z.string().optional(), qualify_threshold: z.number().min(0).max(1).optional() }),
  source: z.object({ limit: z.number().int().min(1).max(1000).optional() }),
  answers: z.object({ answers: z.array(z.object({ question_id: z.string(), text: z.string().max(20000), elapsed_ms: z.number().optional() })).min(1),
    proctor_events: z.array(z.object({ type: z.enum(['tab_blur', 'paste', 'face_absent', 'multiple_faces', 'voice_overlap']), chars: z.number().optional(), ms: z.number().optional(), at: z.number().optional() })).optional() }),
  decision: z.object({ stage: z.enum(['qualified', 'rejected', 'hired', 'withdrawn']), reviewer: z.string().min(1), note: z.string().max(5000).optional() }),
  asr: z.object({ pairs: z.array(z.object({ ref: z.string(), hyp: z.string(), group: z.string().optional() })).min(1).max(50000) }),
  proctor: z.object({ scores: z.array(z.number().min(0).max(1)).min(2), labels: z.array(z.union([z.literal(0), z.literal(1)])).min(2) }),
  recruiter: z.object({ queries: z.array(z.object({ ranked: z.array(z.string()), relevance: z.record(z.string(), z.number()) })).optional(),
    decisions: z.array(z.object({ ai: z.boolean(), human: z.boolean() })).optional(), k: z.number().int().min(1).max(100).optional() }),
  webhook: z.object({ url: z.string().url(), events: z.array(z.string()).min(1) }),
  key: z.object({ scopes: z.array(z.enum(SCOPES)).min(1), rate_per_min: z.number().int().min(1).max(100000).optional() }),
};

export function buildRouter() {
  const r = new Router();
  const R = (method, path, meta, h) => r.add({ method, path, ...meta }, h);

  // ── Data Engine ──
  const ENG = { tag: 'Data Engine' };
  R('POST', '/v1/engine/projects', { ...ENG, op: 'createProject', scope: 'engine:write', body: s.project, idempotent: true, summary: 'Create a human-data project (classification | preference | rubric | sft | transcription)' },
    ({ db, ctx, body }) => E.createProject(db, ctx.orgId, body));
  R('GET', '/v1/engine/projects', { ...ENG, op: 'listProjects', scope: 'engine:read', summary: 'List projects' },
    ({ db, ctx }) => ({ data: db.all('SELECT id,name,task_type,status,redundancy,gold_rate,created_at FROM projects WHERE org_id=? ORDER BY created_at DESC', ctx.orgId) }));
  R('GET', '/v1/engine/projects/{id}', { ...ENG, op: 'getProject', scope: 'engine:read', summary: 'Project with throughput & quality stats (gold accuracy w/ Wilson CI)' },
    ({ db, ctx, params }) => E.projectStats(db, ctx.orgId, params.id));
  R('POST', '/v1/engine/projects/{id}/tasks', { ...ENG, op: 'addTasks', scope: 'engine:write', body: s.tasks, idempotent: true, summary: 'Bulk-enqueue tasks (incl. gold)' },
    ({ db, ctx, params, body }) => E.addTasks(db, ctx.orgId, params.id, body.tasks));
  R('POST', '/v1/engine/projects/{id}/consensus', { ...ENG, op: 'computeConsensus', scope: 'engine:write', summary: 'Recompute consensus (Dawid–Skene / trust-weighted / WER-medoid)' },
    ({ db, ctx, params }) => E.computeConsensus(db, ctx.orgId, params.id));
  R('GET', '/v1/engine/projects/{id}/consensus', { ...ENG, op: 'listConsensus', scope: 'engine:read', summary: 'Consensus labels with confidence' },
    ({ db, ctx, params, query }) => { E.getProject(db, ctx.orgId, params.id);
      return { data: db.all(`SELECT c.task_id, c.label, c.confidence, c.method FROM consensus c JOIN tasks t ON t.id=c.task_id WHERE t.project_id=? AND c.confidence>=? ORDER BY t.created_at LIMIT ?`,
        params.id, Number(query.get('min_confidence') ?? 0), Math.min(1000, Number(query.get('limit') ?? 100))).map((x) => ({ ...x, label: J.parse(x.label) })) }; });
  R('POST', '/v1/engine/projects/{id}/datasets', { ...ENG, op: 'buildDataset', scope: 'engine:write', body: s.dataset, idempotent: true, summary: 'Materialise post-training dataset (SFT / DPO / labels JSONL) with dataset card' },
    ({ db, ctx, params, body }) => E.buildDataset(db, ctx.orgId, params.id, body));
  R('GET', '/v1/engine/datasets/{id}/download', { ...ENG, op: 'downloadDataset', scope: 'engine:read', raw: true, summary: 'Download dataset JSONL (ETag = sha256)' },
    ({ db, ctx, params }) => { const d = db.get('SELECT d.* FROM datasets d JOIN projects p ON p.id=d.project_id WHERE d.id=? AND p.org_id=?', params.id, ctx.orgId);
      if (!d) throw notFound('dataset');
      return { raw: d.body, headers: { 'content-type': 'application/x-ndjson', etag: `"${d.sha256}"`, 'content-disposition': `attachment; filename="${d.id}.jsonl"` } }; });
  R('POST', '/v1/engine/experts', { ...ENG, op: 'createExpert', scope: 'engine:write', body: s.expert, summary: 'Activate an expert directly (normally done by Koni on qualification)' },
    ({ db, ctx, body }) => E.createExpert(db, ctx.orgId, body));
  R('GET', '/v1/engine/experts', { ...ENG, op: 'listExperts', scope: 'engine:read', summary: 'Expert pool with Bayesian trust' },
    ({ db, ctx }) => ({ data: db.all('SELECT * FROM experts WHERE org_id=? ORDER BY created_at DESC LIMIT 500', ctx.orgId).map((e) => ({ ...e, skills: J.parse(e.skills), trust: trustMean(e) })) }));
  R('POST', '/v1/engine/experts/{id}/claim', { ...ENG, op: 'claimTask', scope: 'expert:work', body: s.claim, summary: 'Lease next task (15-min lease; gold injected, indistinguishable)' },
    ({ db, ctx, params, body }) => E.claimNext(db, ctx.orgId, params.id, body) ?? { task: null });
  R('POST', '/v1/engine/experts/{id}/assignments/{aid}', { ...ENG, op: 'submitAssignment', scope: 'expert:work', body: s.submit, summary: 'Submit a leased assignment' },
    ({ db, ctx, params, body }) => E.submit(db, ctx.orgId, params.id, params.aid, body.response));

  // ── Koni ──
  const KONI = { tag: 'Koni' };
  R('POST', '/v1/koni/talent', { ...KONI, op: 'ingestTalent', scope: 'koni:write', body: s.talent, idempotent: true, summary: 'Bulk upsert talent profiles (deduped by hashed email)' },
    ({ db, ctx, body }) => K.ingestTalent(db, ctx.orgId, body.talent));
  R('POST', '/v1/koni/requisitions', { ...KONI, op: 'createRequisition', scope: 'koni:write', body: s.req, idempotent: true, summary: 'Open a requisition (client_hire | data_engine)' },
    ({ db, ctx, body }) => K.createRequisition(db, ctx.orgId, body));
  R('GET', '/v1/koni/requisitions/{id}', { ...KONI, op: 'getRequisition', scope: 'koni:read', summary: 'Requisition + funnel + ranked applications' },
    ({ db, ctx, params }) => ({ requisition: K.getRequisition(db, ctx.orgId, params.id), ...K.pipeline(db, ctx.orgId, params.id) }));
  R('POST', '/v1/koni/requisitions/{id}/source', { ...KONI, op: 'sourceCandidates', scope: 'koni:write', body: s.source, summary: 'Discover & rank talent (must-have coverage + BM25 + nice-to-have), explainable scores' },
    ({ db, ctx, params, body }) => K.source(db, ctx.orgId, params.id, body));
  R('GET', '/v1/koni/requisitions/{id}/fairness', { ...KONI, op: 'fairnessAudit', scope: 'koni:read', summary: 'Adverse-impact audit (four-fifths rule, Wilson CIs)' },
    ({ db, ctx, params, query }) => K.fairness(db, ctx.orgId, params.id, { attribute: query.get('attribute') ?? 'gender', min_n: Number(query.get('min_n') ?? 10) }));
  R('POST', '/v1/koni/applications/{id}/interview', { ...KONI, op: 'startInterview', scope: 'koni:write', summary: 'Generate structured interview (Claude; template fallback)' },
    ({ db, ctx, params }) => K.startInterview(db, ctx.orgId, params.id));
  R('POST', '/v1/koni/interviews/{id}/submit', { ...KONI, op: 'submitInterview', scope: 'koni:write', body: s.answers, summary: 'Submit answers + proctoring telemetry → grade, integrity, route' },
    ({ db, ctx, params, body }) => K.submitInterview(db, ctx.orgId, params.id, body));
  R('POST', '/v1/koni/applications/{id}/decision', { ...KONI, op: 'decide', scope: 'koni:write', body: s.decision, summary: 'Human reviewer decision (required for all rejections)' },
    ({ db, ctx, params, body }) => K.decide(db, ctx.orgId, params.id, body));

  // ── Research Lab ──
  const LAB = { tag: 'Research Lab' };
  R('GET', '/v1/lab/publications', { ...LAB, public: true, op: 'listPublications', summary: 'List studies' },
    ({ db }) => ({ data: db.all('SELECT slug,title,area,abstract,authors,published_at FROM publications ORDER BY published_at DESC').map((p) => ({ ...p, authors: J.parse(p.authors) })) }));
  R('GET', '/v1/lab/publications/{slug}', { ...LAB, public: true, op: 'getPublication', summary: 'Study with full body & results' },
    ({ db, params }) => { const p = db.get('SELECT * FROM publications WHERE slug=?', params.slug); if (!p) throw notFound('publication'); return { ...p, authors: J.parse(p.authors), results: J.parse(p.results) }; });
  R('POST', '/v1/lab/eval/asr', { ...LAB, public: true, op: 'evalAsr', body: s.asr, summary: 'Corpus WER/CER, S/D/I breakdown, bootstrap CI, per-group' }, ({ body }) => asrEval(body.pairs));
  R('POST', '/v1/lab/eval/proctoring', { ...LAB, public: true, op: 'evalProctoring', body: s.proctor, summary: 'AUC, EER, TPR@FPR, ECE + reliability diagram' },
    ({ body }) => { if (body.scores.length !== body.labels.length) throw bad('scores/labels length mismatch'); try { return proctoringEval(body.scores, body.labels); } catch (e) { throw bad(e.message); } });
  R('POST', '/v1/lab/eval/recruiter', { ...LAB, public: true, op: 'evalRecruiter', body: s.recruiter, summary: 'NDCG@k vs expert panel, Cohen κ on advance decisions' }, ({ body }) => recruiterEval(body));

  // ── Platform ──
  const PLAT = { tag: 'Platform' };
  R('GET', '/v1/stats', { ...PLAT, public: true, op: 'publicStats', summary: 'Aggregate platform telemetry (no PII)' }, ({ db }) => ({
    experts: db.get(`SELECT COUNT(*) n, SUM(status='active') active FROM experts`), talent: db.get('SELECT COUNT(*) n FROM talent').n,
    tasks: db.get(`SELECT COUNT(*) n, SUM(status='complete') done FROM tasks WHERE is_gold=0`), submissions: db.get(`SELECT COUNT(*) n FROM assignments WHERE status='submitted'`).n,
    funnel: Object.fromEntries(db.all('SELECT stage, COUNT(*) n FROM applications GROUP BY stage').map((x) => [x.stage, x.n])),
    datasets: db.get('SELECT COUNT(*) n, COALESCE(SUM(row_count),0) rows FROM datasets'), publications: db.get('SELECT COUNT(*) n FROM publications').n }));
  R('POST', '/v1/webhooks', { ...PLAT, op: 'createWebhook', scope: 'webhooks:write', body: s.webhook, summary: 'Register webhook (HMAC-SHA256 signed; supports "prefix.*")' },
    ({ db, ctx, body }) => { const w = { id: id('whk'), secret: `whsec_${randomBytes(24).toString('base64url')}` };
      db.run('INSERT INTO webhooks(id,org_id,url,secret,events,created_at) VALUES (?,?,?,?,?,?)', w.id, ctx.orgId, body.url, w.secret, J.str(body.events), now());
      return { ...w, url: body.url, events: body.events, note: 'secret shown once' }; });
  R('GET', '/v1/events', { ...PLAT, op: 'listEvents', scope: 'engine:read', summary: 'Event log (cursor = last id)' },
    ({ db, ctx, query }) => { const after = query.get('after') ?? ''; const data = db.all('SELECT * FROM events WHERE org_id=? AND id>? ORDER BY id LIMIT 100', ctx.orgId, after).map((e) => ({ ...e, payload: J.parse(e.payload) }));
      return { data, next: data.at(-1)?.id ?? null }; });
  R('POST', '/v1/keys', { ...PLAT, op: 'createKey', scope: 'admin', body: s.key, summary: 'Issue a scoped API key (e.g. expert:work for an annotator client)' },
    ({ db, ctx, body }) => ({ key: issueKey(db, ctx.orgId, body.scopes, body.rate_per_min), scopes: body.scopes }));
  return r;
}

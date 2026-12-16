// Data Engine: projects -> tasks -> leased assignments -> gold-graded submissions -> consensus -> datasets.
import { id, now, sha256 } from '../lib/ids.js';
import { J } from '../db/index.js';
import { bad, notFound, conflict, forbidden } from '../lib/errors.js';
import { emit } from '../lib/events.js';
import { aggregate, gradeGold, trustMean, shouldSuspend } from './quality.js';
import { wilson } from '../lib/stats.js';

const LEASE_MS = 15 * 60_000;

const hydrateProject = (p) => p && { ...p, label_schema: J.parse(p.label_schema, {}), required_skills: J.parse(p.required_skills, []) };
const hydrateExpert = (e) => e && { ...e, skills: J.parse(e.skills, []), trust: trustMean(e) };

export function createProject(db, orgId, b) {
  if (b.task_type === 'classification' && !(b.label_schema?.labels?.length >= 2)) throw bad('classification requires label_schema.labels (>=2)');
  const p = { id: id('prj'), org_id: orgId, name: b.name, task_type: b.task_type, instructions: b.instructions,
    label_schema: J.str(b.label_schema ?? {}), required_skills: J.str(b.required_skills ?? []),
    redundancy: b.redundancy ?? (b.task_type === 'sft' ? 1 : 3), gold_rate: b.gold_rate ?? 0.1, min_trust: b.min_trust ?? 0.6,
    pay_cents_per_task: b.pay_cents_per_task ?? 0, created_at: now() };
  db.run(`INSERT INTO projects(id,org_id,name,task_type,instructions,label_schema,required_skills,redundancy,gold_rate,min_trust,pay_cents_per_task,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, ...Object.values(p));
  emit(db, orgId, 'project.created', { id: p.id, name: p.name });
  return getProject(db, orgId, p.id);
}
export function getProject(db, orgId, pid) {
  const p = hydrateProject(db.get('SELECT * FROM projects WHERE id=? AND org_id=?', pid, orgId));
  if (!p) throw notFound('project');
  return p;
}
export function projectStats(db, orgId, pid) {
  const p = getProject(db, orgId, pid);
  const t = db.get(`SELECT COUNT(*) n, SUM(status='complete') done, SUM(is_gold) gold FROM tasks WHERE project_id=?`, pid);
  const a = db.get(`SELECT COUNT(*) n, AVG(duration_ms) avg_ms, SUM(gold_correct) gc, SUM(gold_correct IS NOT NULL) gn
    FROM assignments a JOIN tasks t ON t.id=a.task_id WHERE t.project_id=? AND a.status='submitted'`, pid);
  const c = db.get(`SELECT AVG(confidence) mean_conf, SUM(confidence>=0.9) hi FROM consensus c JOIN tasks t ON t.id=c.task_id WHERE t.project_id=?`, pid);
  return { project: p, tasks: { total: t.n, complete: t.done ?? 0, gold: t.gold ?? 0 },
    submissions: { total: a.n, mean_duration_ms: Math.round(a.avg_ms ?? 0),
      gold_accuracy: a.gn ? { point: a.gc / a.gn, ci95: wilson(a.gc, a.gn) } : null },
    consensus: { mean_confidence: c.mean_conf, high_confidence: c.hi ?? 0 } };
}

export function addTasks(db, orgId, pid, items) {
  const p = getProject(db, orgId, pid);
  if (!Array.isArray(items) || !items.length || items.length > 5000) throw bad('tasks must be 1..5000 items');
  return db.tx(() => {
    const ids = items.map((it) => {
      if (it.is_gold && !it.gold_answer) throw bad('gold task requires gold_answer');
      const tid = id('tsk');
      db.run('INSERT INTO tasks(id,project_id,payload,is_gold,gold_answer,priority,needed,created_at) VALUES (?,?,?,?,?,?,?,?)',
        tid, pid, J.str(it.payload), it.is_gold ? 1 : 0, it.gold_answer ? J.str(it.gold_answer) : null, it.priority ?? 0,
        it.is_gold ? 1_000_000 : p.redundancy, now());
      return tid;
    });
    emit(db, orgId, 'tasks.created', { project_id: pid, count: ids.length });
    return { created: ids.length, ids };
  });
}

// ── Experts ──
export function createExpert(db, orgId, { talent_id = null, skills = [] }) {
  const eid = id('exp');
  db.run('INSERT INTO experts(id,org_id,talent_id,skills,created_at) VALUES (?,?,?,?,?)', eid, orgId, talent_id, J.str(skills), now());
  emit(db, orgId, 'expert.activated', { id: eid, talent_id });
  return getExpert(db, orgId, eid);
}
export function getExpert(db, orgId, eid) {
  const e = hydrateExpert(db.get('SELECT * FROM experts WHERE id=? AND org_id=?', eid, orgId));
  if (!e) throw notFound('expert');
  return e;
}

/**
 * Lease the next task for an expert. Single SQLite writer + BEGIN IMMEDIATE => claim is atomic.
 * Policy: reclaim expired leases → eligible projects (skills ⊆ expert.skills, trust ≥ min_trust)
 *         → Bernoulli(gold_rate) gold injection on unseen gold → else highest-priority, oldest unfilled task.
 * "Unfilled" counts live leases so k experts never over-subscribe a task with redundancy k.
 */
export function claimNext(db, orgId, eid, { project_id, rand = Math.random } = {}) {
  return db.tx(() => {
    const e = getExpert(db, orgId, eid);
    if (e.status !== 'active') throw forbidden(`expert is ${e.status}`);
    db.run(`UPDATE assignments SET status='expired' WHERE status='leased' AND lease_expires<?`, now());
    const open = db.all(`SELECT a.task_id, a.id, a.lease_expires FROM assignments a JOIN tasks t ON t.id=a.task_id WHERE a.expert_id=? AND a.status='leased'`, eid);
    if (open.length) return { assignment_id: open[0].id, ...taskView(db, open[0].task_id), lease_expires: open[0].lease_expires, resumed: true };
    const skills = new Set(e.skills);
    const projects = db.all(`SELECT * FROM projects WHERE org_id=? AND status='active'` + (project_id ? ' AND id=?' : ''), ...(project_id ? [orgId, project_id] : [orgId]))
      .map(hydrateProject).filter((p) => p.required_skills.every((s) => skills.has(s)) && e.trust >= p.min_trust);
    for (const p of projects) {
      const pickGold = rand() < p.gold_rate;
      const q = (gold) => db.get(`SELECT t.id FROM tasks t WHERE t.project_id=? AND t.status='open' AND t.is_gold=?
          AND NOT EXISTS (SELECT 1 FROM assignments a WHERE a.task_id=t.id AND a.expert_id=?)
          AND t.received + (SELECT COUNT(*) FROM assignments a WHERE a.task_id=t.id AND a.status='leased') < t.needed
        ORDER BY t.priority DESC, t.created_at LIMIT 1`, p.id, gold ? 1 : 0, eid);
      const t = (pickGold && q(true)) || q(false);
      if (!t) continue;
      const aid = id('asg'), exp = now() + LEASE_MS;
      // UNIQUE(task_id, expert_id): an expired lease on the same task is replaced, never double-counted.
      db.run(`DELETE FROM assignments WHERE task_id=? AND expert_id=? AND status='expired'`, t.id, eid);
      db.run(`INSERT INTO assignments(id,task_id,expert_id,status,leased_at,lease_expires) VALUES (?,?,?,'leased',?,?)`, aid, t.id, eid, now(), exp);
      return { assignment_id: aid, ...taskView(db, t.id), lease_expires: exp };
    }
    return null;
  });
}
// Gold flag + answer are never exposed to the expert: gold must be indistinguishable from production work.
function taskView(db, tid) {
  const t = db.get('SELECT t.id, t.payload, p.id pid, p.task_type, p.instructions, p.label_schema FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=?', tid);
  return { task: { id: t.id, project_id: t.pid, task_type: t.task_type, instructions: t.instructions, label_schema: J.parse(t.label_schema), payload: J.parse(t.payload) } };
}

const RESPONSE_SHAPE = {
  classification: (r, s) => s.labels.includes(r.label),
  preference: (r) => r.choice === 0 || r.choice === 1,
  rubric: (r, s) => r.scores && typeof r.scores === 'object' && Object.values(r.scores).every((v) => Number.isFinite(v) && v >= (s.scale?.[0] ?? 1) && v <= (s.scale?.[1] ?? 5)),
  sft: (r) => typeof r.completion === 'string' && r.completion.trim().length > 0,
  transcription: (r) => typeof r.text === 'string',
};

export function submit(db, orgId, eid, aid, response) {
  return db.tx(() => {
    const a = db.get(`SELECT a.*, t.project_id, t.is_gold, t.gold_answer, t.needed, t.received FROM assignments a JOIN tasks t ON t.id=a.task_id WHERE a.id=? AND a.expert_id=?`, aid, eid);
    if (!a) throw notFound('assignment');
    if (a.status === 'submitted') throw conflict('already submitted');
    if (a.status === 'expired' || a.lease_expires < now()) { db.run(`UPDATE assignments SET status='expired' WHERE id=?`, aid); throw conflict('lease expired'); }
    const p = getProject(db, orgId, a.project_id);
    if (!RESPONSE_SHAPE[p.task_type](response ?? {}, p.label_schema)) throw bad(`response does not match ${p.task_type} schema`);
    const dur = now() - a.leased_at;
    let goldCorrect = null;
    if (a.is_gold) {
      goldCorrect = gradeGold(p.task_type, J.parse(a.gold_answer), response, p.label_schema) ? 1 : 0;
      db.run(`UPDATE experts SET alpha=alpha+?, beta=beta+? WHERE id=?`, goldCorrect, 1 - goldCorrect, eid);
    }
    db.run(`UPDATE assignments SET status='submitted', submitted_at=?, response=?, duration_ms=?, gold_correct=? WHERE id=?`, now(), J.str(response), dur, goldCorrect, aid);
    db.run(`UPDATE experts SET tasks_done=tasks_done+1, earned_cents=earned_cents+? WHERE id=?`, p.pay_cents_per_task, eid);
    db.run(`UPDATE tasks SET received=received+1, status=CASE WHEN received+1>=needed THEN 'complete' ELSE status END WHERE id=?`, a.task_id);
    const e = getExpert(db, orgId, eid);
    if (shouldSuspend(e, p.min_trust)) {
      db.run(`UPDATE experts SET status='suspended' WHERE id=?`, eid);
      emit(db, orgId, 'expert.suspended', { id: eid, trust: e.trust, reason: 'P(gold_acc < min_trust) > 0.95' });
    }
    if (a.received + 1 >= a.needed && !a.is_gold) emit(db, orgId, 'task.completed', { task_id: a.task_id, project_id: p.id });
    // Gold feedback is intentionally withheld from the response (prevents gold fingerprinting).
    return { ok: true, assignment_id: aid, duration_ms: dur };
  });
}

/** Re-run aggregation over all submissions of a project; upsert consensus. Dawid–Skene is global, so recompute is project-wide. */
export function computeConsensus(db, orgId, pid) {
  const p = getProject(db, orgId, pid);
  const subs = db.all(`SELECT a.task_id, a.expert_id, a.response, e.alpha, e.beta FROM assignments a
    JOIN tasks t ON t.id=a.task_id JOIN experts e ON e.id=a.expert_id
    WHERE t.project_id=? AND t.is_gold=0 AND a.status='submitted'`, pid)
    .map((s) => ({ task_id: s.task_id, expert_id: s.expert_id, response: J.parse(s.response), trust: s.alpha / (s.alpha + s.beta) }));
  const res = aggregate(p.task_type, p.label_schema, subs);
  db.tx(() => {
    for (const [tid, r] of res) db.run(`INSERT INTO consensus(task_id,label,confidence,method,computed_at) VALUES (?,?,?,?,?)
      ON CONFLICT(task_id) DO UPDATE SET label=excluded.label, confidence=excluded.confidence, method=excluded.method, computed_at=excluded.computed_at`,
      tid, J.str(r.label), r.confidence, r.method, now());
  });
  return { project_id: pid, tasks_aggregated: res.size, method: res.values().next().value?.method ?? null };
}

/**
 * Materialise a post-training dataset. Formats:
 *  sft  -> {"messages":[{"role":"user",...},{"role":"assistant",...}]}
 *  dpo  -> {"prompt","chosen","rejected"}  (preference projects)
 *  labels -> {"input","label","confidence"}
 * Only tasks with status=complete and confidence ≥ min_confidence. sha256 over canonical body = content address.
 */
export function buildDataset(db, orgId, pid, { format, min_confidence = 0.8 }) {
  const p = getProject(db, orgId, pid);
  const rows = db.all(`SELECT t.id, t.payload, c.label, c.confidence, c.method FROM tasks t JOIN consensus c ON c.task_id=t.id
    WHERE t.project_id=? AND t.status='complete' AND c.confidence>=? ORDER BY t.created_at`, pid, min_confidence);
  const fmt = format ?? ({ preference: 'dpo', sft: 'sft' }[p.task_type] ?? 'labels');
  const lines = rows.map((r) => {
    const x = J.parse(r.payload), y = J.parse(r.label);
    if (fmt === 'dpo') { if (p.task_type !== 'preference') throw bad('dpo requires preference project'); return { prompt: x.prompt, chosen: x.responses[y.choice], rejected: x.responses[1 - y.choice], meta: { task_id: r.id, confidence: r.confidence } }; }
    if (fmt === 'sft') { if (p.task_type !== 'sft') throw bad('sft requires sft project'); return { messages: [{ role: 'user', content: x.prompt }, { role: 'assistant', content: y.completion }], meta: { task_id: r.id } }; }
    return { input: x, label: y, confidence: r.confidence, meta: { task_id: r.id, method: r.method } };
  });
  const body = lines.map((l) => JSON.stringify(l)).join('\n');
  const experts = db.get(`SELECT COUNT(DISTINCT a.expert_id) n FROM assignments a JOIN tasks t ON t.id=a.task_id WHERE t.project_id=? AND a.status='submitted'`, pid).n;
  const card = { project: p.name, task_type: p.task_type, format: fmt, rows: lines.length, min_confidence,
    redundancy: p.redundancy, unique_contributors: experts, aggregation: rows[0]?.method ?? null,
    gold_rate: p.gold_rate, generated_at: new Date().toISOString(),
    caveats: ['Consensus confidence is model-based (Dawid–Skene / trust-weighted) and assumes conditionally independent annotators.',
      'Rows below min_confidence are excluded, which can bias the label distribution toward easy items.'] };
  const ds = { id: id('dst'), project_id: pid, format: fmt, row_count: lines.length, sha256: sha256(body), min_confidence, card: J.str(card), body, created_at: now() };
  db.run('INSERT INTO datasets(id,project_id,format,row_count,sha256,min_confidence,card,body,created_at) VALUES (?,?,?,?,?,?,?,?,?)', ...Object.values(ds));
  emit(db, orgId, 'dataset.ready', { id: ds.id, project_id: pid, rows: lines.length, sha256: ds.sha256 });
  return { id: ds.id, format: fmt, row_count: lines.length, sha256: ds.sha256, card };
}

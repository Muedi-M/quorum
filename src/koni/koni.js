// Koni: discover → vet → qualify. Human-in-the-loop on every negative or uncertain outcome.
import { id, now, sha256 } from '../lib/ids.js';
import { J } from '../db/index.js';
import { BM25, tokenize } from '../lib/text.js';
import { bad, notFound, conflict } from '../lib/errors.js';
import { emit } from '../lib/events.js';
import { generateQuestions, gradeAnswers } from './llm.js';
import { integrityScore } from './proctoring.js';
import { createExpert } from '../engine/engine.js';
import { wilson } from '../lib/stats.js';

/** LLM failure policy: KONI_STRICT=1 → surface the error; otherwise log + fall back, and record why on the candidate. */
function llmFallback(stage, e) {
  if (process.env.KONI_STRICT === '1') throw e;
  const reason = `${e?.constructor?.name ?? 'Error'}${e?.status ? ` ${e.status}` : ''}: ${String(e?.message ?? e).slice(0, 200)}`;
  console.warn(`[koni] ${stage} LLM call failed, using fallback — ${reason}`);
  return reason;
}

const hydT = (t) => t && { ...t, languages: J.parse(t.languages, []), skills: J.parse(t.skills, {}), demographics: undefined };
const hydR = (r) => r && { ...r, must_have: J.parse(r.must_have, []), nice_to_have: J.parse(r.nice_to_have, []), countries: J.parse(r.countries, []), languages: J.parse(r.languages, []) };
const normEmail = (e) => e?.trim().toLowerCase().replace(/\+[^@]*@/, '@');

/** Bulk upsert. Dedupe key = sha256(normalised email) per org — raw email never stored. */
export function ingestTalent(db, orgId, people) {
  if (!Array.isArray(people) || !people.length || people.length > 10_000) throw bad('talent must be 1..10000 items');
  return db.tx(() => {
    let created = 0, updated = 0; const ids = [];
    for (const p of people) {
      if (!p.name) throw bad('talent.name required');
      const eh = p.email ? sha256(normEmail(p.email)) : null;
      const existing = eh && db.get('SELECT id FROM talent WHERE org_id=? AND email_hash=?', orgId, eh);
      const skills = Object.fromEntries(Object.entries(p.skills ?? {}).map(([k, v]) => [k.toLowerCase(), Math.max(0, Math.min(5, +v || 0))]));
      const text = [p.headline, p.profile_text, Object.keys(skills).join(' ')].filter(Boolean).join('\n');
      const vals = [p.name, p.country ?? null, p.timezone ?? null, J.str(p.languages ?? []), J.str(skills), p.years_exp ?? null, p.headline ?? null, text, p.source ?? 'import', p.demographics ? J.str(p.demographics) : null];
      if (existing) {
        db.run(`UPDATE talent SET name=?,country=?,timezone=?,languages=?,skills=?,years_exp=?,headline=?,profile_text=?,source=?,demographics=COALESCE(?,demographics) WHERE id=?`, ...vals, existing.id);
        updated++; ids.push(existing.id);
      } else {
        const tid = id('tal');
        db.run(`INSERT INTO talent(id,org_id,email_hash,name,country,timezone,languages,skills,years_exp,headline,profile_text,source,demographics,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, tid, orgId, eh, ...vals, now());
        created++; ids.push(tid);
      }
    }
    return { created, updated, ids };
  });
}

export function createRequisition(db, orgId, b) {
  if (b.purpose === 'data_engine' && b.project_id && !db.get('SELECT 1 FROM projects WHERE id=? AND org_id=?', b.project_id, orgId)) throw notFound('project');
  const rid = id('req');
  db.run(`INSERT INTO requisitions(id,org_id,title,description,must_have,nice_to_have,countries,languages,volume,purpose,project_id,qualify_threshold,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, rid, orgId, b.title, b.description, J.str((b.must_have ?? []).map((s) => s.toLowerCase())),
    J.str((b.nice_to_have ?? []).map((s) => s.toLowerCase())), J.str(b.countries ?? []), J.str(b.languages ?? []),
    b.volume ?? 1, b.purpose ?? 'client_hire', b.project_id ?? null, b.qualify_threshold ?? 0.7, now());
  emit(db, orgId, 'requisition.created', { id: rid });
  return getRequisition(db, orgId, rid);
}
export function getRequisition(db, orgId, rid) {
  const r = hydR(db.get('SELECT * FROM requisitions WHERE id=? AND org_id=?', rid, orgId));
  if (!r) throw notFound('requisition'); return r;
}

/**
 * Discovery. Score = 0.45·coverage(must-have, level-weighted) + 0.35·BM25(normalised) + 0.20·nice-to-have.
 * Hard filters: country / language constraints. Coverage < 0.5 → not sourced (explicit, explainable cut).
 * BM25 index built per call: O(Σ profile tokens). Fine to ~10⁵ profiles; beyond that, persist an inverted index / ANN.
 */
export function source(db, orgId, rid, { limit = 50 } = {}) {
  const r = getRequisition(db, orgId, rid);
  const pool = db.all('SELECT * FROM talent WHERE org_id=?', orgId).map(hydT)
    .filter((t) => (!r.countries.length || r.countries.includes(t.country)) && (!r.languages.length || r.languages.some((l) => t.languages.includes(l))));
  const idx = new BM25(); for (const t of pool) idx.add(t.id, t.profile_text);
  const bm = new Map(idx.search(`${r.title} ${r.description} ${r.must_have.join(' ')}`, pool.length).map((x) => [x.id, x.score]));
  const maxBm = Math.max(1e-9, ...bm.values());
  const cov = (t, list) => (list.length ? list.reduce((s, sk) => s + Math.min(1, (t.skills[sk] ?? 0) / 3), 0) / list.length : 1);
  const scored = pool.map((t) => {
    const must = cov(t, r.must_have), nice = r.nice_to_have.length ? cov(t, r.nice_to_have) : 0, rel = (bm.get(t.id) ?? 0) / maxBm;
    const missing = r.must_have.filter((s) => !(t.skills[s] >= 1));
    return { t, must, score: 0.45 * must + 0.35 * rel + 0.2 * nice,
      explanation: { must_have_coverage: +must.toFixed(3), relevance: +rel.toFixed(3), nice_to_have: +nice.toFixed(3), missing } };
  }).filter((x) => x.must >= 0.5).sort((a, b) => b.score - a.score).slice(0, limit);
  return db.tx(() => {
    let added = 0;
    for (const s of scored) {
      const res = db.run(`INSERT OR IGNORE INTO applications(id,req_id,talent_id,stage,match_score,explanation,created_at,updated_at) VALUES (?,?,?,'sourced',?,?,?,?)`,
        id('app'), rid, s.t.id, s.score, J.str({ sourcing: s.explanation }), now(), now());
      added += Number(res.changes);
    }
    emit(db, orgId, 'koni.sourced', { requisition_id: rid, added });
    return { requisition_id: rid, considered: pool.length, added, top: scored.slice(0, 10).map((s) => ({ talent_id: s.t.id, name: s.t.name, score: +s.score.toFixed(4), ...s.explanation })) };
  });
}

function getApp(db, orgId, aid) {
  const a = db.get(`SELECT a.*, r.org_id FROM applications a JOIN requisitions r ON r.id=a.req_id WHERE a.id=? AND r.org_id=?`, aid, orgId);
  if (!a) throw notFound('application'); return { ...a, explanation: J.parse(a.explanation, {}) };
}

/** Deterministic fallback question bank (used when LLM disabled/unavailable) — keeps the pipeline testable offline. */
function templateQuestions(req) {
  const skills = (req.must_have.length ? req.must_have : ['domain expertise']).slice(0, 4);
  return skills.map((s, i) => ({ id: `q${i + 1}`, skill: s,
    prompt: `Describe a specific, non-trivial problem you solved using ${s}. State the constraints, the approach you rejected and why, and how you verified the result.`,
    rubric: [{ level: 0, descriptor: 'No relevant answer' }, { level: 1, descriptor: 'Generic, no concrete example' },
      { level: 2, descriptor: 'Concrete example, shallow reasoning' }, { level: 3, descriptor: 'Concrete example with trade-offs' },
      { level: 4, descriptor: 'Trade-offs, alternatives, and verification with evidence' }] }));
}
/** Offline heuristic grader: lexical coverage of skill + structure markers, saturating. Explicitly labelled as heuristic. */
function heuristicGrade(questions, answers) {
  const MARK = ['because', 'trade', 'instead', 'measured', 'benchmark', 'tested', 'verified', 'constraint', 'latency', 'accuracy', 'p95', 'rollback', 'baseline', 'error'];
  const grades = questions.map((q) => {
    const a = answers.find((x) => x.question_id === q.id)?.text ?? '', toks = tokenize(a), set = new Set(toks);
    const skillHit = tokenize(q.skill).some((t) => set.has(t)) ? 1 : 0, markers = MARK.filter((m) => a.toLowerCase().includes(m)).length;
    const len = Math.min(1, toks.length / 80), digits = /\d/.test(a) ? 1 : 0;
    const score = Math.min(4, Math.round((skillHit * 1 + Math.min(markers, 4) * 0.5 + len * 0.6 + digits * 0.4) * 10) / 10);
    return { question_id: q.id, score, evidence: a.slice(0, 160), concerns: toks.length < 20 ? ['answer too short'] : [] };
  });
  return { grades, summary: 'heuristic grader (LLM disabled)', grader: 'heuristic-v1' };
}

export async function startInterview(db, orgId, aid) {
  const a = getApp(db, orgId, aid);
  if (a.stage !== 'sourced') throw conflict(`application in stage ${a.stage}`);
  const existing = db.get('SELECT * FROM interviews WHERE application_id=?', aid);
  if (existing) return { interview_id: existing.id, questions: J.parse(existing.questions).map(({ rubric, ...q }) => q) };
  const req = getRequisition(db, orgId, a.req_id), t = hydT(db.get('SELECT * FROM talent WHERE id=?', a.talent_id));
  let gen = null, fallback = null;
  try { gen = await generateQuestions(req, t); } catch (e) { fallback = llmFallback('question generation', e); }
  const questions = gen?.questions ?? templateQuestions(req);
  const iid = id('int');
  db.tx(() => {
    db.run(`INSERT INTO interviews(id,application_id,questions,grader,created_at) VALUES (?,?,?,?,?)`, iid, aid, J.str(questions), gen?.grader ?? 'template-v1', now());
    db.run(`UPDATE applications SET stage='interviewing', updated_at=? WHERE id=?`, now(), aid);
  });
  emit(db, orgId, 'koni.interview_started', { application_id: aid, interview_id: iid, question_source: gen ? 'llm' : 'template', fallback_reason: fallback });
  // Rubrics are withheld from candidates.
  return { interview_id: iid, questions: questions.map(({ rubric, ...q }) => q) };
}

/**
 * Score + route. composite = 0.25·match + 0.60·interview + 0.15·integrity.
 * Routing: composite ≥ threshold AND integrity ≥ 0.6 → qualified (auto-advance is the only automated decision).
 *          everything else → 'review' (human decides). Koni never auto-rejects.
 */
export async function submitInterview(db, orgId, iid, { answers, proctor_events = [] }) {
  const iv = db.get('SELECT i.* FROM interviews i WHERE i.id=?', iid);
  if (!iv) throw notFound('interview');
  const a = getApp(db, orgId, iv.application_id);
  if (iv.status === 'complete') throw conflict('interview already submitted');
  if (!Array.isArray(answers) || !answers.length) throw bad('answers required');
  const questions = J.parse(iv.questions);
  let graded = null, fallback = null;
  try { graded = await gradeAnswers(questions, answers.map(({ question_id, text }) => ({ question_id, text }))); } catch (e) { fallback = llmFallback('grading', e); }
  graded ??= { ...heuristicGrade(questions, answers), fallback_reason: fallback };
  const qIds = new Set(questions.map((q) => q.id));
  const valid = graded.grades.filter((g) => qIds.has(g.question_id)).map((g) => ({ ...g, score: Math.max(0, Math.min(4, g.score)) }));
  const interview = valid.length ? valid.reduce((s, g) => s + g.score, 0) / (4 * questions.length) : 0;
  const integ = integrityScore(proctor_events, answers);
  const req = getRequisition(db, orgId, a.req_id);
  const composite = 0.25 * (a.match_score ?? 0) + 0.6 * interview + 0.15 * integ.score;
  const stage = composite >= req.qualify_threshold && integ.score >= 0.6 ? 'qualified' : 'review';
  const why = { ...a.explanation, interview: { score: +interview.toFixed(4), grader: graded.grader, summary: graded.summary, ...(graded.fallback_reason && { fallback_reason: graded.fallback_reason }) },
    integrity: { score: +integ.score.toFixed(4), flags: integ.flags }, composite: +composite.toFixed(4), threshold: req.qualify_threshold,
    routed: stage === 'qualified' ? 'auto-advance: composite ≥ threshold and integrity ≥ 0.6' : 'human review required' };
  db.tx(() => {
    db.run(`UPDATE interviews SET answers=?, proctor_events=?, scores=?, grader=?, status='complete', completed_at=? WHERE id=?`,
      J.str(answers), J.str(proctor_events), J.str(valid), graded.grader, now(), iid);
    db.run(`UPDATE applications SET stage=?, interview_score=?, integrity_score=?, composite=?, explanation=?, decided_by=?, updated_at=? WHERE id=?`,
      stage, interview, integ.score, composite, J.str(why), stage === 'qualified' ? 'koni' : null, now(), a.id);
    if (stage === 'qualified') onQualified(db, orgId, a, req);
  });
  emit(db, orgId, `koni.${stage}`, { application_id: a.id, composite });
  return { application_id: a.id, stage, composite: +composite.toFixed(4), interview: why.interview, integrity: why.integrity, grades: valid };
}

function onQualified(db, orgId, app, req) {
  if (req.purpose !== 'data_engine') return;
  if (db.get('SELECT 1 FROM experts WHERE talent_id=?', app.talent_id)) return;
  const t = hydT(db.get('SELECT * FROM talent WHERE id=?', app.talent_id));
  createExpert(db, orgId, { talent_id: t.id, skills: Object.entries(t.skills).filter(([, v]) => v >= 2).map(([k]) => k) });
}

const TRANSITIONS = { review: ['qualified', 'rejected'], qualified: ['hired', 'rejected', 'withdrawn'], sourced: ['withdrawn', 'rejected'], interviewing: ['withdrawn'] };
export function decide(db, orgId, aid, { stage, reviewer, note }) {
  const a = getApp(db, orgId, aid);
  if (!reviewer) throw bad('reviewer required: human decisions must be attributable');
  if (!(TRANSITIONS[a.stage] ?? []).includes(stage)) throw conflict(`illegal transition ${a.stage} → ${stage}`);
  return db.tx(() => {
    const why = { ...a.explanation, human_decision: { stage, reviewer, note: note ?? null, at: new Date().toISOString() } };
    db.run(`UPDATE applications SET stage=?, decided_by=?, explanation=?, updated_at=? WHERE id=?`, stage, `human:${reviewer}`, J.str(why), now(), aid);
    if (stage === 'qualified') onQualified(db, orgId, a, getRequisition(db, orgId, a.req_id));
    emit(db, orgId, `koni.${stage}`, { application_id: aid, by: reviewer });
    return { application_id: aid, stage };
  });
}

export function pipeline(db, orgId, rid) {
  getRequisition(db, orgId, rid);
  const funnel = Object.fromEntries(db.all('SELECT stage, COUNT(*) n FROM applications WHERE req_id=? GROUP BY stage', rid).map((r) => [r.stage, r.n]));
  const apps = db.all(`SELECT a.id, a.stage, a.match_score, a.interview_score, a.integrity_score, a.composite, a.decided_by, t.name, t.country
    FROM applications a JOIN talent t ON t.id=a.talent_id WHERE a.req_id=? ORDER BY COALESCE(a.composite, a.match_score) DESC LIMIT 200`, rid);
  return { requisition_id: rid, funnel, applications: apps };
}

/**
 * Adverse-impact audit (EEOC Uniform Guidelines four-fifths rule + Fisher-free Wilson CIs).
 * selection = reached {qualified, hired}. Only candidates with self-reported attribute are counted.
 * Impact ratio = rate_g / max_g rate. Flag if < 0.8 AND group n ≥ min_n (small-n ratios are noise).
 */
export function fairness(db, orgId, rid, { attribute = 'gender', min_n = 10 } = {}) {
  getRequisition(db, orgId, rid);
  const rows = db.all(`SELECT a.stage, t.demographics FROM applications a JOIN talent t ON t.id=a.talent_id
    WHERE a.req_id=? AND a.stage IN ('qualified','hired','rejected','review')`, rid);
  const g = new Map();
  for (const r of rows) {
    const v = J.parse(r.demographics, {})?.[attribute]; if (v == null) continue;
    const s = g.get(v) ?? { n: 0, k: 0 }; s.n++; if (r.stage === 'qualified' || r.stage === 'hired') s.k++; g.set(v, s);
  }
  const rates = [...g].map(([group, s]) => ({ group, n: s.n, selected: s.k, rate: s.n ? s.k / s.n : 0, ci95: wilson(s.k, s.n) }));
  const ref = Math.max(0, ...rates.filter((r) => r.n >= min_n).map((r) => r.rate));
  const out = rates.map((r) => ({ ...r, impact_ratio: ref ? r.rate / ref : null, flagged: r.n >= min_n && ref > 0 && r.rate / ref < 0.8, sufficient_n: r.n >= min_n }));
  return { requisition_id: rid, attribute, reference_rate: ref, groups: out, coverage: rows.length ? out.reduce((s, r) => s + r.n, 0) / rows.length : 0,
    note: 'Four-fifths rule is a screening heuristic, not a legal determination. Low coverage of self-reported data limits validity.' };
}

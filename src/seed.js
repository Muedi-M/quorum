// End-to-end synthetic run. Everything is generated from a seeded PRNG and is clearly synthetic.
import { openDb, J } from './db/index.js';
import { id, now } from './lib/ids.js';
import { rng } from './lib/rng.js';
import { issueKey } from './http/auth.js';
import { studies } from './lab/publications.js';
import * as K from './koni/koni.js';
import * as E from './engine/engine.js';
import { fileURLToPath } from 'node:url';

const FIRST = ['Ada', 'Kofi', 'Mei', 'Ravi', 'Lena', 'Tomás', 'Amara', 'Yuki', 'Omar', 'Ines', 'Chidi', 'Sofia', 'Arjun', 'Noa', 'Pavel', 'Zainab'];
const LAST = ['Okafor', 'Lindqvist', 'Tanaka', 'Haddad', 'Moreau', 'Singh', 'Mensah', 'Kowalski', 'Reyes', 'Park', 'Adeyemi', 'Rossi'];
const COUNTRIES = ['NG', 'KE', 'IN', 'BR', 'PL', 'US', 'PH', 'EG', 'VN', 'MX', 'GB', 'DE'];
const SKILLS = ['python', 'rust', 'mathematics', 'physics', 'medicine', 'law', 'finance', 'typescript', 'sql', 'linguistics', 'reasoning', 'code review'];

export async function seedDemo(db, { people = 240, seed = 42, quiet = false } = {}) {
  process.env.KONI_LLM ??= 'off'; // demo is offline & deterministic
  const R = rng(seed), say = (...a) => !quiet && console.log(...a);
  const orgId = id('org');
  db.run('INSERT INTO orgs(id,name,created_at) VALUES (?,?,?)', orgId, 'Demo Org', now());
  const adminKey = issueKey(db, orgId, ['admin'], 6000);

  for (const p of studies()) db.run(`INSERT OR REPLACE INTO publications(id,slug,title,area,abstract,body,authors,results,published_at) VALUES (?,?,?,?,?,?,?,?,?)`,
    id('pub'), p.slug, p.title, p.area, p.abstract, p.body, J.str(p.authors), J.str(p.results), now() - R.int(90) * 86400_000);

  // Talent pool
  const talent = Array.from({ length: people }, (_, i) => {
    const sk = {}; for (let k = 0; k < 2 + R.int(4); k++) sk[R.pick(SKILLS)] = 1 + R.int(5);
    if (R.next() < 0.45) { sk.reasoning = Math.max(sk.reasoning ?? 0, 2 + R.int(4)); sk['code review'] = 1 + R.int(5); sk.python = Math.max(sk.python ?? 0, 1 + R.int(5)); }
    return { name: `${R.pick(FIRST)} ${R.pick(LAST)}`, email: `talent${i}@example.org`, country: R.pick(COUNTRIES), languages: ['en'],
      skills: sk, years_exp: 1 + R.int(15), headline: `${Object.keys(sk).slice(0, 2).join(' & ')} specialist`,
      profile_text: `Worked on ${Object.keys(sk).join(', ')}. ${R.next() < 0.5 ? 'Built evaluation pipelines and reviewed model outputs for correctness.' : 'Shipped production systems and mentored engineers.'}`,
      demographics: R.next() < 0.7 ? { gender: R.pick(['woman', 'man', 'nonbinary']) } : undefined };
  });
  K.ingestTalent(db, orgId, talent);
  say(`talent: ${people}`);

  // Data Engine project + Koni requisition feeding it
  const proj = E.createProject(db, orgId, { name: 'Code-reasoning preference pairs', task_type: 'preference', required_skills: ['reasoning'],
    instructions: 'Pick the response that is more correct; break ties on clarity. Give a one-line rationale.', redundancy: 3, gold_rate: 0.15, min_trust: 0.6, pay_cents_per_task: 120 });
  const req = K.createRequisition(db, orgId, { title: 'Code reasoning expert (RLHF)', description: 'Evaluate model-written Python for correctness, edge cases and complexity.',
    must_have: ['python', 'reasoning'], nice_to_have: ['code review'], purpose: 'data_engine', project_id: proj.id, volume: 25, qualify_threshold: 0.55 });
  const src = K.source(db, orgId, req.id, { limit: 60 });
  say(`koni sourced: ${src.added}/${src.considered}`);

  const ANS = ['Because the constraint was p95 latency under 50ms, I rejected the naive O(n^2) join and used a hash index; verified with a benchmark against baseline and a rollback plan.',
    'I wrote some code with python and it worked.', 'We traded accuracy for latency: measured error rate on a held-out set, tested 3 variants, verified 12% gain, kept rollback.'];
  const apps = db.all(`SELECT id FROM applications WHERE req_id=? AND stage='sourced'`, req.id);
  for (const a of apps) {
    const iv = await K.startInterview(db, orgId, a.id);
    const good = R.next();
    await K.submitInterview(db, orgId, iv.interview_id, {
      answers: iv.questions.map((q) => ({ question_id: q.id, text: `${q.skill}: ${ANS[good < 0.55 ? 0 : good < 0.8 ? 2 : 1]}`, elapsed_ms: 60_000 + R.int(240_000) })),
      proctor_events: R.next() < 0.1 ? [{ type: 'paste', chars: 900 }, { type: 'tab_blur' }, { type: 'tab_blur' }] : [] });
  }
  // A human reviewer clears part of the review queue
  for (const a of db.all(`SELECT id, composite FROM applications WHERE req_id=? AND stage='review' ORDER BY composite DESC`, req.id).slice(0, 6))
    K.decide(db, orgId, a.id, { stage: a.composite > 0.45 ? 'qualified' : 'rejected', reviewer: 'reviewer@demo', note: 'seeded review' });
  const experts = db.all('SELECT id FROM experts WHERE org_id=?', orgId);
  say(`experts activated: ${experts.length}`, K.pipeline(db, orgId, req.id).funnel);

  // Tasks: 200 preference pairs with latent truth + 30 gold
  const truth = new Map(), mk = (i) => ({ prompt: `Is function f_${i} correct for empty input?`, responses: [`Answer A for f_${i}`, `Answer B for f_${i}`] });
  const items = Array.from({ length: 200 }, (_, i) => ({ payload: mk(i) }));
  const golds = Array.from({ length: 30 }, (_, i) => { const c = R.int(2); return { payload: mk(1000 + i), is_gold: true, gold_answer: { choice: c } }; });
  const { ids } = E.addTasks(db, orgId, proj.id, [...items, ...golds]);
  ids.forEach((tid, i) => truth.set(tid, i < 200 ? R.int(2) : golds[i - 200].gold_answer.choice));

  // Simulated annotators: accuracy ~ Beta-ish spread, 1 in 6 is adversarial-ish (biased to choice 0)
  const skill = new Map(experts.map((e, i) => [e.id, i % 6 === 5 ? 'biased' : 0.65 + R.next() * 0.33]));
  let rounds = 0, submitted = 0;
  while (rounds++ < 5000) {
    let progress = false;
    for (const e of experts) {
      const ex = E.getExpert(db, orgId, e.id); if (ex.status !== 'active') continue;
      const c = E.claimNext(db, orgId, e.id, { rand: R.next }); if (!c) continue;
      const t = truth.get(c.task.id), s = skill.get(e.id);
      const choice = s === 'biased' ? (R.next() < 0.8 ? 0 : t) : (R.next() < s ? t : 1 - t);
      E.submit(db, orgId, e.id, c.assignment_id, { choice, rationale: 'seeded' }); submitted++; progress = true;
    }
    if (!progress) break;
  }
  const cons = E.computeConsensus(db, orgId, proj.id);
  const labeled = db.all(`SELECT c.task_id, c.label FROM consensus c JOIN tasks t ON t.id=c.task_id WHERE t.project_id=?`, proj.id);
  const acc = labeled.filter((r) => J.parse(r.label).choice === truth.get(r.task_id)).length / (labeled.length || 1);
  const ds = E.buildDataset(db, orgId, proj.id, { min_confidence: 0.8 });
  const susp = db.get(`SELECT COUNT(*) n FROM experts WHERE org_id=? AND status='suspended'`, orgId).n;
  say(`submissions: ${submitted}  consensus: ${cons.tasks_aggregated} (${cons.method})  accuracy vs latent truth: ${(acc * 100).toFixed(1)}%  suspended: ${susp}`);
  say(`dataset ${ds.id}: ${ds.row_count} rows (${ds.format}) sha256=${ds.sha256.slice(0, 16)}…`);
  return { orgId, adminKey, projectId: proj.id, reqId: req.id, consensusAccuracy: acc, dataset: ds };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const db = openDb();
  const r = await seedDemo(db);
  console.log(`\nADMIN API KEY (shown once): ${r.adminKey}\nexport QUORUM_KEY=${r.adminKey}`);
  db.close();
}

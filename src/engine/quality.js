// Label aggregation & annotator reliability.
import { alignCounts, asrNormalize } from '../lib/text.js';
import { betaCdf } from '../lib/stats.js';

/**
 * Dawid–Skene EM (1979) for K-class categorical labels.
 * obs: [{item, worker, label:int}] ; returns { posteriors: Map<item, Float64Array(K)>, confusion: Map<worker, K×K>, prior }
 * Per-iteration cost O(|obs|·K); memory O(W·K² + I·K). Init = majority vote soft labels (avoids label-switching).
 * Laplace smoothing (β=0.01) keeps confusion rows away from 0 -> log-safe on sparse workers.
 */
export function dawidSkene(obs, K, { iters = 50, tol = 1e-6, smooth = 0.01 } = {}) {
  const items = [...new Set(obs.map((o) => o.item))], workers = [...new Set(obs.map((o) => o.worker))];
  const ii = new Map(items.map((x, i) => [x, i])), wi = new Map(workers.map((x, i) => [x, i]));
  const I = items.length, Wn = workers.length;
  let T = Array.from({ length: I }, () => new Float64Array(K));
  for (const o of obs) T[ii.get(o.item)][o.label] += 1;
  for (const t of T) { const s = t.reduce((a, b) => a + b, 0); for (let k = 0; k < K; k++) t[k] /= s; }
  let pi = new Float64Array(K), conf = Array.from({ length: Wn }, () => Array.from({ length: K }, () => new Float64Array(K)));
  let prevLL = -Infinity;
  for (let it = 0; it < iters; it++) {
    // M-step
    pi.fill(0); for (const t of T) for (let k = 0; k < K; k++) pi[k] += t[k];
    for (let k = 0; k < K; k++) pi[k] = (pi[k] + smooth) / (I + K * smooth);
    for (const c of conf) for (const row of c) row.fill(smooth);
    for (const o of obs) { const t = T[ii.get(o.item)], c = conf[wi.get(o.worker)]; for (let k = 0; k < K; k++) c[k][o.label] += t[k]; }
    for (const c of conf) for (const row of c) { const s = row.reduce((a, b) => a + b, 0); for (let l = 0; l < K; l++) row[l] /= s; }
    // E-step (log-space)
    const L = Array.from({ length: I }, () => Float64Array.from(pi, Math.log));
    for (const o of obs) { const l = L[ii.get(o.item)], c = conf[wi.get(o.worker)]; for (let k = 0; k < K; k++) l[k] += Math.log(c[k][o.label]); }
    let ll = 0;
    T = L.map((l) => { const mx = Math.max(...l); let s = 0; const p = l.map((v) => { const e = Math.exp(v - mx); s += e; return e; }); ll += mx + Math.log(s); return p.map((v) => v / s); });
    if (Math.abs(ll - prevLL) < tol * Math.abs(ll)) break; prevLL = ll;
  }
  return {
    posteriors: new Map(items.map((x, i) => [x, T[i]])),
    confusion: new Map(workers.map((w, i) => [w, conf[i].map((r) => [...r])])),
    prior: [...pi],
  };
}

/** Annotator trust = posterior mean of Beta(α,β) on gold accuracy. */
export const trustMean = (e) => e.alpha / (e.alpha + e.beta);
/** Suspend when P(acc < floor | data) > conf. Bayesian, so a new worker with 1 miss is not nuked. */
export const shouldSuspend = (e, floor, conf = 0.95) => betaCdf(floor, e.alpha, e.beta) > conf;

/** Gold grading per task type -> boolean. */
export function gradeGold(taskType, gold, resp, schema) {
  switch (taskType) {
    case 'classification': return resp.label === gold.label;
    case 'preference': return Number(resp.choice) === Number(gold.choice);
    case 'rubric': return Object.entries(gold.scores).every(([k, v]) => Math.abs((resp.scores?.[k] ?? -99) - v) <= (schema.tolerance ?? 1));
    case 'transcription': { const r = asrNormalize(gold.text).split(' '), c = alignCounts(r, asrNormalize(resp.text).split(' ')); return (c.S + c.D + c.I) / Math.max(1, c.N) <= (schema.max_wer ?? 0.1); }
    case 'sft': return true; // free-form: graded by downstream rubric projects, not gold
    default: return false;
  }
}

/**
 * Aggregate submissions for a project. subs: [{task_id, expert_id, response, trust}]
 * Returns Map<task_id, {label, confidence, method}>.
 */
export function aggregate(taskType, schema, subs) {
  const byTask = groupBy(subs, (s) => s.task_id), out = new Map();
  if (taskType === 'classification' || taskType === 'preference') {
    const labels = taskType === 'classification' ? schema.labels : [0, 1];
    const li = new Map(labels.map((l, i) => [String(l), i]));
    const obs = subs.map((s) => ({ item: s.task_id, worker: s.expert_id, label: li.get(String(taskType === 'classification' ? s.response.label : s.response.choice)) }))
      .filter((o) => o.label !== undefined);
    if (!obs.length) return out;
    const { posteriors } = dawidSkene(obs, labels.length);
    for (const [task, p] of posteriors) {
      let k = 0; for (let j = 1; j < p.length; j++) if (p[j] > p[k]) k = j;
      const label = taskType === 'classification' ? { label: labels[k] } : { choice: k, rationales: byTask.get(task).map((s) => s.response.rationale).filter(Boolean) };
      out.set(task, { label, confidence: p[k], method: 'dawid_skene' });
    }
  } else if (taskType === 'rubric') {
    for (const [task, ss] of byTask) {
      const crit = Object.keys(ss[0].response.scores ?? {}), scores = {}; let disp = 0;
      for (const c of crit) {
        const W = ss.reduce((a, s) => a + s.trust, 0), mu = ss.reduce((a, s) => a + s.trust * s.response.scores[c], 0) / W;
        const sd = Math.sqrt(ss.reduce((a, s) => a + s.trust * (s.response.scores[c] - mu) ** 2, 0) / W);
        scores[c] = Math.round(mu * 100) / 100; disp += sd;
      }
      const range = (schema.scale?.[1] ?? 5) - (schema.scale?.[0] ?? 1);
      out.set(task, { label: { scores }, confidence: Math.max(0, 1 - disp / (crit.length || 1) / (range / 2)), method: 'trust_weighted_mean' });
    }
  } else if (taskType === 'transcription') {
    // Medoid under WER: pick transcript minimising Σ trust-weighted WER to others. O(k²·L²) per task, k≈3.
    for (const [task, ss] of byTask) {
      const toks = ss.map((s) => asrNormalize(s.response.text).split(' '));
      let best = 0, bestCost = Infinity;
      for (let i = 0; i < ss.length; i++) {
        let cost = 0;
        for (let j = 0; j < ss.length; j++) if (i !== j) { const c = alignCounts(toks[j], toks[i]); cost += ss[j].trust * (c.S + c.D + c.I) / Math.max(1, c.N); }
        if (cost < bestCost) { bestCost = cost; best = i; }
      }
      const avg = ss.length > 1 ? bestCost / ss.reduce((a, s, j) => a + (j === best ? 0 : s.trust), 0) : 0;
      out.set(task, { label: { text: ss[best].response.text }, confidence: Math.max(0, 1 - avg), method: 'wer_medoid' });
    }
  } else if (taskType === 'sft') {
    for (const [task, ss] of byTask) {
      const top = ss.reduce((a, b) => (b.trust > a.trust ? b : a));
      out.set(task, { label: { completion: top.response.completion }, confidence: top.trust, method: 'max_trust' });
    }
  }
  return out;
}

function groupBy(xs, f) { const m = new Map(); for (const x of xs) { const k = f(x); (m.get(k) ?? m.set(k, []).get(k)).push(x); } return m; }

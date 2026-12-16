// Research Lab evaluation harness. Pure functions; every endpoint in /v1/lab/eval/* wraps one of these.
import { alignCounts, asrNormalize } from '../lib/text.js';
import { bootstrapCI, round } from '../lib/stats.js';
import { rng } from '../lib/rng.js';

/** Corpus WER/CER = Σ(S+D+I)/ΣN (NOT mean of per-utterance rates — that over-weights short utterances). */
export function asrEval(pairs, { B = 1000, seed = 7 } = {}) {
  const per = pairs.map(({ ref, hyp, group }) => {
    const r = asrNormalize(ref), h = asrNormalize(hyp);
    const w = alignCounts(r ? r.split(' ') : [], h ? h.split(' ') : []);
    const c = alignCounts([...r.replace(/ /g, '')], [...h.replace(/ /g, '')]);
    return { group, w, c };
  });
  const corpus = (xs, k) => { let e = 0, n = 0; for (const x of xs) { e += x[k].S + x[k].D + x[k].I; n += x[k].N; } return n ? e / n : 0; };
  const tot = per.reduce((a, x) => ({ S: a.S + x.w.S, D: a.D + x.w.D, I: a.I + x.w.I, N: a.N + x.w.N }), { S: 0, D: 0, I: 0, N: 0 });
  const R = rng(seed);
  const groups = {};
  for (const g of new Set(per.map((x) => x.group).filter(Boolean))) { const xs = per.filter((x) => x.group === g); groups[g] = { n: xs.length, wer: round(corpus(xs, 'w')), ci95: bootstrapCI(xs, (s) => corpus(s, 'w'), R, B).map((v) => round(v)) }; }
  return { n: pairs.length, wer: round(corpus(per, 'w')), cer: round(corpus(per, 'c')), ci95_wer: bootstrapCI(per, (s) => corpus(s, 'w'), R, B).map((v) => round(v)),
    breakdown: { substitutions: tot.S, deletions: tot.D, insertions: tot.I, ref_words: tot.N }, groups };
}

/** ROC via sort; AUC by trapezoid (== Mann-Whitney U / n₊n₋ with tie handling). O(n log n). */
export function roc(scores, labels) {
  const idx = scores.map((s, i) => i).sort((a, b) => scores[b] - scores[a]);
  const P = labels.filter(Boolean).length, N = labels.length - P;
  if (!P || !N) throw new Error('need both classes');
  const pts = [[0, 0, Infinity]]; let tp = 0, fp = 0;
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k]; labels[i] ? tp++ : fp++;
    if (k === idx.length - 1 || scores[idx[k + 1]] !== scores[i]) pts.push([fp / N, tp / P, scores[i]]);
  }
  let auc = 0; for (let k = 1; k < pts.length; k++) auc += (pts[k][0] - pts[k - 1][0]) * (pts[k][1] + pts[k - 1][1]) / 2;
  return { pts, auc };
}

/** Proctoring-model eval: AUC, EER, TPR at operating FPRs, ECE (10 equal-width bins). Label 1 = genuine violation. */
export function proctoringEval(scores, labels, { fprs = [0.01, 0.05], bins = 10 } = {}) {
  const { pts, auc } = roc(scores, labels);
  let eer = 1, thr = null, gap = Infinity;
  for (const [fpr, tpr, t] of pts) { const fnr = 1 - tpr, d = Math.abs(fpr - fnr); if (d < gap) { gap = d; eer = (fpr + fnr) / 2; thr = t; } }
  const tprAt = Object.fromEntries(fprs.map((f) => [`tpr@fpr=${f}`, round(Math.max(...pts.filter((p) => p[0] <= f).map((p) => p[1])))]));
  let ece = 0; const cal = [];
  for (let b = 0; b < bins; b++) {
    const lo = b / bins, hi = (b + 1) / bins, m = scores.map((s, i) => i).filter((i) => scores[i] >= lo && (scores[i] < hi || (b === bins - 1 && scores[i] <= hi)));
    if (!m.length) continue;
    const conf = m.reduce((s, i) => s + scores[i], 0) / m.length, acc = m.reduce((s, i) => s + labels[i], 0) / m.length;
    ece += (m.length / scores.length) * Math.abs(conf - acc); cal.push({ bin: [lo, hi], n: m.length, mean_score: round(conf), positive_rate: round(acc) });
  }
  return { n: scores.length, prevalence: round(labels.filter(Boolean).length / labels.length), auc: round(auc), eer: round(eer), eer_threshold: thr, ...tprAt, ece: round(ece), calibration: cal };
}

/** NDCG@k with graded relevance, exponential gain. */
export function ndcg(ranked, rel, k = 10) {
  const dcg = (xs) => xs.slice(0, k).reduce((s, g, i) => s + (2 ** g - 1) / Math.log2(i + 2), 0);
  const ideal = dcg(Object.values(rel).sort((a, b) => b - a));
  return ideal ? dcg(ranked.map((id) => rel[id] ?? 0)) / ideal : 0;
}
/** AI-recruiter eval: ranking quality vs expert panel + agreement (Cohen's κ) on binary advance decisions. */
export function recruiterEval({ queries = [], decisions = [], k = 10 }) {
  const nd = queries.map((q) => ndcg(q.ranked, q.relevance, k));
  let kappa = null;
  if (decisions.length) {
    const n = decisions.length, po = decisions.filter((d) => !!d.ai === !!d.human).length / n;
    const pa = decisions.filter((d) => d.ai).length / n, ph = decisions.filter((d) => d.human).length / n;
    const pe = pa * ph + (1 - pa) * (1 - ph); kappa = pe === 1 ? 1 : (po - pe) / (1 - pe);
  }
  return { [`ndcg@${k}`]: nd.length ? round(nd.reduce((a, b) => a + b, 0) / nd.length) : null, per_query: nd.map((x) => round(x)), cohens_kappa: kappa == null ? null : round(kappa), n_decisions: decisions.length };
}

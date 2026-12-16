// Research Lab studies. Every number here is computed at seed time from a *synthetic, seeded* benchmark
// generated below — reproducible with `npm run seed`, and labelled as such in the body. Replace with real corpora.
import { rng } from '../lib/rng.js';
import { asrEval, proctoringEval, recruiterEval } from './metrics.js';

const WORDS = 'the model returned a calibrated score for each candidate after reviewing code samples and latency budgets under load with careful rollback planning across regions'.split(' ');

function asrStudy() {
  const R = rng(101), pairs = [];
  const noise = { 'studio': 0.04, 'call-center 8kHz': 0.13, 'non-native accented': 0.09 };
  for (const [g, p] of Object.entries(noise)) for (let u = 0; u < 120; u++) {
    const ref = Array.from({ length: 8 + R.int(14) }, () => R.pick(WORDS));
    const hyp = []; for (const w of ref) { const x = R.next(); if (x < p * 0.6) hyp.push(R.pick(WORDS)); else if (x < p * 0.85) {} else hyp.push(w); if (R.next() < p * 0.15) hyp.push(R.pick(WORDS)); }
    pairs.push({ ref: ref.join(' '), hyp: hyp.join(' '), group: g });
  }
  return asrEval(pairs, { B: 500 });
}
function proctorStudy() {
  const R = rng(202), s = [], l = [];
  for (let i = 0; i < 2000; i++) { const y = R.next() < 0.06 ? 1 : 0; const z = (y ? 1.6 : 0) + R.normal(); s.push(1 / (1 + Math.exp(-(z - 1.8) * 1.3))); l.push(y); }
  return proctoringEval(s, l);
}
function recruiterStudy() {
  const R = rng(303), queries = [], decisions = [];
  for (let q = 0; q < 40; q++) {
    const ids = Array.from({ length: 30 }, (_, i) => `c${i}`), rel = Object.fromEntries(ids.map((c) => [c, R.int(4)]));
    const ranked = [...ids].sort((a, b) => (rel[b] + R.normal() * 1.1) - (rel[a] + R.normal() * 1.1));
    queries.push({ ranked, relevance: rel });
    for (const c of ids.slice(0, 10)) { const truth = rel[c] >= 2; decisions.push({ human: truth, ai: R.next() < 0.85 ? truth : !truth }); }
  }
  return recruiterEval({ queries, decisions, k: 10 });
}

export function studies() {
  const asr = asrStudy(), pr = proctorStudy(), rc = recruiterStudy();
  return [
    { slug: 'asr-wer-under-channel-shift', area: 'speech-to-text', title: 'Corpus WER Is Not Mean WER: Evaluating Speech-to-Text for Async Interviews Under Channel Shift',
      authors: ['Quorum Research Lab'], results: asr,
      abstract: `We measure word error rate of an ASR hypothesis stream across three acoustic conditions on a seeded synthetic benchmark (n=${asr.n}). Corpus WER ${asr.wer} (95% CI ${asr.ci95_wer.join('–')}); the 8 kHz telephony slice degrades ~3× relative to studio audio.`,
      body: `## Method\nSynthetic references sampled from a 25-word interview vocabulary; hypotheses perturbed with condition-specific substitution/deletion/insertion rates. Normalisation: NFKC, lowercase, punctuation stripped. WER is computed as ΣS+D+I / ΣN over the corpus — averaging per-utterance WER over-weights short utterances and is a common reporting error.\n\n## Why it matters for recruiting\nTranscripts feed the grader. A 3× WER gap across channel conditions becomes a scoring gap across candidates who interview by phone vs. laptop — a proxy for socioeconomic status.\n\n## Limitations\nSynthetic data; replace with a licensed, consented interview corpus before drawing product conclusions.\n\n## Reproduce\n\`POST /v1/lab/eval/asr\` with your {ref,hyp,group} pairs.` },
    { slug: 'proctoring-operating-points', area: 'proctoring', title: 'Choosing Proctoring Operating Points When Violations Are Rare',
      authors: ['Quorum Research Lab'], results: pr,
      abstract: `At ${(pr.prevalence * 100).toFixed(1)}% prevalence, a detector with AUC ${pr.auc} still yields TPR ${pr['tpr@fpr=0.01']} at 1% FPR. We argue proctoring flags must route to human review, never auto-reject.`,
      body: `## Method\nScores drawn from a two-Gaussian latent model, squashed by a mis-specified sigmoid to induce calibration error (ECE ${pr.ece}).\n\n## Finding\nAUC summarises ranking but hides the operating region that matters: at low prevalence, precision collapses even at modest FPR. EER (${pr.eer}) is the wrong target for a system whose false positives fall on honest candidates.\n\n## Policy implemented in Koni\nIntegrity < 0.6 routes to review; it never rejects.\n\n## Reproduce\n\`POST /v1/lab/eval/proctoring\`.` },
    { slug: 'ai-recruiter-agreement', area: 'ai-assisted-recruitment', title: 'Measuring an AI Recruiter Against an Expert Panel: NDCG and Chance-Corrected Agreement',
      authors: ['Quorum Research Lab'], results: rc,
      abstract: `On 40 synthetic requisitions, ranking quality NDCG@10 = ${rc['ndcg@10']} and advance-decision agreement κ = ${rc.cohens_kappa} (n=${rc.n_decisions}). Raw percent agreement overstates alignment when base rates are skewed; report κ.`,
      body: `## Method\nGraded relevance 0–3 per candidate from a simulated panel; system ranking = relevance + Gaussian noise (σ=1.1). Decisions: 85% agreement with panel on top-10.\n\n## Recommendations\n1. Report NDCG@k per requisition, not pooled.\n2. Report Cohen's κ alongside accuracy.\n3. Pair with the adverse-impact audit (\`GET /v1/koni/requisitions/{id}/fairness\`).\n\n## Reproduce\n\`POST /v1/lab/eval/recruiter\`.` },
    { slug: 'gold-injection-and-annotator-trust', area: 'human-data', title: 'Bayesian Annotator Trust with Gold Injection for Post-Training Data',
      authors: ['Quorum Research Lab'], results: { prior: 'Beta(4,1)', suspend_rule: 'P(acc < min_trust) > 0.95', aggregation: 'Dawid–Skene EM' },
      abstract: 'We describe the Data Engine quality loop: indistinguishable gold tasks update a Beta posterior per expert; suspension triggers on posterior tail mass, not point estimates; consensus uses Dawid–Skene confusion-matrix EM.',
      body: '## Design\nPoint-estimate thresholds suspend new experts after a single miss (1/2 = 50%). A Beta(4,1) prior with a 95% tail rule requires sustained evidence.\n\n## Aggregation\nDawid–Skene models each expert\'s full confusion matrix, so a systematically biased expert (e.g. always prefers longer responses) is down-weighted on exactly the classes they confuse.\n\n## Known failure modes\nCorrelated errors (shared misconceptions) violate the conditional-independence assumption; mitigate with diverse expert sourcing via Koni.' },
  ];
}

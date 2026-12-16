import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dawidSkene, shouldSuspend, aggregate } from '../src/engine/quality.js';
import { betaInc, wilson } from '../src/lib/stats.js';
import { alignCounts } from '../src/lib/text.js';
import { rng } from '../src/lib/rng.js';

test('betaInc matches closed forms', () => {
  assert.ok(Math.abs(betaInc(0.3, 1, 1) - 0.3) < 1e-12);            // uniform
  assert.ok(Math.abs(betaInc(0.5, 2, 2) - 0.5) < 1e-12);            // symmetric
  assert.ok(Math.abs(betaInc(0.4, 2, 1) - 0.16) < 1e-12);           // x^2
});

test('Dawid–Skene beats majority vote with a biased annotator cluster', () => {
  const R = rng(1), obs = [], truth = [];
  const workers = [0.9, 0.85, 'b', 'b', 'b']; // 3 annotators always say 0 → MV fails whenever truth=1
  for (let i = 0; i < 400; i++) {
    const t = R.int(2); truth.push(t);
    workers.forEach((w, j) => obs.push({ item: i, worker: j, label: w === 'b' ? (R.next() < 0.9 ? 0 : t) : (R.next() < w ? t : 1 - t) }));
  }
  const mv = truth.map((t, i) => { const v = obs.filter((o) => o.item === i).reduce((s, o) => s + o.label, 0); return (v > 2 ? 1 : 0) === t; }).filter(Boolean).length / 400;
  const { posteriors } = dawidSkene(obs, 2);
  const ds = truth.filter((t, i) => (posteriors.get(i)[1] > 0.5 ? 1 : 0) === t).length / 400;
  assert.ok(ds > mv + 0.2, `ds=${ds} mv=${mv}`);
  assert.ok(ds > 0.85); // ≈ Bayes-optimal given two informative annotators
});

test('suspension is Bayesian: one miss does not suspend, sustained failure does', () => {
  assert.equal(shouldSuspend({ alpha: 4, beta: 2 }, 0.6), false);
  assert.equal(shouldSuspend({ alpha: 4 + 8, beta: 1 + 22 }, 0.6), true);
});

test('WER alignment counts', () => {
  const c = alignCounts('a b c d'.split(' '), 'a x c d e'.split(' '));
  assert.deepEqual(c, { S: 1, D: 0, I: 1, N: 4 });
  assert.deepEqual(alignCounts([], ['a']), { S: 0, D: 0, I: 1, N: 0 });
});

test('wilson interval brackets p', () => { const [lo, hi] = wilson(8, 10); assert.ok(lo < 0.8 && hi > 0.8 && lo > 0.4 && hi < 1); });

test('transcription medoid picks central hypothesis', () => {
  const r = aggregate('transcription', {}, [
    { task_id: 't', expert_id: 'a', trust: 1, response: { text: 'the cat sat on the mat' } },
    { task_id: 't', expert_id: 'b', trust: 1, response: { text: 'the cat sat on a mat' } },
    { task_id: 't', expert_id: 'c', trust: 1, response: { text: 'a bat sat in the hat' } }]);
  assert.equal(r.get('t').label.text, 'the cat sat on the mat');
});

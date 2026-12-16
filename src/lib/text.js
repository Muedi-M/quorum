// Tokenisation + Okapi BM25. Index build O(Σ|doc|); query O(|q| · postings).
const STOP = new Set('a an and are as at be by for from has have in is it of on or that the to was were will with we you our your this'.split(' '));

export function tokenize(s) {
  return (s ?? '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/c\+\+/g, 'cplusplus').replace(/c#/g, 'csharp').replace(/\.net/g, 'dotnet')
    .split(/[^a-z0-9]+/).filter((t) => t.length > 1 && !STOP.has(t));
}

export class BM25 {
  constructor({ k1 = 1.2, b = 0.75 } = {}) { this.k1 = k1; this.b = b; this.docs = []; this.df = new Map(); this.post = new Map(); this.totalLen = 0; }
  add(id, text) {
    const toks = tokenize(text), tf = new Map();
    for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
    const idx = this.docs.push({ id, len: toks.length }) - 1; this.totalLen += toks.length;
    for (const [t, f] of tf) { this.df.set(t, (this.df.get(t) ?? 0) + 1); (this.post.get(t) ?? this.post.set(t, []).get(t)).push([idx, f]); }
  }
  search(query, k = 50) {
    const N = this.docs.length, avg = this.totalLen / (N || 1), scores = new Float64Array(N);
    for (const t of new Set(tokenize(query))) {
      const pl = this.post.get(t); if (!pl) continue;
      const idf = Math.log(1 + (N - pl.length + 0.5) / (pl.length + 0.5));
      for (const [i, f] of pl) scores[i] += idf * (f * (this.k1 + 1)) / (f + this.k1 * (1 - this.b + this.b * this.docs[i].len / avg));
    }
    const out = [];
    for (let i = 0; i < N; i++) if (scores[i] > 0) out.push({ id: this.docs[i].id, score: scores[i] });
    return out.sort((a, b) => b.score - a.score).slice(0, k);
  }
}

/** Token-level Levenshtein with full backtrace -> {S,D,I,N}. O(|r|·|h|) time, O(|r|·|h|) space (Uint32 table). */
export function alignCounts(ref, hyp) {
  const n = ref.length, m = hyp.length, W = m + 1, D = new Uint32Array((n + 1) * W);
  for (let i = 0; i <= n; i++) D[i * W] = i;
  for (let j = 0; j <= m; j++) D[j] = j;
  for (let i = 1; i <= n; i++) for (let j = 1; j <= m; j++) {
    const sub = D[(i - 1) * W + j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1);
    D[i * W + j] = Math.min(sub, D[(i - 1) * W + j] + 1, D[i * W + j - 1] + 1);
  }
  let i = n, j = m, S = 0, Del = 0, I = 0;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && D[i * W + j] === D[(i - 1) * W + j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1)) { if (ref[i - 1] !== hyp[j - 1]) S++; i--; j--; }
    else if (i > 0 && D[i * W + j] === D[(i - 1) * W + j] + 1) { Del++; i--; }
    else { I++; j--; }
  }
  return { S, D: Del, I, N: n };
}
export const asrNormalize = (s) => (s ?? '').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}\s']/gu, ' ').replace(/\s+/g, ' ').trim();

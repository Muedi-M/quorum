// Numerical primitives. All O(n) or O(n log n) unless noted.

/** ln Γ(x), Lanczos g=7, n=9; |ε| < 1e-15 for x > 0. */
export function lgamma(x) {
  const c = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lgamma(1 - x);
  x -= 1; let a = c[0]; const t = x + 7.5;
  for (let i = 1; i < 9; i++) a += c[i] / (x + i);
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}

/** Regularized incomplete beta I_x(a,b) via Lentz continued fraction (NR §6.4). */
export function betaInc(x, a, b) {
  if (x <= 0) return 0; if (x >= 1) return 1;
  const lbt = lgamma(a + b) - lgamma(a) - lgamma(b) + a * Math.log(x) + b * Math.log(1 - x);
  const cf = (x, a, b) => {
    const FPMIN = 1e-300, EPS = 3e-14; let qab = a + b, qap = a + 1, qam = a - 1, c = 1, d = 1 - qab * x / qap;
    if (Math.abs(d) < FPMIN) d = FPMIN; d = 1 / d; let h = d;
    for (let m = 1; m <= 300; m++) {
      const m2 = 2 * m; let aa = m * (b - m) * x / ((qam + m2) * (a + m2));
      d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN; c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN; d = 1 / d; h *= d * c;
      aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2));
      d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN; c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN; d = 1 / d;
      const del = d * c; h *= del; if (Math.abs(del - 1) < EPS) break;
    }
    return h;
  };
  return x < (a + 1) / (a + b + 2) ? Math.exp(lbt) * cf(x, a, b) / a : 1 - Math.exp(lbt) * cf(1 - x, b, a) / b;
}
/** P(θ < t) for θ ~ Beta(a,b). */
export const betaCdf = (t, a, b) => betaInc(t, a, b);

/** Wilson score interval for a binomial proportion. */
export function wilson(k, n, z = 1.96) {
  if (!n) return [0, 1];
  const p = k / n, d = 1 + z * z / n, c = p + z * z / (2 * n), m = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
  return [(c - m) / d, (c + m) / d];
}

export const mean = (xs) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1);

/** Percentile bootstrap CI for a statistic over items. B resamples, deterministic via rng. */
export function bootstrapCI(items, stat, rng, B = 1000, alpha = 0.05) {
  if (!items.length) return [NaN, NaN];
  const vals = new Float64Array(B), n = items.length, buf = new Array(n);
  for (let b = 0; b < B; b++) { for (let i = 0; i < n; i++) buf[i] = items[rng.int(n)]; vals[b] = stat(buf); }
  vals.sort();
  return [vals[Math.floor(B * alpha / 2)], vals[Math.min(B - 1, Math.ceil(B * (1 - alpha / 2)) - 1)]];
}

export const clamp01 = (x) => Math.max(0, Math.min(1, x));
export const round = (x, d = 4) => (Number.isFinite(x) ? Math.round(x * 10 ** d) / 10 ** d : x);

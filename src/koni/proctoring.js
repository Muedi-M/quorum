// Session-integrity scoring from client telemetry. Output ∈ (0,1]; 1 = no anomalies.
// integrity = exp(-Σ wᵢ·φᵢ), φ saturating so one noisy signal cannot zero the score alone.
// This is a *flag for human review*, never an automatic rejection signal (false-positive cost is borne by honest candidates).
const W = { tab_blur: 0.15, paste_chars: 0.6, face_absent_s: 0.4, multiple_faces: 0.8, voice_overlap_s: 0.5, fast_long_answer: 0.7 };
const sat = (x, k) => 1 - Math.exp(-x / k);

export function integrityScore(events = [], answers = []) {
  const agg = { tab_blur: 0, paste_chars: 0, face_absent_s: 0, multiple_faces: 0, voice_overlap_s: 0, fast_long_answer: 0 };
  for (const e of events) {
    if (e.type === 'tab_blur') agg.tab_blur++;
    else if (e.type === 'paste') agg.paste_chars += e.chars ?? 0;
    else if (e.type === 'face_absent') agg.face_absent_s += (e.ms ?? 0) / 1000;
    else if (e.type === 'multiple_faces') agg.multiple_faces++;
    else if (e.type === 'voice_overlap') agg.voice_overlap_s += (e.ms ?? 0) / 1000;
  }
  // > 12 chars/sec sustained typing of a long answer is implausible for composed prose.
  for (const a of answers) if ((a.text?.length ?? 0) > 400 && a.elapsed_ms && a.text.length / (a.elapsed_ms / 1000) > 12) agg.fast_long_answer++;
  const phi = { tab_blur: sat(agg.tab_blur, 5), paste_chars: sat(agg.paste_chars, 300), face_absent_s: sat(agg.face_absent_s, 60),
    multiple_faces: sat(agg.multiple_faces, 1), voice_overlap_s: sat(agg.voice_overlap_s, 30), fast_long_answer: sat(agg.fast_long_answer, 1) };
  const z = Object.entries(phi).reduce((s, [k, v]) => s + W[k] * v, 0);
  const flags = Object.entries(phi).filter(([, v]) => v > 0.5).map(([k]) => k);
  return { score: Math.exp(-z), signals: agg, flags };
}

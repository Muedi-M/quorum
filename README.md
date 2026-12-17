# Quorum

Human expertise → post-training datasets + AI-native recruitment.

```
            ┌──────────── KONI (AI recruiter) ─────────────┐        ┌────────────── DATA ENGINE ───────────────┐
 talent ──▶ │ ingest(dedupe sha256(email))                 │        │ project(task_type, redundancy k, gold%)  │
 (10⁴/req)  │ source: 0.45·must-cov + 0.35·BM25 + 0.2·nice │        │ claim: skill-gated lease, gold injection │
            │ interview: Claude structured output ─┐       │ expert │ submit: schema-check, gold→Beta(α,β)     │
            │          (template/heuristic fallback)│      ├───────▶│ suspend: P(acc<floor)>0.95               │
            │ proctoring: integrity=exp(-Σwᵢφᵢ)      │      │        │ consensus: Dawid–Skene | WER-medoid |    │
            │ route: qualified | review (human)      ▼      │        │            trust-weighted | max-trust    │
            │ decide(reviewer) · fairness(4/5ths)          │        │ dataset: SFT | DPO | labels, sha256 card │
            └──────────────────────────────────────────────┘        └──────────────────────────────────────────┘
                                   │  events → outbox → HMAC-signed webhooks (exp backoff)
            RESEARCH LAB: /v1/lab/eval/{asr,proctoring,recruiter} + reproducible studies
```

## Run

```bash
npm install
npm run seed          # synthetic end-to-end run; prints admin key once
npm start             # http://localhost:8787  · /openapi.json
npm test              # 12 tests: math + full HTTP loop
npm run koni:live     # live Claude check (needs key; ~6 calls): strong vs weak vs prompt-injection
```

Koni grading uses Claude (`claude-opus-5-5`, structured outputs, server-side refusal fallback) when credentials exist:
`ant auth login   # or set ANTHROPIC_API_KEY`. `KONI_LLM=off` forces the deterministic template/heuristic path (seed + tests use it).

## Env

| var | default | |
|---|---|---|
| `PORT` | 8787 | |
| `QUORUM_DB` | `data/quorum.db` | `node:sqlite`, WAL |
| `KONI_MODEL` | `claude-opus-5-5` | |
| `KONI_LLM` | auto | `on` / `off` |
| `KONI_STRICT` | – | `1` = LLM errors throw instead of falling back to the heuristic grader |
| `QUIET` | – | suppress access log |

## API (scoped bearer keys `qk_live_<prefix>_<secret>`; sha256-at-rest; token bucket per key)

| tag | route | scope |
|---|---|---|
| Engine | `POST /v1/engine/projects` · `GET /v1/engine/projects/{id}` | engine:write / read |
| | `POST /v1/engine/projects/{id}/tasks` (≤5000, gold) | engine:write |
| | `POST /v1/engine/experts/{id}/claim` · `POST …/assignments/{aid}` | expert:work |
| | `POST /v1/engine/projects/{id}/consensus` · `…/datasets` · `GET /v1/engine/datasets/{id}/download` | engine:* |
| Koni | `POST /v1/koni/talent` · `/requisitions` · `/requisitions/{id}/source` | koni:write |
| | `POST /v1/koni/applications/{id}/interview` · `/interviews/{id}/submit` · `/applications/{id}/decision` | koni:write |
| | `GET /v1/koni/requisitions/{id}` · `…/fairness?attribute=&min_n=` | koni:read |
| Lab | `GET /v1/lab/publications[/{slug}]` · `POST /v1/lab/eval/{asr,proctoring,recruiter}` | public (60/min/IP) |
| Platform | `POST /v1/keys` · `POST /v1/webhooks` · `GET /v1/events?after=` · `GET /v1/stats` | admin / webhooks:write / engine:read / public |

`Idempotency-Key` honoured on create routes (24h; body-hash mismatch → 422). Webhook header: `Quorum-Signature: t=<unix>,v1=hex(hmac_sha256(secret, t+"."+body))`.

## Measured (seeded synthetic run, `npm run seed`)

| metric | value |
|---|---|
| talent → sourced → experts | 240 → 60 → 45 |
| submissions | 1306 (k=3, gold 15%) |
| consensus acc vs latent truth | 89.0% (Dawid–Skene) |
| DPO rows ≥0.8 conf | 181 / 200 |
| DS vs majority vote, 3/5 biased annotators (test) | 0.89 vs 0.61 |

## Design decisions / known limits

| area | decision | limit / next step |
|---|---|---|
| Koni decisions | auto-advance only; every rejection is an attributed human decision | required posture under NYC LL144 / EU AI Act (high-risk). Bias audit ≠ legal audit |
| Demographics | opt-in, stored separately in `talent.demographics`, never read by scoring | coverage <~70% makes impact ratios unreliable |
| Proctoring | integrity flags route to review, never reject | weights are priors, uncalibrated — calibrate with `/v1/lab/eval/proctoring` on labelled sessions |
| Trust | Beta(4,1) prior, tail-mass suspension | gold only; add agreement-based (DS confusion) trust for gold-sparse projects |
| Consensus | DS assumes conditional independence | correlated expert errors break it; diversify sourcing |
| Sourcing | in-memory BM25 rebuilt per call, O(Σ tokens) | >10⁵ profiles → persisted inverted index / ANN embeddings |
| Rate limit | in-process token bucket | multi-node → Redis + Lua |
| Storage | SQLite single writer; claims atomic via `BEGIN IMMEDIATE` | horizontal scale → Postgres `SELECT … FOR UPDATE SKIP LOCKED` |
| Lab studies | numbers computed from seeded synthetic data, labelled as such | replace with consented corpora before publishing claims |
| LLM | live path checked by `npm run koni:live`, not in CI (no key). On error: logs, falls back, records `fallback_reason` on the candidate | add eval set vs human panel (`/v1/lab/eval/recruiter`) before enabling auto-advance on LLM grades |

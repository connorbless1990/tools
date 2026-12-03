# @connorbless1990/tds-output-compression

Injects a static **output-compression contract** as a byte-stable leading instruction for DeepSeek Harness (DSH) sessions. The model's output style is locked for the whole session — without churning the KV cache — because the contract is injected once at the session's first step and its text never mutates mid-session.

Works **standalone**, or paired with [token-disrespector](https://github.com/connorbless1990/token-disrespector) + [`tds-context-guard`](../tds-context-guard/README.md).

## Modes

Choose one of four modes in the plugin config (a real dropdown in **Plugins → Settings**):

| Mode | What it does | Measured on DeepSeek v4 Pro |
| --- | --- | --- |
| `off` | No contract injected. | — |
| `demystify-lite` | Plain-English expert with a 1–2 sentence whole-territory map, ≤2 jargon terms (introduced only after their mechanism), 3–4 short chunks, **Fact-Completeness Guard** (never drop a root cause / bug / knob / fix to hit a length cap), ≤1 short closing takeaway. | **−21%** output tokens, **−61%** handoff tokens, **0.90** accuracy, **4.5/5** clarity |
| `caveman` | Telegraphic caveman prose; verbatim `file:line` / code / symbols / errors; compact `WHO / WHAT / NEXT` handoffs; zero filler. | **−27%** output tokens, **−32% to −56%** handoff tokens, **1.00** accuracy |
| `two-tier` | Root agent gets `demystify-lite` (Tier-2); subagents get `caveman` (Tier-1). | Combines both rows above |

> Numbers are the real measured benchmarks for these contracts on DeepSeek v4 Pro (accuracy = fraction of facts preserved; clarity = 1–5 subjective).

### `tdsHandleGuard` (boolean toggle)

When `true` (default), the contract also tells the model to treat `[tds:compressed <hash>]` / `[tds:aged <hash>]` handles as opaque and pass them through verbatim — never expand, guess, or rewrite what sits behind a handle. Leave it on when pairing with token-disrespector.

## KV-cache safety

- **Mode is locked per session** (`SessionModeLock`). Editing the config mid-session never rewrites the already-started session's prefix.
- **Injected exactly once**, at the session's first admitted step, as the leading message. Later steps and config edits leave it untouched.
- **Idempotent injection** — a marker tag guarantees the block is never double-injected.

Known limitation: if another plugin rejects a brand-new session's very first step (so turn 1 never enters), the contract is not injected for that session. Start a fresh session to recover.

## Install

1. Ensure `pnpm` is installed (`npm install -g pnpm`).
2. In DSH, **Plugins → Add plugin** pointing to `plugins/tds-output-compression/` (or `link:/path/to/tools/plugins/tds-output-compression`).

```sh
cd plugins/tds-output-compression
node --test
```

The patch inserts one row:

```yaml
- insert:
    - id: tds-output-compression
      name: '@connorbless1990/tds-output-compression'
      config:
        mode: demystify-lite
        tdsHandleGuard: true
```

## Layout

```
plugins/tds-output-compression/
├── package.json
├── cordis.patch.yml
├── contracts.js          # pure ESM: contracts, SessionModeLock, resolve + inject (no deps)
├── index.js              # Host Cordis plugin (native Schemastery Config + agent/pre-step hook)
├── locale/en.json        # display metadata
├── README.md
└── test/contracts.test.js
```

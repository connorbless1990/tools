# @connorbless1990/tds-context-guard

Context-ceiling guard for DeepSeek Harness (DSH) + [token-disrespector](https://github.com/connorbless1990/token-disrespector) (`tds`). It watches a session's token pressure against per-model ceilings and pricing cliffs, and hands off to a fresh chat with a compact `tds_retrieve` pickup prompt before a cold ping gets expensive.

## Prerequisites

1. **Install and run [token-disrespector](https://github.com/connorbless1990/token-disrespector) first** — the `tds` proxy and `ctxroom` MCP server must be running and writing to `~/.tds` (this plugin reads the compression cache and stats telemetry from there).
2. **Ensure `pnpm` is installed** (`npm install -g pnpm`).
3. **Add the plugin in DSH** (`Plugins → Add plugin`, pointing to `plugins/tds-context-guard/` or `link:/path/to/tools/plugins/tds-context-guard`).

## What it does

- **Host** (`index.js`): registers a `sessionProjections` unit (`tdsContextGuard`) that folds request/usage events into `{ provider, model, sentTokens, contextWindow, lastActivityTime }`, then emits a pre-computed wire view `{ status, percent, sentTokens, handoffTokens, coldPingCostUsd, freshPingCostUsd, pickupPrompt }` for the Client. When the `actionCards` service is present, it also registers an `actionCards` kind `tds-context-handoff` whose `spawn` verb creates a fresh session (`sessionController.create`) and queues the pickup prompt (`sessionController.prompt`).
- **Client** (`client.js`): renders a minimal banner in `conversation.composer.dock` when `status` is `warn` or `handoff`, with three buttons — **Continue in New Chat**, **Copy Pickup Prompt**, and **Dismiss**.
- **Engine** (`ceiling-engine.js`): pure ESM with `resolveModelCeiling`, `evaluateSession`, `readRecentTdsHandles`, `readRecentTdsStats`, `buildHandoffCapsule`, and `buildPickupPrompt`.

## Layout

```
plugins/tds-context-guard/
├── package.json
├── cordis.patch.yml
├── ceilings.json          # per-provider / per-model ceiling & pricing registry
├── ceiling-engine.js      # pure logic (no external deps)
├── index.js               # Host Cordis plugin
├── client.js              # Client Cordis plugin (Web)
├── locale/en.json         # display metadata
├── README.md
└── test/ceiling-engine.test.js
```

## Registry (`ceilings.json`)

Keyed by provider, with a `"*"` fallback per provider and a top-level `"*"` global fallback. Each entry carries:

| field | meaning |
| --- | --- |
| `warn_tokens` | context size that flips status to `warn` |
| `handoff_tokens` | context size that flips status to `handoff` |
| `pricing_cliff_tokens` | long-context pricing cliff; `null` = none |
| `cache_ttl_sec` | cache TTL; `null` = persistent cache (miss probability 0) |
| `effective_quality_ceiling` | nominal context window / hard cap |
| `uncached_input_per_1m`, `cached_input_per_1m` | input price tiers, USD per 1M tokens |
| `long_context_input_per_1m`, `output_per_1m`, `long_context_output_per_1m` | remaining price tiers |
| `cliff_multiplier` | whole-context billing multiplier above the cliff |

Rates are registry defaults verified 2026-12-02 and can be overridden by editing this file.

### Cost model

A "ping" is one short turn: full context as input plus `PING_OUTPUT_TOKENS` (2000) of output. When context is at/over the pricing cliff, input and output are billed at their long-context rates (matching tds's whole-context `actualMult`). A fresh-chat ping assumes `FRESH_CONTEXT_TOKENS` (8000) of rehydration input. Observed `~/.tds/stats` cost telemetry can anchor the cold estimate.

## Install & wire

Install the local directory from **Plugins → Add plugin** (or `plugin_manager` `install_bundle` with the absolute package directory). The patch inserts one row:

```yaml
- insert:
    - id: tds-context-guard
      name: '@connorbless1990/tds-context-guard'
      config: {}
```

Optional config:

```yaml
config:
  tdsHome: '/Users/you/.tds'   # default: $TDS_HOME or ~/.tds
  refreshIntervalMs: 15000      # telemetry refresh cadence
```

The Host plugin requires the DSH services `sessionController` and `sessionProjections` (both shipped with DSH). `actionCards` is optional — the one-click handoff card is registered only when `dsh-action-cards` is present, so the plugin never stalls on profiles without it. The Client half requires the Web conversation/session/workspace UI packages.

## Test

```sh
cd plugins/tds-context-guard
node --test
```

## Notes & limits

- The action-card kind (`tds-context-handoff`) is registered for host-side programmatic handoff; the primary user flow is the Client banner. To let the model propose the card, add a `tds-context-guard` skill later.
- The projection's idle-gap value is a user-facing reference (recomputed on committed events), in line with the token meter's own `contextPressure` semantics — not a billing/gating input.
- No icon is shipped; the plugin row uses the panel's default artwork.

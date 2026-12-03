import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as engine from '../ceiling-engine.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ceilings = JSON.parse(readFileSync(path.join(HERE, '..', 'ceilings.json'), 'utf8'));

// ---------------------------------------------------------------------------
// Cost model — Sonnet 4.5
// ---------------------------------------------------------------------------

test('Sonnet 4.5 random-ping @150k: cold $0.48 vs fresh $0.054', () => {
  const r = engine.evaluateSession({
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    sentTokens: 150_000,
    ceilings,
  });
  assert.equal(r.coldPingCostUsd, 0.48);
  assert.equal(r.freshPingCostUsd, 0.054);
  assert.equal(r.savingsPerPingUsd, 0.426);
  assert.equal(r.crossCliffNextTurn, false);
  assert.equal(r.pricingCliffTokens, 200_000);
});

test('Sonnet 4.5 @230k crosses the pricing cliff: cold $1.425', () => {
  const r = engine.evaluateSession({
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    sentTokens: 230_000,
    ceilings,
  });
  assert.equal(r.coldPingCostUsd, 1.425);
  assert.equal(r.crossCliffNextTurn, true);
  assert.equal(r.status, 'handoff');
  assert.equal(r.handoffTokens, 185_000);
});

test('Sonnet 4.5 cache tiers: cached ping is far cheaper than cold', () => {
  const r = engine.evaluateSession({
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    sentTokens: 150_000,
    idleGapSec: 0,
    ceilings,
  });
  // 150k cached reads @ $0.30/M = $0.045 + output $0.03
  assert.equal(r.cachedPingCostUsd, 0.075);
  assert.equal(r.pMiss, 0);
});

// ---------------------------------------------------------------------------
// DeepSeek V4 hard cap
// ---------------------------------------------------------------------------

test('DeepSeek V4 128k hard cap: ok below 90k, warn @90k, handoff @110k', () => {
  const ceiling = engine.resolveModelCeiling('deepseek', 'deepseek-v4', ceilings);
  assert.equal(ceiling.effective_quality_ceiling, 128_000);
  assert.equal(ceiling.pricing_cliff_tokens, null);

  assert.equal(
    engine.evaluateSession({ provider: 'deepseek', model: 'deepseek-v4', sentTokens: 89_000, ceilings }).status,
    'ok',
  );
  assert.equal(
    engine.evaluateSession({ provider: 'deepseek', model: 'deepseek-v4', sentTokens: 90_000, ceilings }).status,
    'warn',
  );
  assert.equal(
    engine.evaluateSession({ provider: 'deepseek', model: 'deepseek-v4', sentTokens: 110_000, ceilings }).status,
    'handoff',
  );
  const handoff = engine.evaluateSession({ provider: 'deepseek', model: 'deepseek-v4', sentTokens: 110_000, ceilings });
  assert.equal(handoff.handoffTokens, 110_000);
  // persistent-cache profile → no cache-miss risk even with a long idle gap
  assert.equal(handoff.pMiss, 0);
});

// ---------------------------------------------------------------------------
// Model resolution
// ---------------------------------------------------------------------------

test('resolveModelCeiling: prefix, substring, provider fallback, global fallback', () => {
  const exact = engine.resolveModelCeiling('anthropic', 'claude-sonnet-4-5', ceilings);
  assert.equal(exact.uncached_input_per_1m, 3.0);
  assert.equal(exact.cliff_multiplier, 2.0);

  const dated = engine.resolveModelCeiling('anthropic', 'claude-sonnet-4-5-20250929', ceilings);
  assert.equal(dated.uncached_input_per_1m, 3.0);
  assert.equal(dated.long_context_input_per_1m, 6.0);

  // Normalization treats `gpt-4.1` and `gpt-4-1` identically.
  const gpt41 = engine.resolveModelCeiling('openai', 'gpt-4.1', ceilings);
  assert.equal(gpt41.uncached_input_per_1m, 2.0);

  // Provider fallback for an unlisted anthropic model.
  const haiku = engine.resolveModelCeiling('anthropic', 'claude-haiku-3-5', ceilings);
  assert.equal(haiku.uncached_input_per_1m, 3.0);

  // Global fallback for an unknown provider.
  const unknown = engine.resolveModelCeiling('unknown-provider', 'some-model', ceilings);
  assert.equal(unknown.uncached_input_per_1m, 2.5);

  assert.equal(engine.resolveModelCeiling('x', 'y', undefined), undefined);
  assert.equal(engine.resolveModelCeiling('x', 'y', {}), undefined);
});

test('resolveModelCeiling: mock registry matching tiers', () => {
  const mock = {
    '*': { tier: 'global' },
    acme: {
      '*': { tier: 'acme-default' },
      'nova-lite': { tier: 'nova-lite' },
      nova: { tier: 'nova' },
    },
  };
  assert.equal(engine.resolveModelCeiling('acme', 'nova-pro', mock).tier, 'nova');
  assert.equal(engine.resolveModelCeiling('acme', 'nova-lite-2025', mock).tier, 'nova-lite');
  assert.equal(engine.resolveModelCeiling('acme', 'other', mock).tier, 'acme-default');
  assert.equal(engine.resolveModelCeiling('zzz', 'other', mock).tier, 'global');
});

// ---------------------------------------------------------------------------
// Cold-cache escalation (idle TTL miss → warn before a paid cold re-send)
// ---------------------------------------------------------------------------

test('cold-cache: gemini-4-neon @111k with a 52,466s idle gap escalates ok → warn', () => {
  const r = engine.evaluateSession({
    provider: 'gemini',
    model: 'gemini-4-neon',
    sentTokens: 111_000,
    idleGapSec: 52_466,
    ceilings,
  });
  assert.equal(r.status, 'warn');
  assert.equal(r.pMiss, 1);
  assert.ok(r.reason.includes('cold-cache'), r.reason);
  assert.ok(r.reason.includes('52466'), r.reason); // idle seconds surfaced
});

test('cold-cache: a warm session stays ok below the warn threshold', () => {
  const r = engine.evaluateSession({
    provider: 'gemini',
    model: 'gemini-4-neon',
    sentTokens: 111_000,
    idleGapSec: 0,
    ceilings,
  });
  assert.equal(r.status, 'ok'); // 111k < 180k warn, cache warm
  assert.equal(r.pMiss, 0);
});

test('cold-cache: handoff threshold is never downgraded by cold escalation', () => {
  const r = engine.evaluateSession({
    provider: 'gemini',
    model: 'gemini-4-neon',
    sentTokens: 230_000,
    idleGapSec: 52_466,
    ceilings,
  });
  assert.equal(r.status, 'handoff'); // 230k >= 220k handoff wins
  assert.equal(r.handoffTokens, 220_000);
});

// ---------------------------------------------------------------------------
// Newly added model resolution (anthropic / local)
// ---------------------------------------------------------------------------

test('resolveModelCeiling: claude-fable-5-2 resolves with cold_warn_tokens', () => {
  const c = engine.resolveModelCeiling('anthropic', 'claude-fable-5-2', ceilings);
  assert.equal(c.cold_warn_tokens, 50_000);
  assert.equal(c.uncached_input_per_1m, 3.0);
  assert.equal(c.cached_input_per_1m, 0.30);
  assert.equal(c.output_per_1m, 15.0);
  assert.equal(c.warn_tokens, 150_000);
  assert.equal(c.handoff_tokens, 185_000);
});

test('local Inkling resolves to $0 cost and never cold-cache warns', () => {
  const c = engine.resolveModelCeiling('local', 'Inkling-2-Mini-Uncensored-MLX-oQ8', ceilings);
  assert.equal(c.uncached_input_per_1m, 0);
  assert.equal(c.cached_input_per_1m, 0);
  assert.equal(c.long_context_input_per_1m, 0);
  assert.equal(c.output_per_1m, 0);
  assert.equal(c.long_context_output_per_1m, 0);
  assert.equal(c.cache_ttl_sec, null);
  assert.equal(c.warn_tokens, 24_000);
  assert.equal(c.handoff_tokens, 28_000);
  assert.equal(c.effective_quality_ceiling, 32_000);

  // Large idle gap + large context: $0 rate card means no paid cold-cache warn.
  const cold = engine.evaluateSession({
    provider: 'local',
    model: 'Inkling-2-Mini-Uncensored-MLX-oQ8',
    sentTokens: 50_000,
    idleGapSec: 999_999,
    ceilings,
  });
  assert.equal(cold.coldPingCostUsd, 0);
  assert.equal(cold.pMiss, 0); // persistent cache
  assert.ok(!cold.reason.includes('cold-cache'), cold.reason);

  // Below the local warn floor with a huge idle gap: still ok, still $0.
  const below = engine.evaluateSession({
    provider: 'local',
    model: 'Inkling-2-Mini-Uncensored-MLX-oQ8',
    sentTokens: 20_000,
    idleGapSec: 999_999,
    ceilings,
  });
  assert.equal(below.status, 'ok');
  assert.equal(below.coldPingCostUsd, 0);
});

// ---------------------------------------------------------------------------
// tds handles + pickup prompt
// ---------------------------------------------------------------------------

test('readRecentTdsHandles reads a mock cache and buildPickupPrompt embeds handles', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'tds-guard-'));
  const blob1 = `${'1'.repeat(2)}${'a'.repeat(62)}`; // 64 hex
  const blob2 = `${'2'.repeat(2)}${'b'.repeat(62)}`;
  const shardA = path.join(tmp, 'cache', blob1.slice(0, 2));
  const shardB = path.join(tmp, 'cache', blob2.slice(0, 2));
  mkdirSync(shardA, { recursive: true });
  mkdirSync(shardB, { recursive: true });

  writeFileSync(path.join(shardA, blob1), 'original text body');
  writeFileSync(`${path.join(shardA, blob1)}.meta.json`, JSON.stringify({
    kind: 'text', byteSize: 18, filePath: '/work/notes.md', turnBorn: 4, createdAt: '2026-12-03T10:00:00.000Z',
  }));
  writeFileSync(path.join(shardB, blob2), '{"a":1}');
  writeFileSync(`${path.join(shardB, blob2)}.meta.json`, JSON.stringify({
    kind: 'tool_args', byteSize: 7, turnBorn: 2, createdAt: '2026-12-03T11:00:00.000Z',
  }));

  const handles = await engine.readRecentTdsHandles({ tdsHome: tmp, limit: 10 });
  assert.equal(handles.length, 2);
  assert.equal(handles[0].handle, blob2.slice(0, 12)); // most recent first
  assert.equal(handles[0].kind, 'tool_args');
  assert.equal(handles[1].handle, blob1.slice(0, 12));
  assert.equal(handles[1].kind, 'text');
  assert.equal(handles[1].byteSize, 18);
  assert.equal(handles[1].turnBorn, 4);

  const capsule = engine.buildHandoffCapsule({
    sessionId: 'sess-123',
    cwd: '/work',
    reason: 'context ceiling',
    summary: 'We were refactoring the session projection.',
    nextAction: 'Finish the refactor and run tests.',
    handles,
  });
  const prompt = engine.buildPickupPrompt(capsule);
  assert.ok(prompt.includes(`[tds:compressed ${handles[0].handle}]`));
  assert.ok(prompt.includes(`tds_retrieve("${handles[0].handle}")`));
  assert.ok(prompt.includes(`[tds:compressed ${handles[1].handle}]`));
  assert.ok(prompt.length < engine.MAX_PICKUP_CHARS);

  const empty = engine.buildPickupPrompt(engine.buildHandoffCapsule({ sessionId: 'x' }));
  assert.ok(empty.includes('(no tds handles)'));
});

test('readRecentTdsHandles degrades cleanly on a missing cache dir', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'tds-guard-empty-'));
  const handles = await engine.readRecentTdsHandles({ tdsHome: tmp });
  assert.deepEqual(handles, []);
  const stats = await engine.readRecentTdsStats({ tdsHome: tmp });
  assert.equal(stats.requests, 0);
});

// ---------------------------------------------------------------------------
// Plugin module surface (no syntax errors, valid exports)
// ---------------------------------------------------------------------------

test('index.js exports a valid Host plugin', async () => {
  const mod = await import('../index.js');
  assert.equal(typeof mod.name, 'string');
  assert.ok(Array.isArray(mod.inject));
  for (const service of ['sessionController', 'sessionProjections']) {
    assert.ok(mod.inject.includes(service), `missing inject ${service}`);
  }
  // Hardening: `tokenMeter` is unused and `actionCards` is optional (resolved
  // via `ctx.get` and guarded), so neither may be declared as a hard dep.
  assert.ok(!mod.inject.includes('tokenMeter'), 'tokenMeter must not be injected');
  assert.ok(!mod.inject.includes('actionCards'), 'actionCards must not be injected');
  assert.equal(typeof mod.Config, 'function');
  assert.equal(typeof mod.Config.parse, 'function');
  assert.equal(typeof mod.apply, 'function');
});

test('client.js is syntactically valid and registers the banner', () => {
  const clientPath = path.join(HERE, '..', 'client.js');
  execFileSync(process.execPath, ['--check', clientPath], { stdio: 'pipe' });
  const src = readFileSync(clientPath, 'utf8');
  assert.ok(src.includes('window.__ModuleLoader__.load'));
  assert.ok(src.includes("conversation.composer.dock"));
  assert.ok(src.includes('Continue in New Chat'));
  assert.ok(src.includes('Copy Pickup Prompt'));
  assert.ok(src.includes('Dismiss'));
});

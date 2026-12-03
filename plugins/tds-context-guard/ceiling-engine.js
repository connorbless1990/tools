/**
 * @connorbless1990/tds-context-guard — ceiling & pricing engine (pure ESM, no external deps).
 *
 * Everything here is deterministic given its inputs so it can be unit-tested
 * with `node --test`. Filesystem helpers (`readRecentTdsHandles`,
 * `readRecentTdsStats`) are the only side-effecting functions and never throw:
 * they degrade to `[]` / `undefined` when the tds cache/stats dirs are absent.
 */

import { readFile, readdir, stat } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Assumed output tokens for one short "ping" turn (a reply of a sentence or two). */
export const PING_OUTPUT_TOKENS = 2000;
/** Assumed fresh-chat first-turn input: the compact pickup prompt plus on-demand rehydration. */
export const FRESH_CONTEXT_TOKENS = 8000;
/** Hard cap on a pickup prompt so it stays within ~2-5k tokens (≈ 4 chars/token). */
export const MAX_PICKUP_CHARS = 20000;

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

/** Bundled registry used when the caller passes no explicit `ceilings`. */
export const DEFAULT_CEILINGS = JSON.parse(
  readFileSync(path.join(MODULE_DIR, 'ceilings.json'), 'utf8'),
);

/** Round a dollar figure to 6 decimal places (sub-cent precision, float-safe). */
function roundUsd(value) {
  return Math.round(value * 1e6) / 1e6;
}

/** Coerce to a finite number or return `fallback`. */
function num(value, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Lowercase and strip every non-alphanumeric char so `gpt-4.1` and `gpt-4-1` compare equal. */
function normalizeId(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function truncate(text, max) {
  const s = String(text ?? '');
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}\u2026`;
}

/**
 * Resolve the best ceiling entry for a provider/model.
 *
 * `ceilings` is keyed by provider id; each provider holds a `"*"` fallback and
 * one entry per model key. A top-level `"*"` holds the global fallback.
 * Matching order: exact normalized key > key-as-prefix > key-as-substring,
 * with the longest key winning inside a tier; then provider fallback, then
 * global fallback. Model entries are shallow-merged over their fallbacks.
 *
 * @param {string|undefined} provider
 * @param {string|undefined} model
 * @param {Record<string, any>} ceilings
 * @returns {Record<string, any>|undefined}
 */
export function resolveModelCeiling(provider, model, ceilings) {
  if (!ceilings || typeof ceilings !== 'object') return undefined;
  const globalFallback = ceilings['*'];
  const group = ceilings[provider];
  const providerFallback = group && typeof group === 'object' ? group['*'] : undefined;

  let best;
  let bestRank = -1;
  if (group && typeof group === 'object') {
    const target = normalizeId(model);
    if (target.length > 0) {
      for (const key of Object.keys(group)) {
        if (key === '*') continue;
        const entry = group[key];
        if (entry === null || typeof entry !== 'object') continue;
        const norm = normalizeId(key);
        if (norm.length === 0) continue;
        let score = 0;
        if (target === norm) score = 3;
        else if (target.startsWith(norm)) score = 2;
        else if (target.includes(norm)) score = 1;
        if (score === 0) continue;
        const rank = score * 1e9 + norm.length;
        if (rank > bestRank) {
          bestRank = rank;
          best = entry;
        }
      }
    }
  }
  if (best !== undefined) return { ...globalFallback, ...providerFallback, ...best };
  if (providerFallback !== undefined) return { ...globalFallback, ...providerFallback };
  return globalFallback;
}

/**
 * Evaluate one session against the ceiling registry.
 *
 * @param {object} input
 * @param {string} [input.provider]
 * @param {string} [input.model]
 * @param {number} [input.sentTokens]  current prompt-side context size in tokens
 * @param {number} [input.idleGapSec]  seconds since the last activity
 * @param {number} [input.expectedRemainingPings]  unused estimate retained for the wire contract
 * @param {object} [input.tdsStats]  optional cost telemetry summary from readRecentTdsStats
 * @param {object} [input.ceilings]  override registry; defaults to DEFAULT_CEILINGS
 * @returns {{status:'ok'|'warn'|'handoff', reason:string, sentTokens:number,
 *   warnTokens:number, handoffTokens:number, pricingCliffTokens:number, pMiss:number,
 *   coldPingCostUsd:number, cachedPingCostUsd:number, freshPingCostUsd:number,
 *   savingsPerPingUsd:number, crossCliffNextTurn:boolean}}
 */
export function evaluateSession(input = {}) {
  const {
    provider,
    model,
    sentTokens = 0,
    idleGapSec = 0,
    tdsStats,
    ceilings = DEFAULT_CEILINGS,
  } = input ?? {};

  const n = Math.max(0, Math.round(num(sentTokens)));
  const ceiling = resolveModelCeiling(provider, model, ceilings);

  const base = {
    sentTokens: n,
    warnTokens: 0,
    handoffTokens: 0,
    pricingCliffTokens: 0,
    pMiss: 0,
    coldPingCostUsd: 0,
    cachedPingCostUsd: 0,
    freshPingCostUsd: 0,
    savingsPerPingUsd: 0,
    crossCliffNextTurn: false,
  };

  if (!ceiling) {
    return {
      status: 'ok',
      reason: `no ceiling configured for ${provider ?? '?'}/${model ?? '?'}`,
      ...base,
    };
  }

  const warnTokens = Math.round(num(ceiling.warn_tokens));
  const handoffTokens = Math.round(num(ceiling.handoff_tokens));
  const cliffTokens = Math.round(num(ceiling.pricing_cliff_tokens));
  const coldWarnTokens = Math.round(num(ceiling.cold_warn_tokens, 50_000));
  const ttl = ceiling.cache_ttl_sec;

  const uncached = num(ceiling.uncached_input_per_1m);
  const cached = num(ceiling.cached_input_per_1m, uncached);
  const longInput = num(ceiling.long_context_input_per_1m, uncached);
  const output = num(ceiling.output_per_1m);
  const longOutput = num(ceiling.long_context_output_per_1m, output);
  const mult = num(ceiling.cliff_multiplier, 1);

  // Cache-miss probability for the next ping.
  let pMiss = 0;
  if (ttl === null || ttl === undefined) pMiss = 0; // persistent cache
  else if (ttl <= 0) pMiss = 1; // no cache / always cold
  else pMiss = Math.min(1, Math.max(0, num(idleGapSec) / ttl));

  const overCliff = cliffTokens > 0 && n >= cliffTokens;

  const inRate = overCliff ? longInput : uncached;
  const outRate = overCliff ? longOutput : output;
  const cachedInRate = overCliff ? cached * mult : cached;

  let coldPingCostUsd = (n * inRate) / 1e6 + (PING_OUTPUT_TOKENS * outRate) / 1e6;
  const cachedPingCostUsd = roundUsd(
    (n * cachedInRate) / 1e6 + (PING_OUTPUT_TOKENS * outRate) / 1e6,
  );
  const freshPingCostUsd = roundUsd(
    (FRESH_CONTEXT_TOKENS * uncached) / 1e6 + (PING_OUTPUT_TOKENS * output) / 1e6,
  );

  // Anchor the cold estimate to observed telemetry when the proxy recorded one.
  if (tdsStats && Number.isFinite(tdsStats.recentColdPingCostUsd) && tdsStats.recentColdPingCostUsd >= 0) {
    coldPingCostUsd = tdsStats.recentColdPingCostUsd;
  }
  coldPingCostUsd = roundUsd(coldPingCostUsd);
  const savingsPerPingUsd = roundUsd(coldPingCostUsd - freshPingCostUsd);

  let status = 'ok';
  let reason = 'within ceiling';
  if (handoffTokens > 0 && n >= handoffTokens) {
    status = 'handoff';
    reason = `context ${n} tokens \u2265 handoff ${handoffTokens}`;
  } else if (warnTokens > 0 && n >= warnTokens) {
    status = 'warn';
    reason = `context ${n} tokens \u2265 warn ${warnTokens}`;
  }

  const idle = Math.round(num(idleGapSec));
  if (pMiss >= 1 && idle > 0) reason += `; cache cold (idle ${idle}s \u2265 ttl ${ttl}s)`;
  else if (pMiss > 0) reason += `; cache-miss risk ${Math.round(pMiss * 100)}%`;
  if (overCliff) reason += `; over pricing cliff (${cliffTokens})`;
  if (tdsStats && Number.isFinite(tdsStats.cacheBustPenaltyUsd) && tdsStats.cacheBustPenaltyUsd > 0) {
    reason += `; observed cache-bust penalty $${roundUsd(tdsStats.cacheBustPenaltyUsd)}`;
  }

  // Cold-cache escalation: a long idle gap means the next ping re-pays the full
  // uncached input rate. When the session is otherwise healthy but already past
  // the cold-warn token floor, surface that as a warning so a pickup prompt can
  // hand off proactively instead of silently re-sending a huge cold context.
  if (status === 'ok' && pMiss >= 1 && n >= coldWarnTokens && uncached > 0) {
    status = 'warn';
    reason += `; cold-cache: idle ${idle}s \u2265 ttl ${ttl}s, next ping re-pays $${coldPingCostUsd.toFixed(4)} cold input at ${n} tokens \u2265 cold-warn ${coldWarnTokens}`;
  }

  return {
    status,
    reason,
    sentTokens: n,
    warnTokens,
    handoffTokens,
    pricingCliffTokens: cliffTokens,
    pMiss: roundUsd(pMiss),
    coldPingCostUsd,
    cachedPingCostUsd,
    freshPingCostUsd,
    savingsPerPingUsd,
    crossCliffNextTurn: overCliff,
  };
}

/** Resolve the tds home directory: `$TDS_HOME` or `~/.tds`. */
export function defaultTdsHome() {
  return process.env.TDS_HOME || path.join(os.homedir(), '.tds');
}

/**
 * Read the most recent / largest tds cache entries (`<home>/cache/<2-hex>/<64-hex>`
 * plus `<64-hex>.meta.json` sidecars).
 *
 * @param {object} options
 * @param {string} [options.tdsHome]  tds home dir; defaults to defaultTdsHome()
 * @param {number} [options.limit]  max entries; defaults to 10
 * @returns {Promise<Array<{handle:string, kind:string, byteSize:number, filePath:string, turnBorn?:number}>>}
 */
export async function readRecentTdsHandles({ tdsHome = defaultTdsHome(), limit = 10 } = {}) {
  const cacheDir = path.join(tdsHome, 'cache');
  const entries = [];
  try {
    const shards = await readdir(cacheDir, { withFileTypes: true }).catch(() => []);
    for (const shard of shards) {
      if (!shard.isDirectory() || !/^[0-9a-f]{2}$/.test(shard.name)) continue;
      const shardDir = path.join(cacheDir, shard.name);
      const names = await readdir(shardDir).catch(() => []);
      for (const name of names) {
        if (!/^[0-9a-f]{64}$/.test(name)) continue; // ignores *.meta.json sidecars
        const filePath = path.join(shardDir, name);
        let meta = {};
        try {
          meta = JSON.parse(await readFile(`${filePath}.meta.json`, 'utf8'));
        } catch {
          /* no sidecar — fall back to the blob size below */
        }
        let byteSize = num(meta.byteSize);
        if (byteSize === 0) {
          byteSize = (await stat(filePath).catch(() => ({ size: 0 }))).size;
        }
        entries.push({
          handle: name.slice(0, 12),
          kind: meta.kind === 'image' || meta.kind === 'tool_args' ? meta.kind : 'text',
          byteSize,
          filePath,
          turnBorn: Number.isInteger(meta.turnBorn) ? meta.turnBorn : undefined,
          createdAt: typeof meta.createdAt === 'string' ? meta.createdAt : '',
        });
      }
    }
  } catch {
    /* empty store */
  }

  entries.sort((a, b) => {
    const ta = Date.parse(a.createdAt) || 0;
    const tb = Date.parse(b.createdAt) || 0;
    if (tb !== ta) return tb - ta; // most recent first
    return (b.byteSize ?? 0) - (a.byteSize ?? 0); // then largest
  });

  const cap = Math.max(0, Math.floor(num(limit, 10)));
  return entries.slice(0, cap).map(({ handle, kind, byteSize, filePath, turnBorn }) => ({
    handle,
    kind,
    byteSize,
    filePath,
    ...(turnBorn === undefined ? {} : { turnBorn }),
  }));
}

/**
 * Read `~/.tds/stats/YYYY-MM-DD.jsonl` cost telemetry into a small summary for
 * evaluateSession. Never throws.
 *
 * @param {object} options
 * @param {string} [options.tdsHome]
 * @param {number} [options.days]  number of day files to read back; default 7
 * @returns {Promise<{requests:number, recentColdPingCostUsd?:number, cacheBustPenaltyUsd:number, peakActiveContextTokens:number}>}
 */
export async function readRecentTdsStats({ tdsHome = defaultTdsHome(), days = 7 } = {}) {
  const statsDir = path.join(tdsHome, 'stats');
  const rows = [];
  try {
    const files = (await readdir(statsDir).catch(() => []))
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
      .sort()
      .reverse();
    for (const file of files.slice(0, Math.max(1, days))) {
      const raw = await readFile(path.join(statsDir, file), 'utf8').catch(() => '');
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        try {
          rows.push(JSON.parse(line));
        } catch {
          /* skip malformed lines */
        }
      }
    }
  } catch {
    /* no stats */
  }

  if (rows.length === 0) {
    return { requests: 0, cacheBustPenaltyUsd: 0, peakActiveContextTokens: 0 };
  }

  const billed = rows
    .map((r) => r.estimatedCostBilledUsd)
    .filter((v) => Number.isFinite(v) && v > 0);
  const recentColdPingCostUsd = billed.length > 0
    ? billed.slice(0, Math.min(20, billed.length)).reduce((a, b) => a + b, 0) / Math.min(20, billed.length)
    : undefined;
  const cacheBustPenaltyUsd = rows.reduce(
    (a, r) => a + (Number.isFinite(r.cacheBustPenaltyUsd) ? r.cacheBustPenaltyUsd : 0),
    0,
  );
  const peakActiveContextTokens = rows.reduce(
    (a, r) => Math.max(a, Number.isFinite(r.activeContextTokens) ? r.activeContextTokens : 0),
    0,
  );

  return {
    requests: rows.length,
    ...(recentColdPingCostUsd === undefined ? {} : { recentColdPingCostUsd: roundUsd(recentColdPingCostUsd) }),
    cacheBustPenaltyUsd: roundUsd(cacheBustPenaltyUsd),
    peakActiveContextTokens,
  };
}

/**
 * Build a handoff capsule (the plain object a pickup prompt is generated from).
 * @param {object} capsule
 */
export function buildHandoffCapsule({
  sessionId = '',
  cwd = '',
  reason = '',
  summary = '',
  nextAction = '',
  handles = [],
} = {}) {
  return {
    sessionId: String(sessionId ?? ''),
    cwd: String(cwd ?? ''),
    reason: String(reason ?? ''),
    summary: String(summary ?? ''),
    nextAction: String(nextAction ?? ''),
    handles: Array.isArray(handles)
      ? handles.map((h) => ({
          handle: String(h?.handle ?? ''),
          kind: String(h?.kind ?? 'text'),
          byteSize: Math.round(num(h?.byteSize)),
          filePath: String(h?.filePath ?? ''),
          ...(Number.isInteger(h?.turnBorn) ? { turnBorn: h.turnBorn } : {}),
        }))
      : [],
  };
}

/**
 * Generate a compact pickup prompt (~2-5k tokens max) that instructs a fresh
 * chat to call `tds_retrieve("<12-hex-hash>")` on demand.
 * @param {object} capsule  result of buildHandoffCapsule
 * @returns {string}
 */
export function buildPickupPrompt(capsule = {}) {
  const c = buildHandoffCapsule(capsule);

  const handleLines = c.handles.length === 0
    ? '(no tds handles)'
    : c.handles
        .map((h) => {
          const meta = `${h.kind}, ${h.byteSize} bytes${h.turnBorn !== undefined ? `, turn ${h.turnBorn}` : ''}`;
          return `- [tds:compressed ${h.handle}] (${meta}) \u00b7 retrieve with tds_retrieve("${h.handle}")`;
        })
        .join('\n');

  const parts = [
    `Context handoff from a previous session (${c.sessionId || 'unknown'}) carried through tds.`,
    c.cwd ? `Working directory: ${c.cwd}` : '',
    `Reason for handoff: ${c.reason || 'context ceiling'}`,
    '',
    'Where we are:',
    truncate(c.summary, 6000) || '(no summary)',
    '',
    'Next action:',
    truncate(c.nextAction, 2000) || 'Continue the user\u2019s request.',
    '',
    'On-demand handles (retrieve only what this step actually needs):',
    handleLines,
    '',
    'Rules: do NOT retrieve every handle upfront. Call tds_retrieve("<12-hex-handle>") only for the handle whose exact content the current step requires, then continue the user\u2019s request from there.',
  ];

  return truncate(parts.filter((p) => p !== '').join('\n'), MAX_PICKUP_CHARS);
}

/**
 * Host half of @connorbless1990/tds-context-guard.
 *
 * - Registers a session projection (`tdsContextGuard`) whose wire view carries a
 *   pre-computed `{ status, percent, sentTokens, handoffTokens, coldPingCostUsd,
 *   freshPingCostUsd, pickupPrompt }` for the Client plugin.
 * - Registers an `actionCards` kind (`tds-context-handoff`) whose `spawn` verb
 *   creates a fresh session and queues a compact tds pickup prompt.
 * - Refreshes tds cache/stats telemetry periodically so the projection view
 *   embeds real handles and observed cost.
 *
 * No external imports: the bundle resolves only node built-ins, the local
 * ceiling-engine module, and the bundled ceilings.json, so it can be imported
 * (and syntax-verified) without the DSH runtime present.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import * as engine from './ceiling-engine.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const ceilings = JSON.parse(readFileSync(path.join(MODULE_DIR, 'ceilings.json'), 'utf8'));

export const name = 'tds-context-guard';

/**
 * Host services this plugin requires. Listing them here keeps the plugin
 * inactive (rather than throwing) in profiles where they are absent.
 *
 * `actionCards` is intentionally optional: it is resolved via `ctx.get` and
 * guarded below, so profiles without `dsh-action-cards` still work.
 */
export const inject = ['sessionController', 'sessionProjections'];

/** Resolve plugin configuration with defaults; callable and `.parse()`-able. */
function parseConfig(value = {}) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('tds-context-guard: config must be an object');
  }
  return {
    tdsHome: typeof value.tdsHome === 'string' && value.tdsHome !== '' ? value.tdsHome : engine.defaultTdsHome(),
    refreshIntervalMs:
      Number.isFinite(value.refreshIntervalMs) && value.refreshIntervalMs >= 1000
        ? value.refreshIntervalMs
        : 15000,
  };
}
export const Config = Object.assign(parseConfig, { parse: parseConfig });

const GUARD_KEY = 'tdsContextGuard';

// Host-refreshed telemetry cache (read synchronously by the projection view).
let recentHandles = [];
let recentTdsStats;

/** Minimal schema shapes (zod/schemastery-compatible `.parse`/`.safeParse`). */
function guardDetailsSchema() {
  return {
    safeParse(value) {
      const issues = [];
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        issues.push({ path: [], message: 'details must be an object' });
        return { success: false, error: { issues } };
      }
      const data = {};
      for (const key of ['sessionId', 'cwd', 'reason', 'summary', 'nextAction', 'agentPreset']) {
        if (value[key] !== undefined) {
          if (typeof value[key] !== 'string') issues.push({ path: [key], message: 'must be a string' });
          else data[key] = value[key];
        }
      }
      if (value.handles !== undefined) {
        if (!Array.isArray(value.handles)) issues.push({ path: ['handles'], message: 'must be an array' });
        else data.handles = value.handles;
      }
      if (issues.length > 0) return { success: false, error: { issues } };
      return { success: true, data };
    },
  };
}

function guardStateSchema() {
  return {
    parse(value) {
      const s = value && typeof value === 'object' ? value : {};
      return {
        sessionId: typeof s.sessionId === 'string' ? s.sessionId : '',
        cwd: typeof s.cwd === 'string' ? s.cwd : '',
        provider: typeof s.provider === 'string' ? s.provider : null,
        model: typeof s.model === 'string' ? s.model : null,
        sentTokens: Number.isFinite(s.sentTokens) ? s.sentTokens : 0,
        contextWindow: Number.isFinite(s.contextWindow) ? s.contextWindow : null,
        lastActivityTime: Number.isFinite(s.lastActivityTime) ? s.lastActivityTime : null,
      };
    },
  };
}

function guardViewSchema() {
  return {
    parse(value) {
      if (value === null || typeof value !== 'object') throw new Error('tdsContextGuard: view must be an object');
      return value;
    },
  };
}

/** Pure session projection: event-derived state + a wire view for the Client. */
function guardProjectionDefinition() {
  return {
    key: GUARD_KEY,
    stateVersion: 1,
    stateSchema: guardStateSchema(),
    init(header) {
      return {
        sessionId: typeof header?.id === 'string' ? header.id : '',
        cwd: typeof header?.cwd === 'string' ? header.cwd : '',
        provider: null,
        model: null,
        sentTokens: 0,
        contextWindow: null,
        lastActivityTime: null,
      };
    },
    apply(state, event) {
      let next = state;
      const data = event?.data ?? {};
      const type = event?.type;
      if (type === 'request/header') {
        const header = data.header ?? {};
        const provider = header.config?.provider ?? header.provider ?? null;
        const model = header.config?.model ?? header.model ?? null;
        if (provider !== state.provider || model !== state.model) {
          next = { ...next, provider, model };
        }
      } else if (type === 'request/context') {
        const cw = Number.isFinite(data.contextWindow) ? data.contextWindow : null;
        if (cw !== state.contextWindow) next = { ...next, contextWindow: cw };
      } else if (type === 'assistant/message' || type === 'assistant/attempt') {
        const usage = data.usage;
        if (usage && typeof usage === 'object') {
          const pressure = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
          if (pressure !== state.sentTokens) next = { ...next, sentTokens: pressure };
        }
        if (Number.isFinite(event.time)) next = { ...next, lastActivityTime: event.time };
      } else if (type === 'user/message') {
        if (Number.isFinite(event.time)) next = { ...next, lastActivityTime: event.time };
      }
      return next;
    },
    wire: {
      viewSchema: guardViewSchema(),
      view(state) {
        const idleGapSec = state.lastActivityTime === null
          ? 0
          : Math.max(0, Math.floor((Date.now() - state.lastActivityTime) / 1000));

        const evaluation = engine.evaluateSession({
          provider: state.provider ?? undefined,
          model: state.model ?? undefined,
          sentTokens: state.sentTokens,
          idleGapSec,
          expectedRemainingPings: 1,
          tdsStats: recentTdsStats,
          ceilings,
        });

        const percent = evaluation.handoffTokens > 0
          ? Math.min(100, Math.round((100 * state.sentTokens) / evaluation.handoffTokens))
          : 0;

        const pickupPrompt = evaluation.status === 'ok'
          ? ''
          : engine.buildPickupPrompt(engine.buildHandoffCapsule({
              sessionId: state.sessionId,
              cwd: state.cwd,
              reason: evaluation.reason,
              summary: `Context reached ${state.sentTokens.toLocaleString()} tokens (handoff at ${evaluation.handoffTokens.toLocaleString()}).`,
              nextAction: 'Continue the user\u2019s request; retrieve tds handles on demand.',
              handles: recentHandles,
            }));

        return {
          status: evaluation.status,
          percent,
          sentTokens: state.sentTokens,
          handoffTokens: evaluation.handoffTokens,
          coldPingCostUsd: evaluation.coldPingCostUsd,
          freshPingCostUsd: evaluation.freshPingCostUsd,
          pickupPrompt,
        };
      },
    },
  };
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} config
 */
export function apply(ctx, config) {
  const cfg = parseConfig(config ?? {});

  // 1. Client-facing projection (pre-computed pressure + pickup prompt).
  const projectionRegistration = ctx.sessionProjections.register(guardProjectionDefinition());
  ctx.effect(() => () => { void projectionRegistration(); }, 'tds-context-guard: projection');

  // 2. Refresh tds handles + cost telemetry (initial + periodic).
  const refresh = async () => {
    try {
      recentHandles = await engine.readRecentTdsHandles({ tdsHome: cfg.tdsHome, limit: 8 });
    } catch {
      recentHandles = [];
    }
    try {
      recentTdsStats = await engine.readRecentTdsStats({ tdsHome: cfg.tdsHome });
    } catch {
      recentTdsStats = undefined;
    }
  };
  ctx.effect(() => {
    void refresh();
    const timer = setInterval(() => { void refresh(); }, cfg.refreshIntervalMs);
    return () => clearInterval(timer);
  }, 'tds-context-guard: telemetry');

  // 3. Action-card kind: host-side `spawn` handoff into a fresh session.
  //    `actionCards` is optional (profiles without `dsh-action-cards` skip it),
  //    so resolve it defensively and guard the whole registration.
  const cards = ctx.get?.('actionCards');
  if (cards) {
    const disposeKind = cards.register({
      action: 'tds-context-handoff',
      skill: 'tds-context-guard',
      invitation: 'Offer the user a one-click handoff into a fresh chat with a compact tds pickup prompt.',
      details: guardDetailsSchema(),
      verbs: { spawn: {} },
      act: async (agent, proposal, verb) => {
        if (verb !== 'spawn') return { status: 'refused', reason: 'unavailable' };
        const d = proposal.details ?? {};
        const capsule = engine.buildHandoffCapsule({
          sessionId: d.sessionId,
          cwd: d.cwd,
          reason: d.reason,
          summary: d.summary,
          nextAction: d.nextAction,
          handles: Array.isArray(d.handles) ? d.handles : [],
        });
        const pickupPrompt = engine.buildPickupPrompt(capsule);

        const created = await ctx.sessionController.create({
          ...(d.cwd ? { cwd: d.cwd } : {}),
          ...(d.agentPreset ? { agentPreset: d.agentPreset } : {}),
        });
        await ctx.sessionController.prompt(
          {
            requestId: randomUUID(),
            sessionId: created.sessionId,
            mode: 'queue',
            content: [{ type: 'text', text: pickupPrompt }],
          },
          AbortSignal.timeout(30000),
        );

        const decision = {
          callId: proposal.callId,
          action: proposal.action,
          phase: 'spawned',
          data: { sessionId: created.sessionId },
        };
        cards.record(agent, decision);
        return { status: 'settled', decision };
      },
    });
    ctx.effect(() => disposeKind, 'tds-context-guard: action kind');
  }

  return () => {};
}

/**
 * Host half of @connorbless1990/tds-output-compression.
 *
 * Injects a static output-compression contract as a byte-stable leading
 * instruction at a session's first step, so the model's output style is locked
 * for that session without churning the KV cache. The mode is locked per
 * session (`SessionModeLock`), so editing the plugin config mid-session never
 * rewrites an already-started session's prefix.
 *
 * No external imports: node built-ins + the local `contracts.js` module only,
 * so this bundle can be imported (and syntax-verified) without the DSH runtime
 * present. The `Config` below reproduces the native Schemastery protocol that
 * DSH's config inspector and loader require, so the plugin renders a real
 * dropdown + boolean toggle form (never `"unsupported"`).
 *
 * Verified against the installed DSH:
 * - `agent/pre-step` is a scope-filtered waterfall
 *   `(payload: { agent, messages: UserMessage[], turn, step, signal, modelSelection }, next) => Promise<PreStepDecision>`.
 *   A listener on the unscoped Host context observes every agent's events.
 * - `PreStepDecision` is `{ kind: 'enter', messages, startsRequestSeries? } | { kind: 'reject' }`;
 *   a rewrite must spread the decision and preserve `startsRequestSeries`.
 * - `decision.messages` are the step's admitted user-role messages, appended as
 *   `user/message` in the loop. Prepending a marked message therefore becomes a
 *   stable leading instruction, durable across the session.
 * - A subagent is detected by `agent.session.header.origin === 'subagent'`.
 * - `agent.id` is the durable `SessionId`.
 */

import {
  SessionModeLock,
  injectStaticSystemContract,
  resolveContractForAgent,
} from './contracts.js';

export const name = 'tds-output-compression';

const MODES = ['off', 'demystify-lite', 'caveman', 'two-tier'];
const DEFAULT_MODE = 'demystify-lite';
const DEFAULT_GUARD = true;

// ---------------------------------------------------------------------------
// Native Schemastery-compatible Config
// ---------------------------------------------------------------------------
// DSH's `isNativeConfigSchema` accepts a Config whose
//   `Symbol.for('schemastery') === true`, `typeof type === 'string'`, and
//   `meta` is an object. The config projector then reads `type`/`meta`/`dict`/
//   `list`/`value` to render the form, and activation validates through the
//   Standard Schema V1 `~standard.validate`. We reproduce that exact protocol
//   without importing @deepseek-ai/schemastery so the bundle stays dependency-free.
const kSchema = Symbol.for('schemastery');

function node(type, fields = {}) {
  return {
    [kSchema]: true,
    type,
    meta: fields.meta ?? {},
    ...(fields.dict === undefined ? {} : { dict: fields.dict }),
    ...(fields.list === undefined ? {} : { list: fields.list }),
    ...(fields.value === undefined ? {} : { value: fields.value }),
  };
}

function fail(message, path = []) {
  const error = new Error(message);
  error.path = path;
  throw error;
}

/** Normalize + validate the raw config object (with defaults filled). */
function validateConfig(value) {
  const input = value ?? {};
  if (typeof input !== 'object' || Array.isArray(input)) {
    fail('expected an object', []);
  }
  const out = {};
  if (input.mode === undefined || input.mode === null) {
    out.mode = DEFAULT_MODE;
  } else if (MODES.includes(input.mode)) {
    out.mode = input.mode;
  } else {
    fail(`expected one of ${MODES.join(' | ')} but got ${JSON.stringify(input.mode)}`, ['mode']);
  }
  if (input.tdsHandleGuard === undefined || input.tdsHandleGuard === null) {
    out.tdsHandleGuard = DEFAULT_GUARD;
  } else if (typeof input.tdsHandleGuard === 'boolean') {
    out.tdsHandleGuard = input.tdsHandleGuard;
  } else {
    fail(`expected a boolean but got ${JSON.stringify(input.tdsHandleGuard)}`, ['tdsHandleGuard']);
  }
  return out;
}

/** Persist-side `simplify`: strip fields equal to their defaults. */
function simplifyConfig(value) {
  if (value === null || value === undefined || typeof value !== 'object') return null;
  const out = {};
  if (value.mode !== undefined && value.mode !== DEFAULT_MODE) out.mode = value.mode;
  if (value.tdsHandleGuard !== undefined && value.tdsHandleGuard !== DEFAULT_GUARD) out.tdsHandleGuard = value.tdsHandleGuard;
  return Object.keys(out).length === 0 ? null : out;
}

function buildConfig() {
  const root = node('object', {
    meta: { default: {} },
    dict: {
      mode: node('union', {
        meta: { default: DEFAULT_MODE, description: 'Output compression mode.' },
        list: MODES.map((m) => node('const', { value: m })),
      }),
      tdsHandleGuard: node('boolean', {
        meta: { default: DEFAULT_GUARD, description: 'Tell the model to pass tds handles through verbatim.' },
      }),
    },
  });
  return Object.assign(
    function config(value) { return validateConfig(value); },
    root,
    {
      '~standard': {
        version: 1,
        vendor: 'schemastery',
        validate(value) {
          try {
            return { value: validateConfig(value) };
          } catch (error) {
            return { issues: [{ message: error.message, path: error.path ?? [] }] };
          }
        },
      },
      simplify: simplifyConfig,
    },
  );
}

export const Config = buildConfig();

// ---------------------------------------------------------------------------
// Session-scoped injection bookkeeping (module-level so it survives plugin
// restarts triggered by a config edit within the same process).
// ---------------------------------------------------------------------------

/** Shared first-writer-wins mode lock. */
const sessionModeLock = new SessionModeLock();

/** Session ids whose contract has already been injected this process. */
const injectedSessions = new Set();

/** Coarse subagent classification, per the durable Session header. */
function isSubagent(agent) {
  return agent?.session?.header?.origin === 'subagent';
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} config - resolved plugin config (defaults already applied)
 */
export function apply(ctx, config) {
  const mode = config?.mode ?? DEFAULT_MODE;
  const tdsHandleGuard = config?.tdsHandleGuard ?? DEFAULT_GUARD;

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    if (decision.kind !== 'enter') return decision;

    const sessionId = payload.agent.id;
    // Lock the mode for this session (first writer wins), then resolve.
    const lockedMode = sessionModeLock.lock(sessionId, mode);
    const contract = resolveContractForAgent({
      mode: lockedMode,
      isSubagent: isSubagent(payload.agent),
      tdsHandleGuard,
    });
    if (contract === null) return decision;

    // Inject exactly once, at the session's first admitted step. `turn === 1`
    // distinguishes a brand-new session from a resumed one (turn numbers are
    // durable and do not reset); the Set guards multi-step first turns and
    // config edits within the same process.
    if (payload.turn !== 1 || injectedSessions.has(sessionId)) return decision;
    injectedSessions.add(sessionId);

    const messages = injectStaticSystemContract(decision.messages, contract);
    if (messages === decision.messages) return decision;
    return { ...decision, messages };
  });
}

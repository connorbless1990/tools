import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CONTRACT_MARKER,
  TIER1_CAVEMAN_CONTRACT,
  TIER2_DEMYSTIFY_LITE_CONTRACT,
  TDS_HANDLE_GUARD_CLAUSE,
  SessionModeLock,
  resolveContractForAgent,
  injectStaticSystemContract,
  buildContractBlock,
  messageHasMarker,
} from '../contracts.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const userMessage = (text, id = `m-${Math.random()}`) => ({
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: 'user' },
  id,
});

const textOf = (message) => message.content.map((b) => b.text).join('\n');

// ---------------------------------------------------------------------------
// Contract resolution — all four modes, root vs subagent
// ---------------------------------------------------------------------------

test('off → null for both root and subagent', () => {
  assert.equal(resolveContractForAgent({ mode: 'off' }), null);
  assert.equal(resolveContractForAgent({ mode: 'off', isSubagent: true }), null);
  assert.equal(resolveContractForAgent({ mode: 'off', tdsHandleGuard: true }), null);
});

test('demystify-lite → Tier-2 for both root and subagent', () => {
  const root = resolveContractForAgent({ mode: 'demystify-lite' });
  const sub = resolveContractForAgent({ mode: 'demystify-lite', isSubagent: true });
  assert.equal(root, TIER2_DEMYSTIFY_LITE_CONTRACT);
  assert.equal(sub, TIER2_DEMYSTIFY_LITE_CONTRACT);
  assert.ok(!root.includes(TIER1_CAVEMAN_CONTRACT));
});

test('caveman → Tier-1 for both root and subagent', () => {
  const root = resolveContractForAgent({ mode: 'caveman' });
  const sub = resolveContractForAgent({ mode: 'caveman', isSubagent: true });
  assert.equal(root, TIER1_CAVEMAN_CONTRACT);
  assert.equal(sub, TIER1_CAVEMAN_CONTRACT);
});

test('two-tier → root gets Tier-2, subagent gets Tier-1', () => {
  assert.equal(resolveContractForAgent({ mode: 'two-tier' }), TIER2_DEMYSTIFY_LITE_CONTRACT);
  assert.equal(resolveContractForAgent({ mode: 'two-tier', isSubagent: true }), TIER1_CAVEMAN_CONTRACT);
});

test('unknown mode is treated as off (defensive null)', () => {
  assert.equal(resolveContractForAgent({ mode: 'banana' }), null);
  assert.equal(resolveContractForAgent({ mode: undefined }), null);
  assert.equal(resolveContractForAgent({}), null);
});

// ---------------------------------------------------------------------------
// SessionModeLock — KV-cache stability across mid-session config changes
// ---------------------------------------------------------------------------

test('SessionModeLock is first-writer-wins: changing config mid-session keeps the locked mode', () => {
  const lock = new SessionModeLock();

  // Session starts in caveman mode.
  assert.equal(lock.lock('sess-1', 'caveman'), 'caveman');
  assert.equal(lock.get('sess-1'), 'caveman');
  assert.equal(lock.size, 1);

  // User edits config to demystify-lite mid-session → the locked session's
  // mode must NOT change (its contract, and thus its KV-cache prefix, stays put).
  assert.equal(lock.lock('sess-1', 'demystify-lite'), 'caveman');
  assert.equal(lock.get('sess-1'), 'caveman');
  assert.equal(lock.size, 1);

  // A different session still locks its own mode independently.
  assert.equal(lock.lock('sess-2', 'two-tier'), 'two-tier');
  assert.equal(lock.get('sess-2'), 'two-tier');
  assert.equal(lock.size, 2);
});

test('SessionModeLock: locked contract text is stable across config edits', () => {
  const lock = new SessionModeLock();
  const locked = lock.lock('sess-1', 'caveman');
  const later = lock.lock('sess-1', 'demystify-lite'); // config edit
  assert.equal(later, locked);
  assert.equal(resolveContractForAgent({ mode: later }), TIER1_CAVEMAN_CONTRACT);
  assert.equal(resolveContractForAgent({ mode: locked }), TIER1_CAVEMAN_CONTRACT);
});

test('SessionModeLock reset/clear/has bookkeeping', () => {
  const lock = new SessionModeLock();
  lock.lock('a', 'caveman');
  assert.equal(lock.has('a'), true);
  assert.equal(lock.reset('a'), true);
  assert.equal(lock.has('a'), false);
  lock.lock('b', 'off');
  lock.clear();
  assert.equal(lock.size, 0);
});

// ---------------------------------------------------------------------------
// injectStaticSystemContract — idempotency + prefix stability
// ---------------------------------------------------------------------------

test('injectStaticSystemContract prepends a marked block once and does not mutate input', () => {
  const original = [userMessage('hello'), userMessage('world')];
  const before = JSON.stringify(original);
  const out = injectStaticSystemContract(original, TIER1_CAVEMAN_CONTRACT);

  assert.equal(out.length, original.length + 1);
  assert.ok(textOf(out[0]).includes(`[${CONTRACT_MARKER}]`));
  assert.ok(textOf(out[0]).includes(TIER1_CAVEMAN_CONTRACT));
  // Original array untouched (pure, prefix-stable).
  assert.equal(original.length, 2);
  assert.equal(JSON.stringify(original), before);
  // Original messages retained in order after the prefix.
  assert.equal(out[1], original[0]);
  assert.equal(out[2], original[1]);
});

test('injectStaticSystemContract is idempotent: calling twice does not duplicate the block', () => {
  const once = injectStaticSystemContract([userMessage('hello')], TIER2_DEMYSTIFY_LITE_CONTRACT);
  const twice = injectStaticSystemContract(once, TIER2_DEMYSTIFY_LITE_CONTRACT);
  assert.equal(twice, once); // same array reference, nothing injected again
  assert.equal(twice.length, 2);
  const marked = twice.filter((m) => messageHasMarker(m));
  assert.equal(marked.length, 1);
});

test('injectStaticSystemContract skips null/empty contract and non-array input', () => {
  const msgs = [userMessage('x')];
  assert.equal(injectStaticSystemContract(msgs, null), msgs);
  assert.equal(injectStaticSystemContract(msgs, ''), msgs);
  assert.equal(injectStaticSystemContract(null, TIER1_CAVEMAN_CONTRACT), null);
  assert.equal(injectStaticSystemContract('nope', TIER1_CAVEMAN_CONTRACT), 'nope');
});

test('injectStaticSystemContract detects the marker across any text block in a message', () => {
  const block = buildContractBlock(TIER1_CAVEMAN_CONTRACT);
  assert.equal(messageHasMarker(userMessage(block)), true);
  assert.equal(messageHasMarker(userMessage('no marker here')), false);
  assert.equal(messageHasMarker({ content: [] }), false);
  assert.equal(messageHasMarker(null), false);
});

// ---------------------------------------------------------------------------
// tdsHandleGuard on/off toggle
// ---------------------------------------------------------------------------

test('tdsHandleGuard on appends the clause; off does not', () => {
  const off = resolveContractForAgent({ mode: 'caveman', tdsHandleGuard: false });
  const on = resolveContractForAgent({ mode: 'caveman', tdsHandleGuard: true });
  assert.equal(off, TIER1_CAVEMAN_CONTRACT);
  assert.ok(!off.includes(TDS_HANDLE_GUARD_CLAUSE));
  assert.ok(on.includes(TDS_HANDLE_GUARD_CLAUSE));
  assert.ok(on.startsWith(TIER1_CAVEMAN_CONTRACT));
  assert.notEqual(on, off);
});

test('tdsHandleGuard clause mentions both handle forms verbatim', () => {
  assert.ok(TDS_HANDLE_GUARD_CLAUSE.includes('[tds:compressed <hash>]'));
  assert.ok(TDS_HANDLE_GUARD_CLAUSE.includes('[tds:aged <hash>]'));
});

// ---------------------------------------------------------------------------
// Contracts are static, non-empty, and carry the required signals
// ---------------------------------------------------------------------------

test('Tier-1 carries verbatim/telegraphic/handoff signals; Tier-2 carries fact guard', () => {
  assert.ok(TIER1_CAVEMAN_CONTRACT.includes('file:line'));
  assert.ok(TIER1_CAVEMAN_CONTRACT.includes('WHO'));
  assert.ok(TIER1_CAVEMAN_CONTRACT.includes('zero filler') || TIER1_CAVEMAN_CONTRACT.includes('filler'));
  assert.ok(TIER2_DEMYSTIFY_LITE_CONTRACT.includes('whole-territory map'));
  assert.ok(TIER2_DEMYSTIFY_LITE_CONTRACT.includes('Fact-Completeness Guard'));
  assert.ok(TIER2_DEMYSTIFY_LITE_CONTRACT.includes('Chiastic'));
});

// ---------------------------------------------------------------------------
// index.js — valid exports + native Config schema
// ---------------------------------------------------------------------------

test('index.js is syntactically valid and exports a valid Host plugin', async () => {
  const indexPath = path.join(HERE, '..', 'index.js');
  execFileSync(process.execPath, ['--check', indexPath], { stdio: 'pipe' });

  const mod = await import('../index.js');
  assert.equal(mod.name, 'tds-output-compression');
  assert.equal(typeof mod.apply, 'function');
  assert.ok(mod.Config, 'Config must be exported');
});

test('Config is a native Schemastery schema (renders a form, never "unsupported")', async () => {
  const { Config } = await import('../index.js');

  // `isNativeConfigSchema` requirements.
  assert.equal(Config[Symbol.for('schemastery')], true);
  assert.equal(Config.type, 'object');
  assert.equal(typeof Config.meta, 'object');

  // Projector-readable shape: object with a union (dropdown) + boolean toggle.
  const mode = Config.dict.mode;
  const guard = Config.dict.tdsHandleGuard;
  assert.equal(mode.type, 'union');
  assert.deepEqual(mode.list.map((n) => n.value), ['off', 'demystify-lite', 'caveman', 'two-tier']);
  assert.ok(mode.list.every((n) => n.type === 'const'));
  assert.equal(guard.type, 'boolean');
  assert.equal(guard.meta.default, true);
  assert.equal(mode.meta.default, 'demystify-lite');
});

test('Config validates defaults, accepts valid values, and rejects invalid ones', async () => {
  const { Config } = await import('../index.js');

  const empty = Config['~standard'].validate({});
  assert.deepEqual(empty.value, { mode: 'demystify-lite', tdsHandleGuard: true });
  assert.equal(empty.issues, undefined);

  const explicit = Config['~standard'].validate({ mode: 'caveman', tdsHandleGuard: false });
  assert.deepEqual(explicit.value, { mode: 'caveman', tdsHandleGuard: false });

  const badMode = Config['~standard'].validate({ mode: 'banana' });
  assert.ok(Array.isArray(badMode.issues) && badMode.issues.length > 0);
  assert.deepEqual(badMode.issues[0].path, ['mode']);

  const badGuard = Config['~standard'].validate({ tdsHandleGuard: 'yes' });
  assert.ok(Array.isArray(badGuard.issues) && badGuard.issues.length > 0);
  assert.deepEqual(badGuard.issues[0].path, ['tdsHandleGuard']);

  // Config is also callable (validates + normalizes directly).
  assert.deepEqual(Config({ mode: 'two-tier' }), { mode: 'two-tier', tdsHandleGuard: true });
});

test('cordis.patch.yml and locale/en.json are present and well-formed', () => {
  const patch = readFileSync(path.join(HERE, '..', 'cordis.patch.yml'), 'utf8');
  assert.ok(patch.includes("id: tds-output-compression"));
  assert.ok(patch.includes("name: '@connorbless1990/tds-output-compression'"));
  assert.ok(patch.includes('mode: demystify-lite'));
  assert.ok(patch.includes('tdsHandleGuard: true'));

  const locale = JSON.parse(readFileSync(path.join(HERE, '..', 'locale', 'en.json'), 'utf8'));
  assert.ok(locale.meta.title);
  assert.ok(locale.meta.description);
});

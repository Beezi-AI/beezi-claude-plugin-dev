import fs from 'fs';
import path from 'path';
import { computeDelta as _computeDelta } from './delta.mjs';
import { linkedRecipients } from './sessions.mjs';
import { listAccounts as _listAccounts } from './accounts.mjs';
import { beeziHome, stateDir } from './paths.mjs';
import { git } from './git.mjs';
import { rememberClaudeCodeVersion } from './telemetry.mjs';
import { isApiKeyBillingEvidence } from './billing.mjs';
import {
  readBillingConfig,
  writeBillingConfig,
  resolveBilling,
  recordApiKeyEvidence,
} from './billing-config.mjs';
import { resolveSessionName } from './session-name.mjs';
import { readJson, writeJsonSecure } from './fs-store.mjs';
import { createTranscriptMemo } from './transcript-memo.mjs';
import { readTranscriptFrom, transcriptAnchor } from './transcript-reader.mjs';
import { createRepoResolver, emitAllSegments } from './checkpoint-segments.mjs';
import { buildErrorPayload, writeOutboxItems } from './checkpoint-outbox.mjs';
import { allowsLiveFor, isTenantDark, readTrackingState } from './tracking.mjs';
import { readUsageUtilization as _readUsageUtilization } from './usage-utilization.mjs';
import { readClaudeAccount as _readClaudeAccount } from './claude-account.mjs';
import { buildIdentityStamp, recordOwnsIdentity } from './identity-stamp.mjs';
import { hasOauthTokenIdentity } from './oauth-identity.mjs';
import { oauthTokenEnvWithOsProbe } from './claude-settings-env.mjs';
import { readSessionWorkspace, resolveTargets, isMultiTenant } from './workspace.mjs';
import { enqueue, enqueueHeld } from './workspace-queue.mjs';
import { bindSessionRoutes, usesRules } from './workspace-rules.mjs';
import { privateKinds, markPrivate } from './anonymization.mjs';
import {
  acquireOwnedLock as _acquireOwnedLock,
  checkpointLockName,
  CHECKPOINT_LOCK_STALE_MS,
  CHECKPOINT_LOCK_WAIT_MS,
} from './single-instance-lock.mjs';

import { maybeSpawnUploadWorker } from './upload-trigger.mjs';

export { checkpointLockName, CHECKPOINT_LOCK_STALE_MS, CHECKPOINT_LOCK_WAIT_MS };

const LOCK_POLL_MS = 250;

function loadState(id) {
  return readJson(path.join(stateDir(), `${id}.json`), {
    cursor: 0,
    sentSessionName: null,
    anchor: null,
  });
}

function saveState(id, state) {
  writeJsonSecure(path.join(stateDir(), `${id}.json`), state);
}

// `emitTimeline: 'cadence'` (Stop): deriving the timeline reads and walks the whole transcript, which
// on a long session costs far more than the segment delta. A Stop computes it when it never has,
// when the last one is older than TIMELINE_MIN_INTERVAL_MS, or when the transcript is small enough
// that the whole read is cheap anyway. `emitTimeline: true` (SessionEnd, StopFailure) always does.
export const TIMELINE_MIN_INTERVAL_MS = 5 * 60 * 1000;
export const TIMELINE_ALWAYS_BYTES = 8 * 1024 * 1024;

function cadenceTimelineDue(state, transcriptPath, nowMs, alwaysBytes) {
  const last = state.timelineAt;
  // A clock that moved backwards must not hold the timeline back until it catches up.
  if (typeof last !== 'number' || nowMs < last || nowMs - last >= TIMELINE_MIN_INTERVAL_MS) return true;
  try {
    return fs.statSync(transcriptPath).size < alwaysBytes;
  } catch {
    return true; // unknown size: behave as before
  }
}

function sameAnchor(a, b) {
  return a != null && b != null && a.offset === b.offset && a.line === b.line
    && a.headHash === b.headHash && a.headBytes === b.headBytes && a.size === b.size;
}

// One byte: whether the transcript's last line is terminated. False on any error or an empty file.
function endsWithNewline(transcriptPath) {
  let fd = null;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    const size = fs.fstatSync(fd).size;
    if (size === 0) return false;
    const last = Buffer.alloc(1);
    return fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] === 0x0a;
  } catch {
    return false;
  } finally {
    if (fd != null) {
      try { fs.closeSync(fd); } catch { /* best-effort */ }
    }
  }
}

// The identity half of a stamp — which account a payload belongs to. Kept per session in its state
// file so the session's later reports, and any backfill/sync of its transcript, name the
// subscription it STARTED on rather than whichever login is current when they run.
const IDENTITY_KEYS = [
  'account_uuid', 'account_email', 'account_org_uuid', 'account_org_name',
  'oauth_key_prefix', 'oauth_key_last4', 'oauth_key_length',
];

function pickIdentity(source, keys) {
  const out = {};
  if (source == null || typeof source !== 'object') return out;
  for (const key of keys) {
    if (source[key] != null) out[key] = source[key];
  }
  return out;
}

function namesAccount(identity) {
  return identity.account_uuid != null || identity.account_email != null || identity.oauth_key_prefix != null;
}

// Fills only what the recorded identity lacks, and only from the SAME account: a live stamp that
// names a different uuid or email is a login switch, which must not move the session.
function completeIdentity(recorded, live) {
  const sameUuid = recorded.account_uuid == null || live.account_uuid == null
    || recorded.account_uuid === live.account_uuid;
  const sameEmail = recorded.account_email == null || live.account_email == null
    || recorded.account_email === live.account_email;
  if (!sameUuid || !sameEmail) return recorded;
  // An org that changed under the same login is exactly the switch this guards against.
  if (recorded.account_org_uuid != null && live.account_org_uuid != null
    && recorded.account_org_uuid !== live.account_org_uuid) return recorded;
  const merged = Object.assign({}, recorded);
  for (const key of IDENTITY_KEYS) {
    if (merged[key] == null && live[key] != null) merged[key] = live[key];
  }
  return merged;
}

// Which identity this checkpoint stamps for the session:
//   - one recorded for it (a live run saved it) — always, live or audit; a live run may only
//     complete it from the same account;
//   - live, nothing recorded: the live login, which becomes the record;
//   - audit (backfill/sync), nothing recorded: the identity the last live payload carried (the
//     rename anchor, which pre-identity plugin versions left behind), else — a transcript the
//     plugin never saw live — the CURRENT login, organization included: the account the user is
//     backfilling or syncing from. The server links a session to its subscription once, so that
//     first attribution is the one that stays.
export function resolveSessionIdentity(state, liveStamp, audit) {
  const live = pickIdentity(liveStamp, IDENTITY_KEYS);
  const recorded = pickIdentity(state == null ? null : state.identity, IDENTITY_KEYS);
  if (namesAccount(recorded)) {
    const identity = audit ? recorded : completeIdentity(recorded, live);
    const changed = IDENTITY_KEYS.some((key) => identity[key] !== recorded[key]);
    return { identity, record: changed ? identity : null };
  }
  if (!audit) return { identity: live, record: namesAccount(live) ? live : null };
  const anchored = pickIdentity(state == null ? null : state.anchor, IDENTITY_KEYS);
  if (namesAccount(anchored)) return { identity: anchored, record: null };
  return { identity: live, record: null };
}

// `deps` holds substitutable implementations (test seams); `options` holds caller-driven execution
// modes. Keeping them separate stops a behavior flag from masquerading as an injectable.
// Returns { enqueued, outboxed, sessionErrors } plus either `skipped` ({ noRemote, emitFailed,
// deltaFailed }, or { locked: true }; `lockLost: true` when a save found the lock taken over) or
// `gated: true` with an optional `reason` ('no-targets' | 'no-targets-or-dark'). Neither is set
// when there is no linked recipient. `outboxed` is the number of outbox items written;
// sessionErrors is populated only under `mode: 'import'`.
// `options.sessions` overrides the linked-account lookup.
//
// Two modes. A hook (default) takes { emitTimeline?, lockWaitMs? }. The bulk import (/beezi:import)
// drives this same function per past session with `mode: 'import'` plus { sessions, sink,
// startCursor? }, which means: no session lock, no state or billing-config writes, API errors
// collected into sessionErrors, the live-tracking gate skipped, no uploader spawn, no timeline,
// and the payloads go to `sink` instead of the disk queue.
//
// `startCursor` (/beezi:sync) replaces the whole locally-tracked read position with the server's
// own coverage: the cursor, the byte anchor (readWindow) and the covered intervals, agent
// cursors and agent file stats (agentFiles) (lib/checkpoint-segments.mjs).
//
// A hook reads no credential and makes no network call: recipients are the linked account rows
// (through accountRecipient, so no token and never the row's web-side tenantId), reports go to the
// queue, and the API errors, the timeline and the usage snapshot go to the outbox (lib/outbox.mjs).
// The detached background uploader sends both; it is spawned unless the run is an import.

// One checkpoint per session at a time: an async PostToolUse checkpoint can still be running when
// Stop or SessionEnd starts, and two runs from the same cursor would both enqueue the same window
// and race on the state file. `options.lockWaitMs` (default 0) is how long to wait for the
// session's lock; a run that does not get it returns `skipped.locked` without reading or writing
// state. The import run (`mode: 'import'`) skips the lock: it already holds `session-audit`.
export async function runCheckpoint(input, deps = {}, options = {}) {
  const gate = sessionLockGate(input.session_id, deps, options);
  try {
    return await checkpointBody(input, deps, options, gate);
  } finally {
    gate.release();
  }
}

// take() before the state is read; owned() before every state write (also the heartbeat);
// release() is idempotent and never removes a lock another run took over.
function sessionLockGate(sessionId, deps, options) {
  const acquire = deps.acquireOwnedLock == null ? _acquireOwnedLock : deps.acquireOwnedLock;
  const name = checkpointLockName(sessionId);
  let lock = null;
  return {
    async take() {
      if (options.mode === 'import') return true;
      // The lock dir sits in BEEZI_HOME itself; on a fresh machine that may not exist yet.
      try { fs.mkdirSync(beeziHome(), { recursive: true }); } catch { /* acquire reports it */ }
      const waitMs = options.lockWaitMs == null ? 0 : options.lockWaitMs;
      const deadline = Date.now() + waitMs;
      for (;;) {
        lock = acquire(name, { staleMs: CHECKPOINT_LOCK_STALE_MS });
        if (lock != null) return true;
        const left = deadline - Date.now();
        if (left <= 0) return false;
        await new Promise((resolve) => setTimeout(resolve, Math.min(LOCK_POLL_MS, left)));
      }
    },
    // False once the lock was broken as stale and someone else holds it: that run owns the state now.
    owned() {
      return lock == null ? true : lock.refresh();
    },
    release() {
      if (lock == null) return;
      const held = lock;
      lock = null;
      held.release();
    },
  };
}

async function resolveRecipients(options, deps) {
  if (options.sessions != null) return options.sessions;
  const listAccounts = deps.listAccounts == null ? _listAccounts : deps.listAccounts;
  // No credential read: every linked account row becomes a tokenless recipient. The row's own
  // tenantId is the web-side tenant; accountRecipient drops it (tenantId: null).
  let rows = [];
  try { rows = await listAccounts(deps); } catch { rows = []; }
  return linkedRecipients(rows);
}

function planTargets(recipients, { sessionId, cwd, options }) {
  // One read per checkpoint; a tenant set on caller-supplied sessions (sync --tenant) wins. Account
  // rows carry the web-side tenantId, which must never be followed.
  let workspaceState = null;
  try { workspaceState = readSessionWorkspace(sessionId); } catch { /* best-effort */ }
  // A live session whose SessionStart saw no multi-workspace account (a login mid-session) is bound from here, so a rule or flush can find it.
  if (workspaceState == null && options.sessions == null && recipients.some(usesRules)) {
    try { workspaceState = bindSessionRoutes(sessionId, cwd || process.cwd(), recipients); } catch { /* best-effort */ }
  }
  const skipGate = options.mode === 'import';
  // Why accounts were left with nothing to send: a Don't track rule or New folders Don't send (policy), or tracking off (dark).
  let policyGated = false;
  let darkGated = false;
  // Per account: live targets (dark ones dropped) plus every workspace held until a rule answers.
  const plans = recipients.map((s) => {
    const tracking = readTrackingState(s.key);
    const multi = isMultiTenant(s);
    if (options.sessions != null && typeof s.tenantId === 'string' && s.tenantId !== '') {
      return { session: s, multi, targets: skipGate || allowsLiveFor(s, tracking) ? [s.tenantId] : [], hold: [] };
    }
    const r = resolveTargets(s, workspaceState);
    const targets = skipGate ? r.targets : r.targets.filter((t) => allowsLiveFor({ ...s, tenantId: t }, tracking));
    const hold = r.pendingAsk ? r.askTenants.filter((t) => !isTenantDark(tracking, t)) : [];
    if (targets.length === 0 && hold.length === 0) {
      if ((r.source === 'rule' || r.source === 'none') && r.targets.length === 0 && !r.pendingAsk) policyGated = true;
      else darkGated = true;
    }
    return { session: s, multi, targets, hold };
  }).filter((p) => p.targets.length > 0 || p.hold.length > 0);
  if (plans.length === 0) {
    if (policyGated && darkGated) return { gated: true, reason: 'no-targets-or-dark' };
    return policyGated ? { gated: true, reason: 'no-targets' } : { gated: true };
  }
  // One clone per target; `senders` keeps tokenless ones, so the timeline waits for them and the snapshot item names them.
  const senders = [];
  for (const p of plans) for (const t of p.targets) senders.push({ ...p.session, tenantId: t });
  const kindMap = privateKinds(plans);
  return { plans, senders, kindMap };
}

// Throws when the delta does; `anchoredWhole` is set only by a whole-file anchored read.
function readWindow(input, state, { cursor, startCursor, timelineDue, importMode, repoRootOf, branchOf, computeDelta }, deps, transcriptMemo) {
  const { transcript_path, cwd } = input;
  let anchoredWhole = null;
  // Byte-anchored resume. `state.scan` is where the last anchored read of the main transcript
  // stopped; when it sits at the cursor and nothing in this run needs the whole file, only the
  // bytes after it are read. A rewritten, truncated or replaced transcript fails the anchor's
  // validation (null) and the run falls back to a whole-file read — never a garbled window.
  let anchoredView = null;
  if (!timelineDue && !importMode && startCursor == null && state.scan != null && state.scan.line === state.cursor) {
    try { anchoredView = readTranscriptFrom(transcript_path, state.scan); } catch { anchoredView = null; }
  }
  // The whole-file read, anchored too when that cannot change what the delta sees: with the last
  // line terminated, the anchored and the plain read agree line for line, and the anchored one
  // also yields the next scan without reading the file again. An unterminated last line (a line
  // being written, or a test fixture) is counted only by the plain read, so that case keeps it.
  // An injected memo is shared with the caller (StopFailure's error report, the audit run's
  // timeline), so it is always the one that reads.
  if (anchoredView == null && deps.transcriptMemo == null && endsWithNewline(transcript_path)) {
    try {
      anchoredWhole = readTranscriptFrom(transcript_path, transcriptAnchor(transcript_path, 0, 0));
    } catch { anchoredWhole = null; }
    anchoredView = anchoredWhole;
  }
  const delta = computeDelta(transcript_path, cursor, {
    cwd,
    repoRootOf,
    branchAt: branchOf,
    readRecords: anchoredView == null ? transcriptMemo.main : () => anchoredView,
  });
  return { delta, anchoredView, anchoredWhole };
}

function stampFor(state, apiErrorEvents, { importMode }, deps) {
  // Billing is resolved HERE, after the delta, not before it: a credit-balance error in this
  // window is proof the session bills an API key, and that proof has to be in hand before the
  // segments it belongs to are stamped. Persisted so later sessions resolve correctly too —
  // the switch that produced it is invisible to process.env.
  //
  // Historical transcripts must not rewrite this machine's CURRENT billing state: an API-key
  // error from months ago is not evidence about today, and stamping it would flip the live
  // billing source for the next 24h. Import mode is the audit run.
  let billingConfig = readBillingConfig();
  if (!importMode && isApiKeyBillingEvidence(apiErrorEvents)) {
    const recorded = recordApiKeyEvidence(billingConfig);
    if (recorded) {
      try { writeBillingConfig(recorded); } catch { /* best-effort */ }
      billingConfig = recorded;
    }
  }
  // Resolved HERE, above resolveBilling, and used for the identity stamp below too: both readings
  // must come from ONE env. resolveBilling's `env` parameter defaults to oauthTokenEnv(process.env),
  // so omitting it silently computed a SECOND, un-probed env — the source could then disagree with
  // the fingerprint stamped ten lines further down. Passing it explicitly closes that.
  //
  // Why the probing variant: Claude Code 2.1.251 deletes CLAUDE_CODE_OAUTH_TOKEN from every child
  // environment it builds, so a hook never inherits it however the user set it — process.env alone
  // cannot answer here. The chain is process.env → user settings file → the claude process's
  // launch env → OS persistent environment (registry / launchctl).
  //
  // WHAT THIS COSTS, HONESTLY. This is the PostToolUse-Bash hook: a FRESH PROCESS on every Bash
  // tool call. os-env-token's cache is per process, so it amortizes nothing across calls — the
  // price below is paid once per Bash command, not once per session.
  //
  // Measured on Windows 11 after os-env-token learned to tell "reg ran and found nothing"
  // (authoritative — no PowerShell) from "reg could not execute" (fall back):
  //   token present in User scope, one `reg query` hit ......... 38ms median (34.8-46.0, n=8)
  //   no token set, two `reg query` misses, no PowerShell ............... ~56ms
  //   PowerShell fallback, only when reg cannot execute at all .......... ~261ms
  // (the previous no-token behaviour, which always spawned PowerShell, was ~316ms). Windows has no
  // claude-process tier. macOS reads the claude process with one `ps` (cached per process), then
  // one ~10ms `launchctl getenv`; Linux reads /proc/<CLAUDE_PID>/environ once and spawns nothing.
  //
  // The 38ms is the figure to trust for this call site: it was taken at the ENTRYPOINT, spawning
  // `node scripts/checkpoint.mjs` end to end (822ms with the probe firing vs 783ms with a token
  // pre-set in process.env so it is skipped). That the entrypoint delta matches ONE isolated probe
  // is also the evidence that the module-level cache holds here — no call site double-probes.
  //
  // And it is only paid when the two cheap tiers came up empty, so a machine whose token is
  // exported or sits in settings.json never probes.
  //
  // That is accepted, with eyes open, as the price of a correct identity stamp: this is the path
  // the fingerprint has to reach, and a setup-token machine that skips it reports usage no account
  // can be resolved for. The alternative — SessionStart probing once and persisting the
  // fingerprint under BEEZI_HOME for the hook to read — was considered and DEFERRED: it adds a
  // cache that can outlive a rotated token and go quietly wrong, which is a worse failure than
  // milliseconds. Do not build it here without deciding how it is invalidated.
  //
  // An INJECTED deps.env is trusted verbatim — it describes a machine under test, and a
  // developer's own settings file (or registry) must not leak into it.
  // Only the probe seams are forwarded, never the whole deps bag: os-env-token turns its own cache
  // off when it sees an injected env/platform/run, and checkpoint's deps carry neither meaning.
  const env = deps.env == null
    ? oauthTokenEnvWithOsProbe(process.env, {
      osEnvOauthToken: deps.osEnvOauthToken,
      processEnvOauthToken: deps.processEnvOauthToken,
    })
    : deps.env;
  const billingFields = resolveBilling(billingConfig, env);

  // Subscription-usage stamp: account-level utilization correlated onto every payload of this
  // checkpoint. Keys are omitted (not null) when unknown. usage_account_uuid is the reading's own
  // account — after a switch it names the previous account until the next reading, which is
  // the truth about whose numbers these are; account_uuid is who is logged in NOW.
  //
  // Under a key the reading is treated as absent: readings are never taken under one, so a saved
  // reading belongs to some other account on the same ~/.claude.
  const keyInForce = hasOauthTokenIdentity(env) || recordOwnsIdentity(billingConfig);
  const readUtilization = deps.readUsageUtilization == null ? _readUsageUtilization : deps.readUsageUtilization;
  const readAccount = deps.readClaudeAccount == null ? _readClaudeAccount : deps.readClaudeAccount;
  let utilization = null;
  if (!keyInForce) {
    try { utilization = readUtilization(); } catch { utilization = null; }
  }
  let claudeAccount = null;
  try { claudeAccount = readAccount(); } catch { claudeAccount = null; }
  // Identity stamp: which vendor account this session runs under, in every shape it can prove —
  // the uuid and its organization (one login can hold several subscriptions), the email, and the
  // setup-token fingerprint for CI machines that expose nothing else. The live login outranks the
  // machine-wide billing.json, so a session that outlives an account switch keeps stamping its own.
  // The server's ingest links the session to its account with whichever arrives.
  //
  // Built by lib/identity-stamp.mjs. Only the session report sends it: a usage snapshot carries
  // the identity stored on its own reading.
  // `env` was resolved above the billing block so both readings share one answer — see there.
  const sessionIdentity = resolveSessionIdentity(
    state,
    buildIdentityStamp(claudeAccount, billingConfig, env),
    importMode,
  );
  const usageStamp = {
    ...sessionIdentity.identity,
    ...(utilization
      ? {
          usage_five_hour_pct: utilization.fiveHourPct,
          usage_seven_day_pct: utilization.sevenDayPct,
          usage_fetched_at: new Date(utilization.fetchedAtMs).toISOString(),
          ...(utilization.accountUuid ? { usage_account_uuid: utilization.accountUuid } : {}),
        }
      : {}),
  };
  return { billingFields, usageStamp, sessionIdentity, utilization };
}

async function checkpointBody(input, deps, options, gate) {
  const { session_id, transcript_path, cwd } = input;
  const importMode = options.mode === 'import';
  const gitImpl = deps.runCache != null ? deps.runCache.git : (deps.gitImpl == null ? git : deps.gitImpl);
  const computeDelta = deps.computeDelta == null ? _computeDelta : deps.computeDelta;
  // One read and parse per file for the delta, the Task map and the timeline; the audit run passes its per-session memo.
  // A run's own memo hands out the anchored whole-file view of the main transcript when the delta
  // took one (see readWindow), so the Task map and the timeline reuse that single read.
  const baseMemo = deps.transcriptMemo == null ? createTranscriptMemo() : deps.transcriptMemo;
  let anchoredWhole = null;
  const transcriptMemo = deps.transcriptMemo == null
    ? Object.assign({}, baseMemo, {
      main: (p) => (anchoredWhole != null && p === transcript_path ? anchoredWhole : baseMemo.main(p)),
    })
    : baseMemo;
  const collectedErrors = [];
  let outboxed = 0;
  const empty = (extra) => ({ enqueued: 0, outboxed: 0, sessionErrors: collectedErrors, ...(extra || {}) });
  const recipients = await resolveRecipients(options, deps);
  if (recipients.length === 0) return empty();

  try { rememberClaudeCodeVersion(transcript_path); } catch { /* best-effort */ }
  const targets = planTargets(recipients, { sessionId: session_id, cwd, options });
  if (targets.gated) return empty(targets);
  const { plans, senders, kindMap } = targets;
  // Fan each payload into every target file, plus one held copy while the session awaits a rule; returns what was queued.
  const emit = !importMode
    ? (payload) => {
      const marked = markPrivate(payload, kindMap);
      for (const p of plans) {
        for (const t of p.targets) enqueue(p.session.key, marked, t, { multi: p.multi });
        if (p.hold.length > 0) enqueueHeld(p.session.key, marked, p.hold);
      }
      return marked;
    }
    : (payload) => { options.sink(payload); return payload; };
  const resolvedSessionName = resolveSessionName(session_id, transcript_path);

  // Why segments did not become reports. A caller that gets zero reports cannot otherwise tell a
  // session that genuinely holds no usage (a transcript with no assistant tokens — nothing to
  // upload, and nothing wrong) from one we dropped for a reason worth reporting. Only the
  // problem cases are counted: "no usage" is the absence of all of them.
  const skipped = { noRemote: 0, emitFailed: 0, deltaFailed: false };
  if (!(await gate.take())) return empty({ skipped: { locked: true } });
  const state = loadState(session_id);
  // Built on the session's saved git cache; what it learns is saved with the cursor below.
  const resolver = createRepoResolver(gitImpl, deps.runCache, state.gitCache);
  const { repoRootOf, branchOf } = resolver;
  // The server is the authority on what actually landed: a local cursor can sit at EOF while the
  // upload was lost, and a re-linked or fresh machine has no state at all. Null = trust local state.
  const startCursor = options.startCursor == null ? null : options.startCursor;
  const cursor = startCursor == null ? state.cursor : startCursor;
  // When the session file is unreadable (name resolves to null), keep the last name we sent
  // rather than overwriting the stored name with null.
  const sessionName =
    resolvedSessionName != null ? resolvedSessionName
    : state.sentSessionName != null ? state.sentSessionName
    : null;
  // Whether this run derives the whole-session timeline, which needs the whole main transcript.
  // Decided here, before the delta: a run that computes it reads the whole file once (shared by
  // the delta, the Task map and the timeline); a run that does not resumes from the byte anchor.
  const nowMs = deps.now == null ? Date.now() : deps.now();
  const timelineDue = importMode ? false : options.emitTimeline === 'cadence'
    ? cadenceTimelineDue(state, transcript_path, nowMs, deps.timelineAlwaysBytes == null ? TIMELINE_ALWAYS_BYTES : deps.timelineAlwaysBytes)
    : Boolean(options.emitTimeline);
  let read;
  try {
    read = readWindow(input, state, { cursor, startCursor, timelineDue, importMode, repoRootOf, branchOf, computeDelta }, deps, transcriptMemo);
  } catch {
    skipped.deltaFailed = true;
    return empty({ skipped });
  }
  const { delta, anchoredView } = read;
  anchoredWhole = read.anchoredWhole;
  const { nextCursor, apiErrorEvents = [] } = delta;

  const stamp = stampFor(state, apiErrorEvents, { importMode }, deps);
  const { sessionIdentity, utilization } = stamp;

  const segs = emitAllSegments({
    sessionId: session_id, transcriptPath: transcript_path, cwd, state, startCursor, delta, apiErrorEvents,
    sessionName, emit, stamp, resolver, computeDelta, transcriptMemo, skipped,
  });
  const { enqueued, lastPayload } = segs;

  let stateDirty = false;
  const gitCache = resolver.dirtyGitCache();
  if (gitCache != null) {
    state.gitCache = gitCache;
    stateDirty = true;
  }

  // Claude Code renames a session after the first prompt. The new name normally rides on the
  // next billable segment (each report re-reads it), but a session whose rename lands with no
  // further activity would keep the first-prompt title forever. So: remember the anchor segment
  // and the name we last sent; when the name changes but no new segment carried it, replay the
  // anchor with the corrected name. The server upserts by segmentId (idempotent tokens/cost) and
  // takes the latest non-null session_name, so this only fixes the name.
  if (enqueued > 0) {
    state.anchor = lastPayload;
    state.sentSessionName = sessionName;
    stateDirty = true;
  } else if (sessionName != null && sessionName !== state.sentSessionName && state.anchor) {
    try {
      emit({ ...state.anchor, session_name: sessionName });
      state.sentSessionName = sessionName;
      stateDirty = true;
    } catch { /* best-effort; retry next checkpoint */ }
  }

  if (nextCursor !== state.cursor) {
    state.cursor = nextCursor;
    stateDirty = true;
  }
  // Saved with the cursor. Its `line` equals the cursor unless the cursor already covers a line the
  // anchored read does not (an unterminated tail); the next run then reads the whole file again.
  if (anchoredView != null && !sameAnchor(state.scan, anchoredView.end)) {
    state.scan = anchoredView.end;
    stateDirty = true;
  }
  // Recorded only once the session has actually reported under it: a checkpoint that sent nothing
  // has attributed nothing yet, so a login switch before the first report should still win.
  if (sessionIdentity.record != null && enqueued > 0) {
    state.identity = sessionIdentity.record;
    stateDirty = true;
  }
  if (Object.keys(segs.statePatch).length > 0) {
    Object.assign(state, segs.statePatch);
    stateDirty = true;
  }
  // Remember where this session lives. The session's cwd drifts (cd, worktree switches)
  // while Claude Code keys the transcript dir by the LAUNCH cwd, so later commands can't
  // rely on process.cwd() to find the transcript — they read this mapping instead. Only
  // recorded once the transcript has content, so an empty session writes no state.
  if (nextCursor > 0 && (state.cwd !== cwd || state.transcriptPath !== transcript_path)) {
    state.cwd = cwd == null ? null : cwd;
    state.transcriptPath = transcript_path;
    state.updatedAt = new Date().toISOString();
    stateDirty = true;
  }
  // The import never persists the cursor. It builds payloads first and delivers them afterwards,
  // so advancing the cursor here would consume a session's lines before the server ever accepted
  // them: a failed delivery leaves the session unledgered AND unreadable, and the re-run finds
  // nothing left to send. Not advancing costs nothing — segmentIds are deterministic, so if that
  // session is later resumed live its hooks re-report the same ids and the server upserts.
  if (importMode) {
    resolver.saveMap();
    // The audit run buffers these instead: one delivery per event across hundreds of
    // sessions is minutes of dead time, and follow-ups only make sense for sessions the server
    // accepted — the backfill route dedupes via its upsert keys, so ordering is about
    // attribution, not skip-existing (the old batch route's premise is gone).
    for (const event of apiErrorEvents) collectedErrors.push(buildErrorPayload(session_id, event));
    return empty({ enqueued, skipped });
  }
  // Saved before the uploader spawn and the outbox writes below: a hook killed there must not leave
  // the cursor behind what is already queued, or the next turn re-emits a wider window from the
  // same start line. What was enqueued above is idempotent by segmentId; only the state write must not race.
  const lockLost = () => empty({ enqueued, outboxed, skipped: { ...skipped, lockLost: true } });
  if (stateDirty) {
    if (!gate.owned()) return lockLost();
    try { saveState(session_id, state); } catch { /* best-effort */ }
  }
  resolver.saveMap();
  // Only a change from here on (the timeline signature) needs the second save.
  stateDirty = false;

  // Hooks hand the queue to the detached background uploader. Spawned here, right after the cursor
  // save and before the error, timeline and snapshot outbox writes below, so a hook near its 10 s
  // limit still gets the launcher out. The outcome decides whether the late ask at the end runs.
  const spawnUploadWorker = deps.spawnUploadWorker == null ? maybeSpawnUploadWorker : deps.spawnUploadWorker;
  let spawnOutcome = null;
  try { spawnOutcome = spawnUploadWorker(); } catch { spawnOutcome = 'failed'; }

  const out = writeOutboxItems({
    sessionId: session_id, transcriptPath: transcript_path, senders, kindMap, apiErrorEvents,
    timelineDue, utilization, state, transcriptMemo, nowMs,
  });
  outboxed = out.outboxed;
  if (Object.keys(out.statePatch).length > 0) {
    Object.assign(state, out.statePatch);
    stateDirty = true;
  }

  // Second save: the timeline signature is only known once its items are written, which runs after the early save.
  if (stateDirty) {
    if (!gate.owned()) return lockLost();
    try { saveState(session_id, state); } catch { /* best-effort */ }
  }
  // The state is final: let a waiting Stop/SessionEnd in before the late spawn ask below.
  gate.release();

  // The early spawn ran before the outbox was written, and the gate only counts files newer
  // than the last run: a window whose only new work is outbox items found nothing then, and a
  // worker started early can finish its pass while a large timeline is still being computed
  // (on SessionEnd no later hook of this session would retry). Ask again: a worker still alive
  // makes this a cheap 'running' or 'throttled'. Not when the spawn is failing right now (the
  // next hook retries it). Never an inline flush: no token here.
  if (outboxed > 0 && spawnOutcome !== 'failed') {
    try { spawnUploadWorker(); } catch { /* the next hook retries */ }
  }
  return empty({ enqueued, outboxed, skipped });
}

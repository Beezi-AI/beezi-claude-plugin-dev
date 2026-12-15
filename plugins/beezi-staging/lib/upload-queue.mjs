import fs from 'fs';
import path from 'path';
import { getAccessToken as _getAccessToken } from './token.mjs';
import { queueDir } from './paths.mjs';
import { apiBase, ENDPOINTS } from './config.mjs';
import { postJson } from './http.mjs';
import { resolveFetch } from './fetch-compat.mjs';
import { recordIssue } from './telemetry.mjs';
import { DIAGNOSTIC_CODES, DIAGNOSTIC_SOURCES } from './telemetry-codes.mjs';
import { readJsonSalvaged } from './fs-store.mjs';
import { isLiveTrackingAllowed, isTenantDark, markTenantDark, markTrackingDisabled, readTrackingState } from './tracking.mjs';
import { readSessionWorkspace, tenantsOf, isMultiTenant, QUEUE_HOLD_MS } from './workspace.mjs';
import { unwrapQueueFile, releaseHeldFile } from './workspace-queue.mjs';
import { parseQueueName, orderQueueFiles } from './queue-order.mjs';
import { planBatches, BATCH_MAX_ITEMS, BATCH_MAX_BYTES } from './batch-plan.mjs';
import { BATCH_POST_BUDGET_MS, readBatchResults, readBoundedJson } from './batch-upload.mjs';
import { reportForWire, anonymizationFor, kindsOf } from './anonymization.mjs';
import { acquireOwnedLock as _acquireOwnedLock } from './single-instance-lock.mjs';
import { UPLOAD_LOCK } from './upload-worker.mjs';

// The hook path's fallback when the background uploader could not be spawned (`'failed'`): one
// non-blocking try at the uploader's own lock `upload`, so this inline flush never runs beside a
// worker (two drains could post a narrow window after the wide one containing it). Lock busy =
// a worker is already sending: nothing to do. Bounded by `deps.deadline` (the hook's budget).
// -> per-account flush summaries, or null when the lock was busy. Never throws.
export async function flushUnderUploadLock(sessions, deps = {}) {
  const acquire = deps.acquireUploadLock == null ? _acquireOwnedLock : deps.acquireUploadLock;
  let lock = null;
  try { lock = acquire(UPLOAD_LOCK); } catch { lock = null; }
  if (lock == null) return null;
  try {
    const options = { fetchImpl: deps.fetchImpl, deadline: deps.deadline };
    return await Promise.all(sessions.map(async (s) => {
      try {
        return { key: s.key, email: s.email, tenantName: s.tenantName, ...(await flushQueue(s, options)) };
      } catch {
        return { key: s.key, email: s.email, tenantName: s.tenantName };
      }
    }));
  } finally {
    try { lock.release(); } catch { /* best-effort: a leaked lock self-heals after LOCK_STALE_MS */ }
  }
}

// Expire queue files older than the hold window. Only meaningful while tracking is off — a
// live-mode queue drains through flushing, not expiry.
function sweepHeldQueue(dir, result, now = Date.now()) {
  let files;
  try {
    files = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const file of files) {
    const filePath = path.join(dir, file);
    try {
      if (now - fs.statSync(filePath).mtimeMs > QUEUE_HOLD_MS) {
        fs.unlinkSync(filePath);
        result.expired += 1;
      }
    } catch { /* best-effort */ }
  }
}

// The longest one report POST may take: postJson's default timeout. A flush with a deadline starts
// no POST later than this before it.
export const POST_BUDGET_MS = 3000;
// A flush stops after this many network errors (throw or timeout) in a row: the host is offline,
// and every further POST would only burn its full timeout. A 408 or 429 answer counts as one too.
export const MAX_NETWORK_ERRORS = 3;
// A request timeout or a rate limit: the report was never judged. Kept for retry, never deleted,
// as lib/outbox-delivery.mjs treats them.
const isThrottled = (status) => status === 408 || status === 429;
// Bound on reading a response body nobody needs. Neither postJson nor the fetch shim's text()
// has a timer of its own once the headers are in.
const DRAIN_MS = 1000;

// Reads and discards a response body so its connection is released. Bounded; never throws.
async function drainBody(res) {
  if (res == null || typeof res.text !== 'function') return;
  let timer = null;
  try {
    await Promise.race([
      Promise.resolve().then(() => res.text()).catch(() => {}),
      new Promise((resolve) => { timer = setTimeout(resolve, DRAIN_MS); }),
    ]);
  } catch { /* ignored */ } finally {
    if (timer != null) clearTimeout(timer);
  }
}

// One (scope, tenant suffix) group per parseable queue name; null for names outside the grammar.
function queueGroupOf(file) {
  const parsed = parseQueueName(file);
  return parsed == null ? null : `${parsed.scope}|${parsed.tenant == null ? '' : parsed.tenant}`;
}

// Returns { flushed, rejected, failed, expired, workspacePending, deferred, trackingDisabled, offline, lastError } —
// flushed = accepted (2xx), rejected = permanently declined by the server (4xx, e.g. branch not
// linked), failed = transient or reversible (5xx/408/429/network/code-less 403, file kept for retry),
// expired = held files past the 3-day window, workspacePending = held until a rule or New folders
// picks a workspace, deferred = left queued, not attempted, because the deadline came or the host
// is offline, trackingDisabled = the server said the workspace is dark (audit mode) and the flush
// stopped, offline = the flush stopped after MAX_NETWORK_ERRORS network errors (or 408/429 answers) in a row.
// batchRequests = batch POSTs made, batchFallback = a batch answer was not understood and the flush
// went on by the single route, batchFallbackDelivered = that fallback delivered at least one file.
//
// Files go out in orderQueueFiles order (a contained window before its container). Optional deps:
// `deadline` (epoch ms) — no POST starts unless it can finish (postBudgetMs) before it; `now`
// (default Date.now); `postBudgetMs` (default POST_BUDGET_MS); `batch` (default false) — post
// ready files to /sessions/report-batch in batches (BEEZI_NO_BATCH=1 overrides it); `batchLimits`
// ({ maxItems, maxBytes }, default BATCH_MAX_ITEMS / BATCH_MAX_BYTES).
export async function flushQueue(session, deps = {}) {
  const fetchImpl = deps.fetchImpl == null ? resolveFetch() : deps.fetchImpl;
  const getAccessToken = deps.getAccessToken == null ? _getAccessToken : deps.getAccessToken;
  const now = deps.now == null ? Date.now : deps.now;
  const deadline = deps.deadline == null ? null : deps.deadline;
  const postBudgetMs = deps.postBudgetMs == null ? POST_BUDGET_MS : deps.postBudgetMs;
  const pastDeadline = () => deadline != null && now() + postBudgetMs > deadline;
  // Read per call, so BEEZI_NO_BATCH=1 turns batching off without a restart.
  const batching = deps.batch === true && process.env.BEEZI_NO_BATCH !== '1';
  const batchLimits = deps.batchLimits == null ? {} : deps.batchLimits;
  const result = { flushed: 0, rejected: 0, failed: 0, expired: 0, salvaged: 0, quarantined: 0, workspacePending: 0, deferred: 0, batchRequests: 0, trackingDisabled: false, offline: false, batchFallback: false, batchFallbackDelivered: false, lastError: null };
  const dir = queueDir(session.key);
  const tenants = tenantsOf(session);
  const multiTenant = isMultiTenant(session);
  const workspaceCache = new Map();
  const workspaceOf = (sessionId) => {
    if (!workspaceCache.has(sessionId)) {
      let state = null;
      try { state = readSessionWorkspace(sessionId); } catch { /* unreadable = unanswered */ }
      workspaceCache.set(sessionId, state);
    }
    return workspaceCache.get(sessionId);
  };
  const isMember = (tenantId) => tenants != null && tenants.some((t) => t.id === tenantId);

  // Dark workspace: no readdir-and-post loop, just the hold-window sweep. Files stay for
  // QUEUE_HOLD_MS in case the tenant converts to paid, then expire. Several workspaces go dark per tenant below.
  const trackingState = readTrackingState(session.key);
  const darkThisFlush = new Set();
  if (!multiTenant && !isLiveTrackingAllowed(trackingState)) {
    result.trackingDisabled = true;
    sweepHeldQueue(dir, result);
    return result;
  }

  // A 401 is authentication, not a verdict on the payload, so it must not count as a permanent
  // rejection — that would delete queued analytics that were never actually refused. Renew once
  // for the whole flush and retry; if renewal fails, keep every file for the next attempt.
  let current = session;
  let renewed = false;
  const renewToken = async () => {
    if (renewed) return null;
    renewed = true;
    const next = await getAccessToken({}, { account: session.key, forceRefresh: true }).catch(() => null);
    if (next && next !== current.token) { current = { ...current, token: next }; return current; }
    return null;
  };

  const reportUrl = `${apiBase()}${ENDPOINTS.sessionsReport}`;

  // Only queued payloads. Skips the `.tmp` of a writer that died mid-write and the `.corrupt`
  // files quarantined below, neither of which is ever postable; pruneStale expires both.
  const listQueue = () => {
    try {
      return fs.readdirSync(dir).filter((file) => file.endsWith('.json'));
    } catch {
      return null;
    }
  };
  let names = listQueue();
  if (names == null) return result;

  // Held pre-pass: a held or unstamped file is expanded into per-tenant copies BEFORE the files are
  // ordered, so a narrow window released now still goes out ahead of a wide one already queued.
  // Only names that can be held are read: unparseable ones, `__ask`, and suffix-less ones.
  const handled = new Set();
  if (multiTenant) {
    for (const file of names) {
      const parsed = parseQueueName(file);
      if (parsed != null && parsed.tenant != null && parsed.tenant !== 'ask') continue;
      const filePath = path.join(dir, file);
      const { value, salvaged } = readJsonSalvaged(filePath);
      const entry = unwrapQueueFile(value);
      const payload = entry.payload;
      // Unreadable or gone: the loop below quarantines or skips it.
      if (payload == null || (salvaged && payload.segmentId == null)) continue;
      if (entry.hold == null && entry.tenantId != null) continue;
      handled.add(file);
      if (salvaged) result.salvaged += 1;
      let released;
      // A corrupt held file must not break the whole flush.
      try { released = releaseHeldFile(filePath, session, workspaceOf(payload.sessionId)); } catch { result.failed += 1; continue; }
      if (released.expired) result.expired += 1;
      else if (!released.deleted) result.workspacePending += 1;
    }
    const again = listQueue();
    if (again != null) names = again;
  }

  const files = orderQueueFiles(names.filter((file) => !handled.has(file)));
  // Once a file of a (scope, tenant) group is not delivered, the group's later — wider — windows
  // wait for the next flush: posting them first is the wide-before-narrow double count.
  const failedGroups = new Set();
  let networkErrors = 0;

  // A ready entry's age, from its mtime read once.
  const ageOf = (entry) => {
    if (entry.mtimeMs == null) {
      try { entry.mtimeMs = fs.statSync(entry.filePath).mtimeMs; } catch { entry.mtimeMs = Date.now(); }
    }
    return Date.now() - entry.mtimeMs;
  };
  // Not delivered, kept for retry: stops the entry's group. Past the hold window a multi-workspace
  // retry expires instead of failing forever.
  const failOrExpire = (entry) => {
    if (entry.groupKey != null) failedGroups.add(entry.groupKey);
    if (multiTenant && ageOf(entry) > QUEUE_HOLD_MS) {
      try { fs.unlinkSync(entry.filePath); result.expired += 1; return; } catch { /* counted failed */ }
    }
    result.failed += 1;
  };
  // A 403 TRACKING_DISABLED for `entries`. With several workspaces only that tenant goes dark: its
  // files are dropped and the account keeps flushing ('tenant-dark'). Otherwise the account is
  // marked disabled, held files are swept, and the caller stops ('account-disabled').
  const applyTrackingDisabled = (body, tenantId, entries) => {
    const message = body.message == null ? 'HTTP 403' : body.message;
    if (multiTenant) {
      try { markTenantDark(session.key, tenantId); } catch { /* best-effort */ }
      darkThisFlush.add(tenantId);
      result.rejected += entries.length;
      result.lastError = message;
      for (const entry of entries) {
        try { fs.unlinkSync(entry.filePath); } catch { /* best-effort */ }
      }
      return 'tenant-dark';
    }
    try { markTrackingDisabled(session.key, body.message == null ? null : body.message); } catch { /* best-effort */ }
    result.trackingDisabled = true;
    result.lastError = message;
    sweepHeldQueue(dir, result);
    return 'account-disabled';
  };

  // One entry on the single-report route, with one 401 renewal per flush. Returns 'flushed',
  // 'rejected', 'failed', 'network-error' (kept; counted in networkErrors: a throw, a timeout, or a
  // 408/429 answer), 'deferred' (the deadline came before the 401 re-post; not counted) or 'stop'
  // (the account went dark).
  const deliverSingle = async (entry) => {
    const { filePath, payload, tenantId } = entry;
    try {
      let res = await postJson(reportUrl, { ...current, tenantId }, payload, { fetchImpl });
      let drained = null;
      // 401 only: a 403 is authenticated-but-not-permitted, which no new token resolves.
      if (res.status === 401) {
        await drainBody(res);
        drained = res;
        // The renewal and the re-post are both network calls the deadline must cover.
        if (pastDeadline()) return 'deferred';
        const next = await renewToken();
        if (next) {
          if (pastDeadline()) return 'deferred';
          res = await postJson(reportUrl, { ...next, tenantId }, payload, { fetchImpl });
        }
      }
      // Timed out or rate limited: never judged, so kept. It stops the group, and enough of them in a
      // row stop the flush like an offline host would.
      if (isThrottled(res.status)) {
        if (res !== drained) await drainBody(res);
        failOrExpire(entry);
        networkErrors += 1;
        result.lastError = `HTTP ${res.status}`;
        recordIssue({ code: DIAGNOSTIC_CODES.QUEUE_FLUSH_HTTP_ERROR, source: DIAGNOSTIC_SOURCES.CHECKPOINT, httpStatus: res.status });
        return 'network-error';
      }
      // Any other HTTP answer means the host is reachable.
      networkErrors = 0;
      if (res.status >= 200 && res.status < 300) {
        result.flushed += 1;
        // Delivered either way: another flusher may have removed the file meanwhile.
        try { fs.unlinkSync(filePath); } catch { /* already gone */ }
        await drainBody(res);
        return 'flushed';
      }
      if (res.status === 401) {
        if (res !== drained) await drainBody(res);
        // Still unauthenticated after a renewal attempt — keep the file; the payload was
        // never judged, and re-linking should let it through later.
        failOrExpire(entry);
        result.lastError = `HTTP ${res.status}`;
        return 'failed';
      }
      if (res.status === 403) {
        // Branch on the machine-readable code, never the message. TRACKING_DISABLED = the
        // workspace is in audit mode: record it, stop the storm, and HOLD the files — they
        // flush if the tenant converts within the window, and expire after it. A code-less 403
        // (seat revoked, deactivated user) is reversible: keep the file, count it failed. With several
        // workspaces only that tenant goes dark: its files are dropped and the account keeps flushing.
        // Bounded: a body that never ends must not hold the upload lock. Null for a non-JSON body.
        const body = await readBoundedJson(res);
        if (body != null && body.code === 'TRACKING_DISABLED') {
          return applyTrackingDisabled(body, tenantId, [entry]) === 'tenant-dark' ? 'rejected' : 'stop';
        }
        failOrExpire(entry);
        result.lastError = body == null || body.message == null ? `HTTP ${res.status}` : body.message;
        return 'failed';
      }
      if (res.status < 500) {
        // Permanent rejection — drop the file, but remember why.
        result.rejected += 1;
        const body = await readBoundedJson(res);
        result.lastError = body == null || body.message == null ? `HTTP ${res.status}` : body.message;
        // Rejected either way: another flusher may have removed the file meanwhile.
        try { fs.unlinkSync(filePath); } catch { /* already gone */ }
        return 'rejected';
      }
      await drainBody(res);
      failOrExpire(entry); // keep for retry
      recordIssue({ code: DIAGNOSTIC_CODES.QUEUE_FLUSH_HTTP_ERROR, source: DIAGNOSTIC_SOURCES.CHECKPOINT, httpStatus: res.status });
      return 'failed';
    } catch {
      failOrExpire(entry); // keep file for retry on network error / throw
      networkErrors += 1;
      return 'network-error';
    }
  };

  // Gates one ready entry (group stop, deadline) and delivers it on the single route. `remaining`
  // counts this entry and every one after it. Returns deliverSingle's outcome, 'skipped', or
  // 'stop' when the flush must end (deferred and offline are counted here).
  const deliverReady = async (entry, remaining) => {
    // A narrower window of this group was not delivered in this flush; this one waits behind it.
    if (entry.groupKey != null && failedGroups.has(entry.groupKey)) {
      result.failed += 1;
      return 'skipped';
    }
    // No POST that could still be running at the deadline: this file and the rest stay queued.
    if (pastDeadline()) {
      result.deferred += remaining;
      return 'stop';
    }
    const outcome = await deliverSingle(entry);
    if (outcome === 'deferred') {
      result.deferred += remaining;
      return 'stop';
    }
    // Offline: the rest would each burn a full timeout. They stay queued for a later flush.
    if (outcome === 'network-error' && networkErrors >= MAX_NETWORK_ERRORS) {
      result.offline = true;
      result.deferred += remaining - 1;
      return 'stop';
    }
    return outcome;
  };

  // ─── Batch delivery (deps.batch): ready entries are collected, then posted as batches ───
  const batchUrl = `${apiBase()}${ENDPOINTS.sessionsReportBatch}`;
  const limits = {
    maxItems: batchLimits.maxItems == null ? BATCH_MAX_ITEMS : batchLimits.maxItems,
    maxBytes: batchLimits.maxBytes == null ? BATCH_MAX_BYTES : batchLimits.maxBytes,
  };
  // Gzip until a plain resend, standing in for a refused or failed gzip request, is understood:
  // then plain JSON for the rest of the flush.
  const compression = { enabled: true };
  const batchPastDeadline = () => deadline != null && now() + BATCH_POST_BUDGET_MS > deadline;
  const readyEntries = [];

  // `entries` (ready entries in delivery order) planned into batches of entries.
  const planOf = (entries) => planBatches(entries, limits).map((indices) => indices.map((k) => entries[k]));
  // A tenant that went dark during this flush: its entry is dropped as the loop drops it.
  const dropIfDark = (entry) => {
    if (!multiTenant || !darkThisFlush.has(entry.tenantId)) return false;
    try { fs.unlinkSync(entry.filePath); result.rejected += 1; } catch { /* best-effort */ }
    entry.settled = true;
    return true;
  };
  // One per-item verdict: only stored and rejected delete the file.
  const settleItem = (entry, item) => {
    entry.settled = true;
    if (item.status === 'stored') {
      result.flushed += 1;
      // Delivered either way: another flusher may have removed the file meanwhile.
      try { fs.unlinkSync(entry.filePath); } catch { /* already gone */ }
      return;
    }
    if (item.status === 'rejected') {
      result.rejected += 1;
      result.lastError = item.code == null ? 'rejected' : item.code;
      try { fs.unlinkSync(entry.filePath); } catch { /* already gone */ }
      return;
    }
    failOrExpire(entry);
  };

  // Posts one planned batch. `remaining()` counts the unsettled entries from this batch on.
  // Returns 'next'; 'replan' (413: smaller batches); 'fallback' (an answer this plugin does not
  // understand: nothing deleted); or 'stop' (deadline, offline, or the account went dark).
  const sendBatch = async (batch, remaining) => {
    const live = [];
    for (const entry of batch) {
      if (dropIfDark(entry)) continue;
      // A narrower window of this group was not delivered in this flush; this one waits behind it.
      if (entry.groupKey != null && failedGroups.has(entry.groupKey)) {
        result.failed += 1;
        entry.settled = true;
        continue;
      }
      live.push(entry);
    }
    if (live.length === 0) return 'next';
    const tenantId = live[0].tenantId;
    const body = { reports: live.map((entry) => entry.payload) };
    const failAll = () => {
      for (const entry of live) {
        failOrExpire(entry);
        entry.settled = true;
      }
    };
    // True once a gzip attempt was refused or failed: this batch goes plain, and an understood
    // answer to it turns gzip off for the flush.
    let plain = false;
    for (;;) {
      // Every POST of the batch — the plain resend and the re-post after a renewal too.
      if (batchPastDeadline()) {
        result.deferred += remaining();
        return 'stop';
      }
      const gzip = !plain && compression.enabled;
      let res;
      result.batchRequests += 1;
      try {
        res = await postJson(batchUrl, { ...current, tenantId }, body, { fetchImpl, gzip, timeoutMs: BATCH_POST_BUDGET_MS });
      } catch {
        if (gzip) { plain = true; continue; }
        failAll();
        networkErrors += 1;
        // Offline: the rest would each burn a full timeout. They stay queued for a later flush.
        if (networkErrors >= MAX_NETWORK_ERRORS) {
          result.offline = true;
          result.deferred += remaining();
          return 'stop';
        }
        return 'next';
      }
      const status = res.status;
      // Timed out or rate limited: no report was judged. Every file is kept and its group stopped,
      // never resent plain and never the single route; enough in a row stop the flush as offline.
      if (isThrottled(status)) {
        await drainBody(res);
        if (plain) compression.enabled = false;
        failAll();
        networkErrors += 1;
        result.lastError = `HTTP ${status}`;
        recordIssue({ code: DIAGNOSTIC_CODES.QUEUE_FLUSH_HTTP_ERROR, source: DIAGNOSTIC_SOURCES.CHECKPOINT, httpStatus: status });
        if (networkErrors >= MAX_NETWORK_ERRORS) {
          result.offline = true;
          result.deferred += remaining();
          return 'stop';
        }
        return 'next';
      }
      // Any other HTTP answer means the host is reachable.
      networkErrors = 0;
      // A proxy may refuse a compressed body (400/415) or fail on it (5xx): resend plain once.
      if (gzip && (status === 400 || status === 415 || status >= 500)) {
        await drainBody(res);
        plain = true;
        continue;
      }
      if (status >= 200 && status < 300) {
        const items = await readBatchResults(res, live.length);
        if (items == null) return 'fallback';
        if (plain) compression.enabled = false;
        items.forEach((item, k) => settleItem(live[k], item));
        return 'next';
      }
      if (status === 401) {
        await drainBody(res);
        if (plain) compression.enabled = false;
        // The renewal is a network call the deadline must cover too.
        if (batchPastDeadline()) {
          result.deferred += remaining();
          return 'stop';
        }
        // One renewal per flush; a 401 that no renewal answers may be an older server's tenant middleware.
        if (await renewToken()) continue;
        return 'fallback';
      }
      if (status === 403) {
        const parsed = await readBoundedJson(res);
        if (plain) compression.enabled = false;
        if (parsed != null && parsed.code === 'TRACKING_DISABLED') {
          for (const entry of live) entry.settled = true;
          return applyTrackingDisabled(parsed, tenantId, live) === 'tenant-dark' ? 'next' : 'stop';
        }
        // Seat revoked, deactivated user: reversible, keep every file.
        failAll();
        result.lastError = parsed == null || parsed.message == null ? `HTTP ${status}` : parsed.message;
        return 'next';
      }
      if (status === 413) {
        await drainBody(res);
        if (plain) compression.enabled = false;
        // A batch of one is never resent: that report goes by the single route.
        if (live.length === 1) {
          const left = remaining();
          live[0].settled = true;
          return (await deliverReady(live[0], left)) === 'stop' ? 'stop' : 'next';
        }
        // Too large for the server: smaller batches for the rest of the flush, this one included.
        limits.maxItems = Math.max(1, Math.floor(Math.min(limits.maxItems, live.length) / 2));
        return 'replan';
      }
      await drainBody(res);
      if (status >= 500) {
        failAll();
        recordIssue({ code: DIAGNOSTIC_CODES.QUEUE_FLUSH_HTTP_ERROR, source: DIAGNOSTIC_SOURCES.CHECKPOINT, httpStatus: status });
        return 'next';
      }
      // 404/405 (a server without the route), a 400/415 sent plain, any other non-2xx: not understood.
      return 'fallback';
    }
  };

  const deliverBatches = async (entries) => {
    entries.forEach((entry, k) => {
      entry.index = k;
      entry.settled = false;
    });
    let plan = planOf(entries);
    // The unsettled entries of plan[b] and every later batch, in delivery order.
    const unsettledFrom = (b) => plan.slice(b)
      .reduce((all, batch) => all.concat(batch), [])
      .filter((entry) => !entry.settled)
      .sort((x, y) => x.index - y.index);
    for (let b = 0; b < plan.length; b += 1) {
      const outcome = await sendBatch(plan[b], () => unsettledFrom(b).length);
      if (outcome === 'stop') return;
      if (outcome === 'replan') {
        plan = planOf(unsettledFrom(b));
        b = -1;
        continue;
      }
      if (outcome === 'fallback') {
        // Nothing was deleted on that answer. This batch and every later entry go by the single route, in order.
        result.batchFallback = true;
        const rest = unsettledFrom(b);
        for (let k = 0; k < rest.length; k += 1) {
          if (dropIfDark(rest[k])) continue;
          const single = await deliverReady(rest[k], rest.length - k);
          if (single === 'flushed') result.batchFallbackDelivered = true;
          if (single === 'stop') return;
        }
        return;
      }
    }
  };

  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    const filePath = path.join(dir, file);
    const { value, salvaged } = readJsonSalvaged(filePath);
    // Removed since readdir — another flusher delivered it. Not corrupt; nothing to report.
    if (value == null && !fs.existsSync(filePath)) continue;
    const entry = unwrapQueueFile(value);
    const payload = entry.payload;
    // Nothing recoverable, or what came back is not a postable payload. Quarantine rather than
    // `continue`: an unparseable file used to be re-read on every flush forever, invisibly, and
    // the session's analytics were lost without a signal. A cleanly parsed payload is posted
    // exactly as before — the server stays the judge of its contents.
    if (payload == null || (salvaged && payload.segmentId == null)) {
      result.quarantined += 1;
      recordIssue({ code: DIAGNOSTIC_CODES.QUEUE_FILE_QUARANTINED, source: DIAGNOSTIC_SOURCES.CHECKPOINT });
      try { fs.renameSync(filePath, `${filePath}.corrupt`); } catch { /* best-effort */ }
      continue;
    }
    if (salvaged) result.salvaged += 1;

    let mtimeMs = null;
    const ageMs = () => {
      if (mtimeMs == null) {
        try { mtimeMs = fs.statSync(filePath).mtimeMs; } catch { mtimeMs = Date.now(); }
      }
      return Date.now() - mtimeMs;
    };

    // Safety net for a held or unstamped file the pre-pass did not see (written since): it is
    // expanded into per-tenant copies here, which the next flush posts in order.
    if (multiTenant && (entry.hold != null || entry.tenantId == null)) {
      let released;
      // A corrupt held file must not break the whole flush.
      try { released = releaseHeldFile(filePath, session, workspaceOf(payload.sessionId)); } catch { result.failed += 1; continue; }
      if (released.expired) result.expired += 1;
      else if (!released.deleted) result.workspacePending += 1;
      continue;
    }
    // A held file on a now single-workspace account waits out the hold window.
    if (entry.hold != null) {
      if (ageMs() <= QUEUE_HOLD_MS) {
        result.workspacePending += 1;
      } else {
        try { fs.unlinkSync(filePath); result.expired += 1; } catch { /* best-effort */ }
      }
      continue;
    }

    // A stamp for a workspace the account has left is held for it, never re-routed; old servers send no header.
    if (entry.tenantId != null && tenants != null && !isMember(entry.tenantId)) {
      if (ageMs() <= QUEUE_HOLD_MS) {
        result.workspacePending += 1;
      } else {
        try { fs.unlinkSync(filePath); result.expired += 1; } catch { /* best-effort */ }
      }
      continue;
    }
    // One or unknown workspaces post headerless, whatever the file was stamped with.
    const tenantId = multiTenant ? entry.tenantId : null;
    // A dark tenant's reports are dropped, not retried.
    if (multiTenant && (darkThisFlush.has(tenantId) || isTenantDark(trackingState, tenantId))) {
      try { fs.unlinkSync(filePath); result.rejected += 1; } catch { /* best-effort */ }
      continue;
    }
    // Never posted raw: kept while the workspace is anonymized but keyless, dropped when only its marker made it private.
    const wire = reportForWire(payload, session, tenantId);
    if (wire == null) {
      if (kindsOf(anonymizationFor(session, tenantId)).length > 0) {
        failOrExpire({ filePath, groupKey: queueGroupOf(file), mtimeMs });
      } else {
        try { fs.unlinkSync(filePath); result.rejected += 1; } catch { /* best-effort */ }
      }
      continue;
    }

    // Past every hold, dark and member filter: postable.
    const ready = { name: file, filePath, payload: wire, tenantId, groupKey: queueGroupOf(file), mtimeMs };
    // Batching collects every ready entry first; the batches go out after the loop.
    if (batching) {
      ready.bytes = Buffer.byteLength(JSON.stringify(wire), 'utf8');
      readyEntries.push(ready);
      continue;
    }
    if ((await deliverReady(ready, files.length - i)) === 'stop') break;
  }

  if (batching && readyEntries.length > 0) await deliverBatches(readyEntries);
  return result;
}

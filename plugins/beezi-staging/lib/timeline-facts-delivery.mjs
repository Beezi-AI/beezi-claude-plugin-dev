import fs from 'fs';
import path from 'path';
import { outboxDir, tenantTag } from './paths.mjs';
import { ENDPOINTS } from './config.mjs';
import { readJson, writeJsonSecure } from './fs-store.mjs';
import { readTranscriptFrom, transcriptAnchor } from './transcript-reader.mjs';
import { TIMELINE_FACTS_VERSION, factsOf } from './timeline-facts.mjs';
import { uploadTimelineFacts, factsHashPolicy, isKeyedHashTag, RAW_NAMES_TAG, FACTS_MAX_SUBAGENTS } from './timeline-facts-upload.mjs';
import { readPermissionMarkers as _readPermissionMarkers } from './permission-markers.mjs';
import { listSubagentTranscripts } from './subagents.mjs';
import {
  computeSessionTimeline as _computeSessionTimeline,
  postSessionTimeline as _postSessionTimeline,
  timestampsOf,
} from './session-timeline.mjs';
import { recordIssue as _recordIssue } from './telemetry.mjs';
import { DIAGNOSTIC_CODES, DIAGNOSTIC_SOURCES } from './telemetry-codes.mjs';

// What the worker does with a session's facts pointers once the server answered something other
// than a facts upload: post the plugin-built timeline (old API or rejected version), or nothing.
export const FACTS_MODES = Object.freeze({ TIMELINE: 'timeline', TIMELINE_REJECTED: 'timeline-rejected', STOPPED: 'stopped' });
// In those modes an unchanged transcript is not rebuilt, and one over 8 MB at most every 5 minutes.
const FALLBACK_MIN_INTERVAL_MS = 5 * 60 * 1000;
const FALLBACK_ALWAYS_BYTES = 8 * 1024 * 1024;
const HISTORY_RETRY_BACKOFF_MS = 500;

// One file per account, workspace and session, next to the outbox items. Not `.json`: listOutbox
// lists only those, and pruneStale expires it with the rest of the outbox dir.
export function factsStatePath(key, sessionId, tenantId) {
  return path.join(outboxDir(key), `facts-state__${tenantTag(sessionId)}__${tenantTag(tenantId)}.state`);
}

function readFrom(filePath, anchor) {
  try { return readTranscriptFrom(filePath, anchor); } catch { return null; }
}

// The whole file from line 0, with the anchor it was read from; throws when the file cannot be read.
function readWhole(filePath, read = readTranscriptFrom) {
  const start = transcriptAnchor(filePath, 0, 0);
  const view = read(filePath, start);
  return view == null ? null : { view, start };
}

// The facts window of `view` from physical line `from`; markers and subagents are attached by the caller.
function windowOf(view, from) {
  const records = view.records.filter((r) => r.lineNo - 1 >= from);
  return {
    fromLine: from,
    lineCount: view.lineCount - from,
    lines: factsOf(records.map((r) => r.line)),
    lineNos: records.map((r) => r.lineNo - 1),
  };
}

const iso = (ms) => new Date(ms).toISOString();

// Reads only the new bytes of each agent file (none when its size did not move) and keeps the min
// and max parsed timestamp. Returns the next per-agent state and the agents to send: those whose
// span or agentType changed since the last stored upload, or all of them when `all`. Agents with no
// parsed timestamp are never sent.
function readAgents(previous, transcriptPath, sessionId, listSubagents, all) {
  const agents = Object.assign({}, previous);
  const send = [];
  let list = [];
  try { list = listSubagents(transcriptPath, sessionId); } catch { list = []; }
  for (const { agentId, path: agentPath, agentType } of list) {
    let size;
    try { size = fs.statSync(agentPath).size; } catch { continue; }
    let entry = agents[agentId];
    if (entry == null || entry.anchor == null || entry.anchor.size !== size) {
      let view = entry == null || entry.anchor == null ? null : readFrom(agentPath, entry.anchor);
      let firstMs = entry == null ? null : entry.firstMs;
      let lastMs = entry == null ? null : entry.lastMs;
      if (view == null) {
        let whole = null;
        try { whole = readWhole(agentPath); } catch { whole = null; }
        if (whole == null) continue;
        view = whole.view;
        firstMs = null;
        lastMs = null;
      }
      for (const t of timestampsOf(view.records.map((r) => r.line))) {
        if (!Number.isFinite(t)) continue;
        if (firstMs == null || t < firstMs) firstMs = t;
        if (lastMs == null || t > lastMs) lastMs = t;
      }
      entry = Object.assign({}, entry, { anchor: view.end, firstMs, lastMs });
      agents[agentId] = entry;
    }
    if (entry.firstMs == null) continue;
    const type = agentType == null ? null : agentType;
    if (all || entry.firstMs !== entry.sentFirstMs || entry.lastMs !== entry.sentLastMs || type !== entry.sentAgentType) {
      send.push({ agentId, agentType: type, firstTs: iso(entry.firstMs), lastTs: iso(entry.lastMs) });
    }
  }
  return { agents, send };
}

// True when the session's tool names must be keyed and this machine has no key; false in a fallback or stopped mode.
export function factsWithheld(key, item, sender) {
  const payload = item == null || item.payload == null ? {} : item.payload;
  if (typeof payload.sessionId !== 'string' || typeof payload.transcriptPath !== 'string') return false;
  const state = readJson(factsStatePath(key, payload.sessionId, item.tenantId), null) || {};
  if (state.mode === FACTS_MODES.STOPPED || state.mode === FACTS_MODES.TIMELINE || state.mode === FACTS_MODES.TIMELINE_REJECTED) return false;
  const policy = factsHashPolicy(sender, isKeyedHashTag(state.hashTag));
  return policy.hide && policy.key == null;
}

// Delivers one facts pointer (lib/outbox.mjs kind `facts`) for one account workspace: uploads the
// facts of the transcript lines, markers and agent spans the server does not hold yet, and keeps
// the session's facts state. Returns the post helpers' shape for outbox-delivery's verdict:
// { reported: true } settles the pointer, { reported: false, status: 401 } asks for a token
// renewal, { reported: false, reason: 'retry' } keeps it. Markers and agent spans that change after
// the last transcript line ride the next upload, or the final signal when the session ends (rule 3).
export async function deliverTimelineFacts(key, item, sender, deps = {}) {
  const payload = item == null || item.payload == null ? {} : item.payload;
  const { sessionId, transcriptPath } = payload;
  if (typeof sessionId !== 'string' || typeof transcriptPath !== 'string') return { reported: false, reason: 'missing-fields' };
  const readMarkers = deps.readPermissionMarkers == null ? _readPermissionMarkers : deps.readPermissionMarkers;
  const listSubagents = deps.listSubagents == null ? listSubagentTranscripts : deps.listSubagents;
  const computeSessionTimeline = deps.computeSessionTimeline == null ? _computeSessionTimeline : deps.computeSessionTimeline;
  const postSessionTimeline = deps.postSessionTimeline == null ? _postSessionTimeline : deps.postSessionTimeline;
  const recordIssue = deps.recordIssue == null ? _recordIssue : deps.recordIssue;
  const read = deps.readTranscriptFrom == null ? readTranscriptFrom : deps.readTranscriptFrom;
  const now = deps.now == null ? Date.now : deps.now;
  const uploadDeps = { fetchImpl: deps.fetchImpl, pastDeadline: deps.pastDeadline };

  const statePath = factsStatePath(key, sessionId, item.tenantId);
  const state = readJson(statePath, null) || {};
  const save = () => {
    try { writeJsonSecure(statePath, state); } catch { /* best-effort: the next pointer re-reads */ }
  };
  // A read that failed on a file still there is retried; only a missing transcript settles.
  const unreadable = () => (fs.existsSync(transcriptPath) ? { reported: false, reason: 'retry' } : { reported: true });
  // The server dropped what it held: every marker and agent span goes again, even after a cut-off run.
  const forgetSent = () => {
    delete state.markersSentTs;
    for (const entry of Object.values(state.agents)) {
      delete entry.sentFirstMs;
      delete entry.sentLastMs;
      delete entry.sentAgentType;
    }
    save();
  };
  // The plugin-built timeline on the old route; the stat is taken before the build reads the file.
  const postTimeline = async () => {
    let stat = null;
    try { stat = fs.statSync(transcriptPath); } catch { stat = null; }
    const last = state.fallbackPosted;
    const nowMs = now();
    if (payload.final !== true && stat != null && last != null
      && ((stat.size === last.size && stat.mtimeMs === last.mtimeMs)
        || (stat.size > FALLBACK_ALWAYS_BYTES && nowMs >= last.at && nowMs - last.at < FALLBACK_MIN_INTERVAL_MS))) {
      return { reported: true };
    }
    let timeline = null;
    try {
      timeline = computeSessionTimeline(transcriptPath, sessionId, { readPermissionMarkers: deps.readPermissionMarkers });
    } catch { timeline = null; }
    if (timeline == null) return { reported: true };
    const body = Object.assign({ sessionId }, timeline);
    if (state.mode === FACTS_MODES.TIMELINE_REJECTED) body.factsRejected = true;
    const posted = await postSessionTimeline(body, sender, { fetchImpl: deps.fetchImpl });
    if (posted != null && posted.reported === true && stat != null) {
      state.fallbackPosted = { size: stat.size, mtimeMs: stat.mtimeMs, at: nowMs };
      save();
    }
    return posted;
  };

  if (state.mode === FACTS_MODES.STOPPED) return { reported: true };
  if (state.mode === FACTS_MODES.TIMELINE || state.mode === FACTS_MODES.TIMELINE_REJECTED) return postTimeline();

  // One session never mixes tool-name schemes: keyed stays keyed, and a changed tag resets like a changed version.
  const hashPolicy = factsHashPolicy(sender, isKeyedHashTag(state.hashTag));
  if (hashPolicy.hide && hashPolicy.key == null) return { reported: false, reason: 'retry' };
  uploadDeps.hashPolicy = hashPolicy;
  const sameScheme = state.hashTag === hashPolicy.tag;

  // Only the bytes after the last stored line; line 0 on the first upload (rule 1), and line 0 with
  // `reset` when the anchor no longer fits the file, or the facts version or the scheme changed.
  const first = state.factsAnchor == null;
  let reset = false;
  let start = null;
  let view = null;
  try {
    if (!first && state.factsVersionSent === TIMELINE_FACTS_VERSION && sameScheme) {
      view = read(transcriptPath, state.factsAnchor);
      start = state.factsAnchor;
    }
    if (view == null) {
      const whole = readWhole(transcriptPath, read);
      if (whole == null) return unreadable();
      view = whole.view;
      start = whole.start;
      // A tag with no anchor is a history upload's scheme: the server holds the session under it.
      reset = !first || (state.hashTag != null && !sameScheme);
    }
  } catch {
    return unreadable();
  }
  // A run cut off mid-window resumes where the server stopped, not at the byte anchor.
  let from = !reset && Number.isInteger(state.storedLines) && state.storedLines > start.line
    ? Math.min(state.storedLines, view.lineCount)
    : start.line;

  let allMarkers = [];
  try { allMarkers = readMarkers(sessionId); } catch { allMarkers = []; }
  const newMarkers = from === 0 || state.markersSentTs == null
    ? allMarkers
    : allMarkers.filter((m) => m.ts >= state.markersSentTs);
  const agents = readAgents(state.agents || {}, transcriptPath, sessionId, listSubagents, from === 0);
  state.agents = agents.agents;
  if (reset) forgetSent();

  let window = Object.assign(windowOf(view, from), { reset, final: payload.final === true, markers: newMarkers, subagents: agents.send });
  // With no new lines only the session end of a session the server holds goes out: the final signal.
  if (window.lineCount < 1 && !(window.final && state.factsAccepted === true && from >= 1)) {
    save();
    return { reported: true };
  }
  let r = await uploadTimelineFacts(sessionId, window, sender, uploadDeps);
  if (r.status === 'gap') {
    // The server holds less (or other) than this window assumes: resend from its line, with every
    // marker and agent span, since a server missing lines may miss those too.
    if (r.storedLines < window.fromLine) forgetSent();
    let whole = null;
    try { whole = readWhole(transcriptPath, read); } catch { whole = null; }
    if (whole == null) {
      save();
      return unreadable();
    }
    view = whole.view;
    start = whole.start;
    from = Math.min(r.storedLines, view.lineCount);
    const everyAgent = readAgents(state.agents, transcriptPath, sessionId, listSubagents, true);
    state.agents = everyAgent.agents;
    window = Object.assign(windowOf(view, from), { final: payload.final === true, markers: allMarkers, subagents: everyAgent.send });
    r = window.lineCount < 1 ? { status: 'duplicate' } : await uploadTimelineFacts(sessionId, window, sender, uploadDeps);
    if (r.status === 'gap') r = { status: 'failed' };
  }
  // A 404 from a server that already stored facts for this session is transient.
  if (r.status === 'unavailable' && (state.factsAccepted === true || r.storedLines != null)) r = Object.assign({}, r, { status: 'failed' });

  if (r.status === 'stored' || r.status === 'duplicate') {
    state.factsAccepted = true;
    state.factsAnchor = view.end;
    state.factsVersionSent = TIMELINE_FACTS_VERSION;
    state.hashTag = hashPolicy.tag;
    delete state.storedLines;
    // Markers and agent spans count as sent only when the batch carrying them was stored (rule 6).
    if (r.status === 'stored') {
      for (const m of window.markers) {
        if (state.markersSentTs == null || m.ts > state.markersSentTs) state.markersSentTs = m.ts;
      }
      // Only the agents the uploader kept (its per-upload cut); the rest go with the next upload.
      for (const a of window.subagents.slice(0, FACTS_MAX_SUBAGENTS)) {
        const entry = state.agents[a.agentId];
        entry.sentFirstMs = entry.firstMs;
        entry.sentLastMs = entry.lastMs;
        entry.sentAgentType = a.agentType;
      }
    }
    save();
    return { reported: true };
  }
  if (r.status === 'version-rejected' || r.status === 'unavailable') {
    state.mode = r.status === 'version-rejected' ? FACTS_MODES.TIMELINE_REJECTED : FACTS_MODES.TIMELINE;
    save();
    return postTimeline();
  }
  if (r.status === 'rejected' || r.status === 'forbidden') {
    if (r.status === 'rejected') {
      try { recordIssue({ code: DIAGNOSTIC_CODES.QUEUE_FLUSH_HTTP_ERROR, source: DIAGNOSTIC_SOURCES.CHECKPOINT, httpStatus: r.httpStatus }); } catch { /* diagnostics only observe */ }
    }
    state.mode = FACTS_MODES.STOPPED;
    save();
    return { reported: true };
  }
  // failed: keep what the server confirmed, so the next run starts there.
  if (Number.isInteger(r.storedLines) && r.storedLines > start.line) {
    state.factsAccepted = true;
    state.factsAnchor = start;
    state.factsVersionSent = TIMELINE_FACTS_VERSION;
    state.hashTag = hashPolicy.tag;
    state.storedLines = r.storedLines;
  }
  save();
  return r.httpStatus === 401 ? { reported: false, status: 401 } : { reported: false, reason: 'retry' };
}

// History sync and backfill (rules 7-9): after the chunk that stored the session, the whole
// transcript's facts go to the history route from line 0, final, with every marker and the
// timeline's agent spans; a 409 resends from the server's line. `timeline` is the plugin-built one,
// posted with factsRejected on a version rejection. Tool names follow the live state's scheme; a
// recorded scheme that differs sends `reset`, and the new scheme is written once the server stored it.
// -> { status: 'attached'|'skipped'|'unavailable'|'forbidden'|'rejected'|'failed'|'withheld', httpStatus? }
export async function deliverHistoryFacts(sessionId, transcriptPath, timeline, sender, deps = {}) {
  const readMarkers = deps.readPermissionMarkers == null ? _readPermissionMarkers : deps.readPermissionMarkers;
  const postSessionTimeline = deps.postSessionTimeline == null ? _postSessionTimeline : deps.postSessionTimeline;
  const recordIssue = deps.recordIssue == null ? _recordIssue : deps.recordIssue;
  const sleep = deps.sleep == null ? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))) : deps.sleep;
  const statePath = factsStatePath(sender.key, sessionId, sender.tenantId);
  const live = readJson(statePath, null);
  const hashPolicy = factsHashPolicy(sender, isKeyedHashTag(live == null ? null : live.hashTag));
  if (hashPolicy.hide && hashPolicy.key == null) return { status: 'withheld' };
  // A live state stored before tags were recorded holds raw names.
  const storedTag = live == null ? null : (live.hashTag != null ? live.hashTag : (live.factsAccepted === true ? RAW_NAMES_TAG : null));
  const reset = storedTag != null && storedTag !== hashPolicy.tag;
  // Built before the first await, so the parsed view is not held while the posts run.
  let window;
  try {
    const whole = readWhole(transcriptPath);
    if (whole == null) return { status: 'failed' };
    let markers = [];
    try { markers = readMarkers(sessionId); } catch { markers = []; }
    const subagents = (timeline.subagents || []).map((a) => ({
      agentId: a.agent_id,
      agentType: a.agent_type == null ? null : a.agent_type,
      firstTs: a.started_at,
      lastTs: a.ended_at,
    }));
    window = Object.assign(windowOf(whole.view, 0), { reset, final: true, markers, subagents });
  } catch {
    return { status: 'failed' };
  }

  let current = sender;
  let renewed = false;
  let retried = false;
  // A 404 after a batch of this session stored is not an older API but a passing fault.
  let storedAny = false;
  for (;;) {
    const r = await uploadTimelineFacts(sessionId, window, current, {
      fetchImpl: deps.fetchImpl,
      postJson: deps.postJson,
      timeoutMs: deps.timeoutMs,
      endpoint: ENDPOINTS.sessionsTimelineFactsHistory,
      hashPolicy,
    });
    // A gap here means the server holds lines past this transcript's end: nothing left to send.
    const attached = r.status === 'stored' || r.status === 'duplicate' || r.status === 'gap';
    // Once the line-0 reset is stored, the server holds only lines of the new scheme.
    const resetStored = reset && r.status !== 'skipped' && r.storedLines > 0;
    if (attached || resetStored) {
      const fresh = readJson(statePath, null);
      if (reset || fresh == null || fresh.hashTag == null) {
        try { writeJsonSecure(statePath, Object.assign(fresh || {}, { hashTag: hashPolicy.tag })); } catch { /* best-effort */ }
      }
    }
    if (attached) return { status: 'attached' };
    if (r.storedLines != null) storedAny = true;
    if (r.status === 'unavailable' && !storedAny) return { status: 'unavailable' };
    if (r.status === 'skipped' || r.status === 'forbidden') return { status: r.status };
    if (r.status === 'version-rejected') {
      const posted = await postSessionTimeline(Object.assign({ sessionId }, timeline, { factsRejected: true }), current, { fetchImpl: deps.fetchImpl, timeoutMs: deps.timeoutMs });
      if (posted != null && posted.reported === true) return { status: 'attached', versionRejected: true };
      return posted != null && posted.status != null
        ? { status: 'failed', httpStatus: posted.status, versionRejected: true }
        : { status: 'failed', versionRejected: true };
    }
    if (r.status === 'rejected') {
      try { recordIssue({ code: DIAGNOSTIC_CODES.QUEUE_FLUSH_HTTP_ERROR, source: deps.source == null ? DIAGNOSTIC_SOURCES.SYNC : deps.source, httpStatus: r.httpStatus }); } catch { /* diagnostics only observe */ }
      return { status: 'rejected' };
    }
    if (r.httpStatus === 401 && !renewed && deps.renewSession != null) {
      renewed = true;
      const next = await deps.renewSession(current).catch(() => null);
      if (next != null) {
        current = next;
        continue;
      }
    }
    if (r.httpStatus !== 401 && !retried) {
      retried = true;
      await sleep(HISTORY_RETRY_BACKOFF_MS);
      continue;
    }
    return r.httpStatus == null ? { status: 'failed' } : { status: 'failed', httpStatus: r.httpStatus };
  }
}

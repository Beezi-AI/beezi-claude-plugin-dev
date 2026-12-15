import { apiBase, ENDPOINTS } from './config.mjs';
import { postJson } from './http.mjs';
import { resolveFetch } from './fetch-compat.mjs';
import { TIMELINE_FACTS_VERSION } from './timeline-facts.mjs';
import crypto from 'crypto';
import { anonymizationFor, kindsOf } from './anonymization.mjs';
import { anonValue } from './anonymize.mjs';

// The only 400 the server answers with a `code`: it does not accept this facts version.
export const TIMELINE_FACTS_VERSION_UNSUPPORTED = 'TIMELINE_FACTS_VERSION_UNSUPPORTED';
export const FACTS_BATCH_MAX_LINES = 2000;
export const FACTS_BATCH_MAX_BYTES = 1024 * 1024;
// The DTO caps per upload.
export const FACTS_MAX_MARKERS = 6000;
export const FACTS_MAX_SUBAGENTS = 1000;
const MAX_RESENDS = 5;
const ENVELOPE_BYTES = 512;
const TIMEOUT_MS_PER_CHUNK = 3000;
const TIMEOUT_CHUNK_BYTES = 256 * 1024;
const MAX_TIMEOUT_MS = 30000;

const bytesOf = (value) => Buffer.byteLength(JSON.stringify(value), 'utf-8');

// The scheme tag of a session whose tool names go as they are; a keyed one is its key's fingerprint.
export const RAW_NAMES_TAG = 'raw';
export const isKeyedHashTag = (tag) => typeof tag === 'string' && tag !== RAW_NAMES_TAG;
// MCP and other custom tools; built-in names, ExitPlanMode and AskUserQuestion included, go as they are.
const isCustomTool = (name) => typeof name === 'string' && name.startsWith('mcp__');

// Keyed when the workspace hides any kind or the session went keyed before, else raw -> { hide, key|null, tag }.
export function factsHashPolicy(sender, keyedBefore) {
  const block = anonymizationFor(sender, sender.tenantId);
  if (keyedBefore !== true && kindsOf(block).length === 0) return { hide: false, key: null, tag: RAW_NAMES_TAG };
  const key = block != null && typeof block.key === 'string' ? block.key : null;
  return { hide: true, key, tag: key == null ? null : crypto.createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 16) };
}

// The same digest in `uses` and in markers, so the server still pairs a prompt with its tool call.
function hashToolNames(lines, markers, policy) {
  if (!policy.hide) return { lines, markers };
  const hash = (name) => (isCustomTool(name) ? anonValue(policy.key, 'tool', name) : name);
  return {
    lines: lines.map((fact) => (fact.uses == null ? fact : Object.assign({}, fact, { uses: fact.uses.map(([id, name]) => [id, hash(name)]) }))),
    markers: markers.map((m) => (isCustomTool(m.toolName) ? Object.assign({}, m, { toolName: hash(m.toolName) }) : m)),
  };
}

// Index of the first fact on physical line `line` or later.
function firstIndexAt(lineNos, line) {
  let i = 0;
  while (i < lineNos.length && lineNos[i] < line) i += 1;
  return i;
}

// The next batch from fact `index` / physical line `from`: at most FACTS_BATCH_MAX_LINES facts and
// FACTS_BATCH_MAX_BYTES serialized. It covers every physical line up to the next batch's first fact.
// Markers and subagents (`reservedBytes`) ride only the last batch; if they do not fit, its last fact moves to one more.
function takeBatch(window, index, from, end, reservedBytes) {
  let j = index;
  let bytes = ENVELOPE_BYTES;
  while (j < window.lines.length && j - index < FACTS_BATCH_MAX_LINES) {
    const size = bytesOf(window.lines[j]) + 1;
    if (j > index && bytes + size > FACTS_BATCH_MAX_BYTES) break;
    bytes += size;
    j += 1;
  }
  if (j === window.lines.length && j - index > 1 && bytes + reservedBytes > FACTS_BATCH_MAX_BYTES) j -= 1;
  const last = j >= window.lines.length;
  const stop = last ? end : window.lineNos[j];
  return { lineCount: stop - from, lines: window.lines.slice(index, j), nextIndex: j, last };
}

async function answerOf(res) {
  try {
    const body = await res.json();
    return body != null && typeof body === 'object' ? body : {};
  } catch {
    return {};
  }
}

function outcome(status, httpStatus, storedLines) {
  const out = { status };
  if (httpStatus != null) out.httpStatus = httpStatus;
  if (storedLines != null) out.storedLines = storedLines;
  return out;
}

// Uploads one window of a session's facts to the live route (or deps.endpoint), one batch at a time.
// window: { fromLine, lineCount, lines, lineNos, reset?, final?, markers?, subagents? } where
// lineNos[i] is the 0-based physical transcript line of lines[i] and lineCount covers every
// physical line of the window, fact-less ones included. reset rides the first batch, final,
// markers and subagents the last. A final window with no lines from fromLine >= 1 is the final
// signal; any other window with no lines posts nothing. A 409 resends from the server's
// storedLines when that falls inside the window. Custom tool names go out as deps.hashPolicy
// (default factsHashPolicy(sender)) says; a keyed policy with no key sends nothing and answers `withheld`.
// -> { status: 'stored'|'duplicate'|'skipped'|'gap'|'version-rejected'|'unavailable'|'rejected'|'forbidden'|'failed'|'withheld',
//      storedLines?, httpStatus? }
export async function uploadTimelineFacts(sessionId, window, sender, deps = {}) {
  const fetchImpl = deps.fetchImpl == null ? resolveFetch() : deps.fetchImpl;
  const post = deps.postJson == null ? postJson : deps.postJson;
  const pastDeadline = deps.pastDeadline == null ? () => false : deps.pastDeadline;
  const policy = deps.hashPolicy == null ? factsHashPolicy(sender, false) : deps.hashPolicy;
  if (policy.hide && policy.key == null) return { status: 'withheld' };
  const end = window.fromLine + window.lineCount;
  if (window.lineCount < 1 && !(window.final === true && window.fromLine >= 1)) return { status: 'duplicate', storedLines: window.fromLine };
  // The marker reader keeps at most 2000, so the cut never binds today.
  const hashed = hashToolNames(window.lines, Array.isArray(window.markers) ? window.markers.slice(-FACTS_MAX_MARKERS) : [], policy);
  window = Object.assign({}, window, { lines: hashed.lines });
  const markers = hashed.markers;
  const subagents = Array.isArray(window.subagents) ? window.subagents.slice(0, FACTS_MAX_SUBAGENTS) : [];
  const reserved = (markers.length > 0 ? bytesOf(markers) : 0) + (subagents.length > 0 ? bytesOf(subagents) : 0);
  const url = `${apiBase()}${deps.endpoint == null ? ENDPOINTS.sessionsTimelineFacts : deps.endpoint}`;

  let from = window.fromLine;
  let index = firstIndexAt(window.lineNos, from);
  let reset = window.reset === true && from === 0;
  let resends = 0;
  let stored = null;
  for (;;) {
    if (pastDeadline()) return outcome('failed', null, stored);
    const batch = takeBatch(window, index, from, end, reserved);
    const body = { sessionId, factsVersion: TIMELINE_FACTS_VERSION, fromLine: from, lineCount: batch.lineCount, lines: batch.lines };
    if (reset) body.reset = true;
    if (batch.last) {
      if (window.final === true) body.final = true;
      if (markers.length > 0) body.markers = markers;
      if (subagents.length > 0) body.subagents = subagents;
    }
    let res;
    try {
      // 3 s per started 256 KiB of body, at most 30 s, unless the caller gives its own.
      const timeoutMs = deps.timeoutMs != null
        ? deps.timeoutMs
        : Math.min(MAX_TIMEOUT_MS, TIMEOUT_MS_PER_CHUNK * Math.ceil(bytesOf(body) / TIMEOUT_CHUNK_BYTES));
      res = await post(url, sender, body, { fetchImpl, timeoutMs });
    } catch {
      return outcome('failed', null, stored);
    }
    const status = Number(res.status);
    const answer = await answerOf(res);
    if (status >= 200 && status < 300) {
      // History only: the server holds no such session, so no batch of it can land (rule 7).
      if (answer.status === 'skipped') return outcome('skipped', null, 0);
      stored = Number.isInteger(answer.storedLines) ? answer.storedLines : from + batch.lineCount;
      // The server already holds lines past this batch: go on from its line, as a 409 does.
      if (answer.status === 'duplicate' && !batch.last && stored > from + batch.lineCount) {
        if (stored >= end) return outcome(stored === end ? 'duplicate' : 'gap', null, stored);
        from = stored;
        index = firstIndexAt(window.lineNos, stored);
        reset = false;
        continue;
      }
      // Only the last batch carries the markers, so only its answer says whether they were stored (rule 6).
      if (batch.last) return outcome(answer.status === 'duplicate' ? 'duplicate' : 'stored', null, stored);
      reset = false;
      from += batch.lineCount;
      index = batch.nextIndex;
      continue;
    }
    if (status === 409) {
      const n = answer.storedLines;
      if (!Number.isInteger(n)) return outcome('failed', status, stored);
      // The lines are stored, but maybe by an earlier attempt with fewer markers: not a `stored` answer (rule 6).
      if (n === end) return outcome('duplicate', null, n);
      if (n < window.fromLine || n > end) return outcome('gap', null, n);
      if (resends >= MAX_RESENDS) return outcome('failed', status, stored);
      resends += 1;
      from = n;
      index = firstIndexAt(window.lineNos, n);
      reset = false;
      continue;
    }
    if (status === 400) {
      return outcome(answer.code === TIMELINE_FACTS_VERSION_UNSUPPORTED ? 'version-rejected' : 'rejected', status, stored);
    }
    if (status === 403) return outcome('forbidden', status, stored);
    if (status === 404) return outcome('unavailable', status, stored);
    if (status === 401 || status === 408 || status === 429 || status >= 500 || !(status >= 400)) {
      return outcome('failed', status, stored);
    }
    return outcome('rejected', status, stored);
  }
}

import fs from 'fs';
import path from 'path';
import { currentBranch, resolveOriginRemote } from './git.mjs';
import { readCheckoutEvents, buildBranchTimeline, branchAt as branchAtReflog } from './reflog.mjs';
import { resolveRepoRoot } from './repo-timeline.mjs';
import {
  buildTaskDescriptionMap,
  createWorkflowNameResolver,
} from './subagents.mjs';
import { claimIntervals, mergeIntervals, subtractIntervals, totalMs } from './active-time.mjs';
import { loadRepoMap, saveRepoMap, upsertRootIfChanged, knownOrigin, originFromGitConfig, normPath } from './repo-map.mjs';
import { gitFileStamps, headBranchFromFiles, originCacheable } from './git-files.mjs';
import { gitAnsweredRoot } from './repo-root-fast.mjs';
import { claudeMdLines } from './claude-md.mjs';

// Stand-in "remote" for work with no git origin behind it — a directory that isn't a repo, or a
// repo with no origin. Only the folder name travels, never the path around it, and the `local:`
// prefix keeps it from ever canonicalizing onto a real remote server-side.
function localRemote(dir) {
  if (!dir) return null;
  const name = path.basename(dir);
  return name ? `local:${name}` : null;
}

// Server-side DTO caps. One over-long field 400s the whole request (and on the batch route the
// whole 50-session chunk), so clamp at the source. `remote` is deliberately NOT clamped: a
// truncated remote would fabricate a bogus repo key — let it be rejected honestly.
const clamp = (value, max) =>
  typeof value === 'string' && value.length > max ? value.slice(0, max) : value;
const BRANCH_MAX = 255;
const AGENT_NAME_MAX = 200;
const AGENT_TYPE_MAX = 100;

// The machine's IANA timezone (e.g. Europe/Kyiv). Snapshotted per checkpoint so the server can
// bucket this session's activity in the user's local time even if they later travel. Null when
// the runtime can't resolve one — the field is then omitted from the payload.
function detectTimezone() {
  try {
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return timeZone == null ? null : timeZone;
  } catch {
    return null;
  }
}

// Repo resolution for one checkpoint; saveMap() writes the repo map only when this run changed it.
// `savedGitCache` is the session state's gitCache (absent on a fresh session).
export function createRepoResolver(gitImpl, runCache, savedGitCache) {
  // Memoized git shell-outs for this checkpoint: dir→root, root→remote, root→reflog/HEAD.
  const rootCache = new Map();
  const remoteCache = new Map();
  const timelineCache = new Map();
  const claudeMdCache = new Map();

  // Persisted known-root map: seeds resolution (prefix match) and gets refreshed with any root→origin
  // we learn this checkpoint. A best-effort hint — a load failure yields an empty map, not a throw.
  const map = loadRepoMap();
  let mapDirty = false;

  // One per run (the audit shares the run's): fastRepoRoot spends one rev-parse per real repo root.
  const gitRoots = runCache == null || runCache.gitRoots == null ? new Map() : runCache.gitRoots;
  const repoRootOf = (dir) => resolveRepoRoot(gitImpl, dir, rootCache, map, gitRoots);

  // The git-free shortcuts below apply only to a root git itself answered for this run: a checkout git
  // refuses (dubious ownership, no git on PATH) keeps today's '(unknown)' branch and fallback origin.
  // The audit run (runCache) memoizes git across sessions and never saves the cache, so it skips them.
  // Stamps are taken once per root, BEFORE git reads the files, so a change during the read is seen next turn.
  const stampCache = new Map();
  const stampsOf = (root) => {
    if (!stampCache.has(root)) stampCache.set(root, runCache == null && gitAnsweredRoot(gitRoots, root) ? gitFileStamps(root) : null);
    return stampCache.get(root);
  };
  // `gitCache` (from session state) keeps git's own reflog and origin answers per root with the
  // stamp of the file each came from; an unchanged file means git would answer the same.
  const gitCache = Object.assign({}, savedGitCache);
  let gitCacheDirty = false;
  // cachedFor: the root's stamp of `file` ('logs' | 'config') and its cache entry when that stamp is unchanged.
  const cachedFor = (root, file) => {
    const stamps = stampsOf(root);
    const stamp = stamps == null ? null : stamps[file];
    const entry = gitCache[normPath(root)];
    const same = stamp != null && entry != null && JSON.stringify(entry[file]) === JSON.stringify(stamp);
    return { stamp, hit: same ? entry : null };
  };
  const remember = (root, fields) => {
    const key = normPath(root);
    gitCache[key] = Object.assign({}, gitCache[key], fields);
    gitCacheDirty = true;
  };

  const branchOf = (root, ms) => {
    if (!root) return '(unknown)';
    let entry = timelineCache.get(root);
    if (!entry) {
      const logs = cachedFor(root, 'logs');
      let timeline = null;
      let headBranch = '(unknown)';
      if (logs.hit != null && Array.isArray(logs.hit.events)) {
        timeline = buildBranchTimeline(logs.hit.events);
      } else {
        try {
          const events = readCheckoutEvents(gitImpl, root);
          timeline = buildBranchTimeline(events);
          if (logs.stamp != null) remember(root, { logs: logs.stamp, events });
        } catch { /* no reflog */ }
      }
      // Always resolve current HEAD too: it's the fallback for any line lacking a
      // timestamp even when a reflog timeline exists (otherwise those bill to '(unknown)').
      const fileBranch = stampsOf(root) == null ? undefined : headBranchFromFiles(root);
      if (fileBranch !== undefined) headBranch = fileBranch;
      else {
        try { headBranch = currentBranch(root, gitImpl) || '(unknown)'; } catch { /* keep '(unknown)' */ }
      }
      entry = { timeline, headBranch };
      timelineCache.set(root, entry);
    }
    return (entry.timeline && ms != null) ? branchAtReflog(entry.timeline, ms) : entry.headBranch;
  };

  const resolveRemote = (root) => {
    if (!root) return null;
    if (remoteCache.has(root)) return remoteCache.get(root);
    const config = cachedFor(root, 'config');
    let r;
    if (config.hit != null && typeof config.hit.origin === 'string') {
      r = config.hit.origin;
    } else {
      // git first (authoritative), then a git-free .git/config parse (rescues dubious-ownership), then
      // the persisted map (rescues a fully-blocked git binary).
      r = resolveOriginRemote(gitImpl, root);
      // Cached only when the repo's config alone yields git's answer and no [include] pulls in an unstamped file.
      if (r && config.stamp != null && originFromGitConfig(root) === r && originCacheable(root)) remember(root, { config: config.stamp, origin: r });
      if (!r) r = originFromGitConfig(root);
      if (!r) r = knownOrigin(root, map);
    }
    // Remember any origin we learn; the map is rewritten only when it actually changed.
    if (r && upsertRootIfChanged(map, root, r)) mapDirty = true;
    remoteCache.set(root, r);
    return r;
  };

  // Read per root, not per segment: repo-hopping splits one window into several segments against
  // the same checkout, and the file cannot change meaningfully inside a single checkpoint.
  const resolveClaudeMdLines = (root) => {
    if (!root) return null;
    if (claudeMdCache.has(root)) return claudeMdCache.get(root);
    const lines = claudeMdLines(root);
    claudeMdCache.set(root, lines);
    return lines;
  };

  return {
    repoRootOf,
    branchOf,
    resolveRemote,
    claudeMdLinesOf: resolveClaudeMdLines,
    // The cache object to save with the cursor, or null when this run learned nothing new.
    dirtyGitCache() {
      return gitCacheDirty ? gitCache : null;
    },
    saveMap() {
      if (mapDirty) {
        try { saveRepoMap(map); } catch { /* best-effort */ }
      }
    },
  };
}

// Emits the main-transcript segments, then each subagent file's. Subagent API errors are appended
// to `apiErrorEvents`; statePatch holds only the changed agentCursors / agentFiles / coveredIntervals.
export function emitAllSegments({
  sessionId: session_id, transcriptPath: transcript_path, cwd, state, startCursor, importMode, delta, apiErrorEvents,
  sessionName, emit, stamp, resolver, computeDelta, transcriptMemo, skipped,
}) {
  const { billingFields, usageStamp } = stamp;
  const { repoRootOf, branchOf, resolveRemote } = resolver;
  const resolveClaudeMdLines = resolver.claudeMdLinesOf;
  const { segments } = delta;
  let enqueued = 0;
  // The last enqueued payload becomes the "anchor" we can replay to push a later rename.
  let lastPayload = null;
  const timezone = detectTimezone();

  // Wall clock already billed for this session, as merged [startMs, endMs) intervals. The main
  // transcript and every subagent transcript cover the SAME stretch of clock — the parent blocks on
  // the Task tool_use while its agents run, and parallel agents overlap each other — so a segment
  // may only bill the part no earlier segment claimed. Summing them instead multiplied a session's
  // reported time by roughly (1 + number of parallel agents). Persisted across checkpoints because
  // a subagent's lines can land in a later window than the main lines covering the same minutes.
  // Under startCursor the emitted window is disjoint in line space from what the server holds, so its
  // clock is time the server never billed. Seeding from local state would zero the duration on a
  // re-send whose narrow rows then get superseded away — the time would vanish from the aggregate.
  const seedIntervals = startCursor == null && Array.isArray(state.coveredIntervals) ? state.coveredIntervals : [];
  let covered = mergeIntervals(seedIntervals);
  let coveredDirty = false;
  const claim = (intervals) => {
    if (intervals == null || !intervals.length) return;
    covered = claimIntervals(covered, intervals);
    coveredDirty = true;
  };

  const enqueueSegments = (segs, segmentScope, extra = null, { includeContext = true, widen = true } = {}) => {
    // Range of the dropped segments so far, folded into the next payload we do send — the cursor
    // consumes them either way, and a line in no payload is a hole coverage can never step over.
    // Per call: the main transcript and each subagent file number their lines independently.
    let carryFrom = null;
    for (const seg of segs) {
      // Main-transcript segments run through here first and so keep their full span; subagents bill
      // only the residual. Deterministic, and it puts the time on the thread that was blocked for
      // the whole fan-out. A computeDelta without interval tracking (an injected double) keeps its
      // own scalar rather than silently zeroing.
      const intervals = Array.isArray(seg.activeIntervals) ? seg.activeIntervals : null;
      const durationSec = intervals
        ? Math.round(totalMs(subtractIntervals(intervals, covered)) / 1000)
        : seg.stats.duration_sec;
      // No model entry: the server stores nothing for it, so sending it would leave a coverage hole.
      const noModel = Object.keys(seg.stats.models).length === 0;
      if ((seg.stats.token_total === 0 && durationSec === 0) || noModel) {
        if (carryFrom == null) carryFrom = seg.fromLine;
        claim(intervals);
        continue;
      }
      const resolvedRemote = resolveRemote(seg.repoRoot);
      const remote = resolvedRemote == null ? localRemote(seg.repoRoot == null ? cwd : seg.repoRoot) : resolvedRemote;
      // Nothing left to name the work by — only reachable when the session has no cwd either.
      if (!remote) {
        if (carryFrom == null) carryFrom = seg.fromLine;
        skipped.noRemote += 1;
        continue;
      }
      // Widens the claimed span only; every stat below stays this segment's own.
      const fromLine = carryFrom == null || !widen ? seg.fromLine : Math.min(carryFrom, seg.fromLine);
      // A single write failure must not abort the window (which would leave the cursor
      // unadvanced and re-process everything forever) — skip that segment and continue.
      // A subagent's context window is not the session's — its context fields never ship.
      const { context_peak_tokens, context_final_tokens, context_final_model, ...statsSansContext } = seg.stats;
      const stats = includeContext ? seg.stats : statsSansContext;
      // Reported off the segment's own repo root, so a session that spans repositories describes
      // the CLAUDE.md each part of it actually ran under.
      const mdLines = resolveClaudeMdLines(seg.repoRoot);
      try {
        const payload = {
          segmentId: `${segmentScope}:${fromLine}-${seg.toLine}`,
          sessionId: session_id,
          remote,
          branch: clamp(seg.branch, BRANCH_MAX),
          from_line: fromLine,
          to_line: seg.toLine,
          ...billingFields,
          ...usageStamp,
          session_name: sessionName,
          ...(timezone ? { timezone } : {}),
          ...(mdLines != null ? { claude_md_lines: mdLines } : {}),
          ...(extra || {}),
          ...stats,
          duration_sec: durationSec,
        };
        const queued = emit(payload);
        carryFrom = null;
        // Claim only what actually reached the queue: a failed write must not swallow the window
        // for every later segment too.
        claim(intervals);
        lastPayload = queued;
        enqueued += 1;
      } catch {
        carryFrom = fromLine;
        skipped.emitFailed += 1; /* keep going; the cursor still advances below */
      }
    }
  };
  enqueueSegments(segments, session_id);

  // Subagent turns live in <transcriptDir>/<sessionId>/subagents/agent-*.jsonl and never
  // appear in the main transcript, so each agent file gets its own delta window with its
  // own cursor. Line numbers are per-file: scope the segmentId by agent id so they can't
  // collide with main-transcript segments (or each other) on the server upsert.
  // Restarted from 0 under startCursor: there is no per-agent coverage to resume from, and a full
  // re-send is the WIDE direction, which the server's containment supersede absorbs.
  const agentCursors = startCursor != null || state.agentCursors == null ? {} : state.agentCursors;
  let agentCursorsDirty = false;
  // Size and mtime of each agent file, stat'ed BEFORE its last read and saved with its cursor. A
  // finished agent's file never changes again, yet every checkpoint re-parsed it whole; one that
  // matches its saved stat (and has a cursor) is skipped. The stat must be the pre-read one: a stat
  // taken after the read could cover lines appended after the read and skip them for good. Agent
  // spans do not depend on the skip: the facts worker reads agent files itself.
  const agentFiles = startCursor != null || state.agentFiles == null ? {} : Object.assign({}, state.agentFiles);
  let agentFilesDirty = false;
  // Each subagent's display name is the `description` of the Task block that spawned it; join via
  // the meta.json toolUseId. Built at most once (single main-transcript scan) for all subagents,
  // and only when an agent with something to report needs it: the scan reads the WHOLE main
  // transcript, which an anchored run otherwise never does.
  let taskDescriptions = null;
  const taskDescriptionOf = (toolUseId) => {
    if (taskDescriptions == null) taskDescriptions = buildTaskDescriptionMap(transcript_path, { transcriptMemo });
    return taskDescriptions.get(toolUseId);
  };
  const workflowNameOf = createWorkflowNameResolver(transcript_path, session_id);
  const agentTranscripts = transcriptMemo.subagents(transcript_path, session_id);
  for (const { agentId, path: agentPath, workflowId, agentType, spawnDepth, toolUseId } of agentTranscripts) {
    const agentFrom = agentCursors[agentId] == null ? 0 : agentCursors[agentId];
    let agentStat = null;
    try {
      const st = fs.statSync(agentPath);
      agentStat = { size: st.size, mtimeMs: st.mtimeMs };
    } catch { agentStat = null; } // unknown: read it as before
    const seen = agentFiles[agentId];
    const unchanged = agentStat != null && seen != null
      && seen.size === agentStat.size && seen.mtimeMs === agentStat.mtimeMs;
    if (unchanged && agentCursors[agentId] != null) continue;
    let agentDelta;
    try {
      // The memo parses the whole agent file and keeps its timestamps for the timeline's span.
      agentDelta = computeDelta(agentPath, agentFrom, { cwd, repoRootOf, branchAt: branchOf, readRecords: transcriptMemo.agent });
    } catch { continue; }
    // Saved on every checkpoint that read the file, even when its cursor did not move.
    if (agentStat != null && !unchanged) {
      agentFiles[agentId] = agentStat;
      agentFilesDirty = true;
    }
    // A workflow agent has no spawning Task block, so its run's state file names it instead.
    const workflowName = workflowNameOf(workflowId, agentId);
    const taskDescription = toolUseId && workflowName == null && agentDelta.segments.length > 0
      ? taskDescriptionOf(toolUseId)
      : null;
    enqueueSegments(agentDelta.segments, `${session_id}:${agentId}`, {
      is_subagent: true,
      agent_id: agentId,
      agent_type: clamp(agentType, AGENT_TYPE_MAX),
      agent_name: workflowName != null
        ? clamp(workflowName, AGENT_NAME_MAX)
        : (toolUseId ? clamp(taskDescription == null ? null : taskDescription, AGENT_NAME_MAX) : null),
      spawn_depth: spawnDepth,
      // A live window widened over a branch change crosses the boundary sync splits at, so no sync window
      // contains it and the server keeps both. Imports stay wide, to contain live rows stored before this.
    }, { includeContext: false, widen: importMode });
    // A subagent that dies on an API error never ends the main turn, so no StopFailure fires
    // for it — its transcript is the only place that failure is recorded.
    apiErrorEvents.push(...(agentDelta.apiErrorEvents == null ? [] : agentDelta.apiErrorEvents));
    if (agentDelta.nextCursor !== agentFrom) {
      agentCursors[agentId] = agentDelta.nextCursor;
      agentCursorsDirty = true;
    }
  }

  const statePatch = {};
  if (agentCursorsDirty) statePatch.agentCursors = agentCursors;
  if (agentFilesDirty) statePatch.agentFiles = agentFiles;
  if (coveredDirty) statePatch.coveredIntervals = covered;
  return { enqueued, lastPayload, statePatch };
}

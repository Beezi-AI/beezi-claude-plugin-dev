import { computeSessionTimeline } from './session-timeline.mjs';
import { enqueueOutbox, OUTBOX_KINDS } from './outbox.mjs';
import { markPrivate } from './anonymization.mjs';

// One API error event as the error payload; both the outbox item and the import's sessionErrors carry it.
export function buildErrorPayload(session_id, event) {
  const errorPayload = {
    sessionId: session_id,
    error: event.error,
    errorDetails: null,
    lastAssistantMessage: event.text,
    occurredAt: event.occurredAt == null ? new Date().toISOString() : event.occurredAt,
  };
  // The line's exact reset, when it has one. The server measures blocked time as
  // resets_at - occurred_at, and a weekly limit's text ("resets Oct 23, 11pm") gave it none.
  if (event.resetsAt != null) errorPayload.resetsAt = event.resetsAt;
  return errorPayload;
}

// The errors, the timeline and the usage snapshot as outbox items. statePatch may hold timelineAt
// and sentTimelineSig.
export function writeOutboxItems({
  sessionId: session_id, transcriptPath: transcript_path, senders, kindMap, apiErrorEvents,
  timelineDue, utilization, state, transcriptMemo, nowMs,
}) {
  // Every target gets its outbox items: enqueueing needs no token.
  let outboxed = 0;
  const statePatch = {};
  // Each outbox write is guarded, so an error-report problem can't break the checkpoint. This is
  // also the safety net for a StopFailure hook that never fired: the server keys on session+error+minute and both
  // paths stamp the transcript line's timestamp, so the two collapse onto one row.
  for (const event of apiErrorEvents) {
    const errorPayload = buildErrorPayload(session_id, event);
    // One item per error and target; the same error seen again overwrites its own file.
    for (const s of senders) {
      try {
        enqueueOutbox(s.key, { kind: OUTBOX_KINDS.ERROR, tenantId: s.tenantId, sessionId: session_id, payload: markPrivate(errorPayload, kindMap) });
        outboxed += 1;
      } catch { /* best-effort */ }
    }
  }

  // The activity timeline is whole-session, so it's re-derived from the full transcript and shipped
  // only at turn-ends (Stop / SessionEnd) — not on the frequent PostToolUse:Bash path. Skip the item
  // when the derived content is identical to the last one we sent (a Stop with no new activity), so
  // we don't re-upsert the same growing jsonb every turn. Best-effort: a failure must never break the
  // checkpoint. A Stop on a large transcript computes it only on a cadence (timelineDue, decided in checkpoint.mjs), and
  // the snapshot block below follows the same decision.
  if (timelineDue) {
    try {
      const timeline = computeSessionTimeline(transcript_path, session_id, { transcriptMemo });
      // The cadence clock: when this session's timeline was last derived, posted or not.
      statePatch.timelineAt = nowMs;
      if (timeline && (timeline.periods.length > 0 || timeline.subagents.length > 0 || timeline.plan_events.length > 0)) {
        // The sender list is part of the signature so a newly answered workspace still gets the timeline.
        const senderSig = senders.map((s) => `${s.key}:${s.tenantId}`).sort().join(',');
        const sig = `${JSON.stringify(timeline.periods)}|${JSON.stringify(timeline.subagents)}|${JSON.stringify(timeline.plan_events)}|${senderSig}`;
        if (sig !== state.sentTimelineSig) {
          // Remembered once every target's item is written, not once it is sent: the worker owns
          // delivery now. A permanent 4xx there leaves the server on the previous timeline until
          // this session's timeline changes again (accepted in the plan).
          let written = true;
          for (const s of senders) {
            try {
              enqueueOutbox(s.key, { kind: OUTBOX_KINDS.TIMELINE, tenantId: s.tenantId, sessionId: session_id, payload: { sessionId: session_id, ...timeline } });
              outboxed += 1;
            } catch { written = false; }
          }
          if (written) {
            statePatch.sentTimelineSig = sig;
          }
        }
      }
    } catch { /* best-effort */ }

    // Fleet utilization snapshot — deduped by (account, fetchedAt); best-effort like the
    // timeline. StopFailure also runs with emitTimeline, so a turn that died on a rate-limit
    // error still ships its snapshot — the moment it matters most.
    if (utilization) {
      // One snapshot item per account: its targets are that account's sender workspaces, and the
      // sample is the usage reading this checkpoint already stamped.
      const targetsByKey = new Map();
      for (const s of senders) {
        if (!targetsByKey.has(s.key)) targetsByKey.set(s.key, []);
        targetsByKey.get(s.key).push(s.tenantId);
      }
      for (const [key, targets] of targetsByKey) {
        try {
          enqueueOutbox(key, { kind: OUTBOX_KINDS.SNAPSHOT, tenantId: null, targets, sample: utilization });
          outboxed += 1;
        } catch { /* best-effort */ }
      }
    }
  }

  return { outboxed, statePatch };
}

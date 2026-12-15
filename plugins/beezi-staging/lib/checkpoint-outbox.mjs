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

// The errors, the timeline-facts pointer and the usage snapshot as outbox items. Returns how many were written.
export function writeOutboxItems({
  sessionId: session_id, transcriptPath: transcript_path, senders, kindMap, apiErrorEvents,
  emitTimeline, final, utilization,
}) {
  // Every target gets its outbox items: enqueueing needs no token.
  let outboxed = 0;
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

  // The timeline is built from per-line facts the upload worker reads from the transcript itself
  // (lib/timeline-facts-delivery.mjs); the hook only names the session, once per workspace. The
  // SessionEnd pointer is `final`: the server builds that session's timeline at once.
  if (emitTimeline) {
    for (const s of senders) {
      try {
        enqueueOutbox(s.key, {
          kind: OUTBOX_KINDS.FACTS,
          tenantId: s.tenantId,
          sessionId: session_id,
          payload: { sessionId: session_id, transcriptPath: transcript_path, final },
        });
        outboxed += 1;
      } catch { /* best-effort: the next turn end writes it again */ }
    }

    // Fleet utilization snapshot — deduped by (account, fetchedAt); best-effort like the
    // pointer. StopFailure also runs with emitTimeline, so a turn that died on a rate-limit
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

  return outboxed;
}

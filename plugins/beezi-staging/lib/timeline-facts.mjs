import { isTimingAnchor, isWakeLine } from './delta.mjs';
import {
  PERMISSION_DECLINED_PREFIX,
  fileEditsOn,
  hasExitPlanMode,
  hasSkillMatching,
  isExcludedPlanSkill,
  isPlanningSkill,
  isRealUserPrompt,
  isTaskNotification,
  permissionModeOf,
} from './session-timeline.mjs';

export const TIMELINE_FACTS_VERSION = 1;

/**
 * @typedef {object} ClaudeFact
 * @property {string} [ts] raw line.timestamp
 * @property {1} [pmLine] type permission-mode line
 * @property {string} [mode] permissionModeOf
 * @property {1} [anchor] isTimingAnchor
 * @property {1} [prompt] isRealUserPrompt
 * @property {1} [notif] isTaskNotification
 * @property {1} [wake] isWakeLine
 * @property {[id: string|null, name: string][]} [uses] tool_use blocks with a string name
 * @property {[toolUseId: string|null, declined: 0|1][]} [results] tool_result blocks of user lines
 * @property {1} [planSkill] hasSkillMatching isPlanningSkill
 * @property {1} [execSkill] hasSkillMatching isExcludedPlanSkill
 * @property {1} [planEdit] fileEditsOn plan
 * @property {1} [otherEdit] fileEditsOn other
 * @property {1} [exitPlan] hasExitPlanMode
 */

/** @returns {ClaudeFact} */
export function factOfLine(line) {
  const fact = {};
  if (line == null) return fact;
  if (line.timestamp) fact.ts = line.timestamp;
  if (line.type === 'permission-mode') fact.pmLine = 1;
  const mode = permissionModeOf(line);
  if (mode !== null) fact.mode = mode;
  if (isTimingAnchor(line)) fact.anchor = 1;
  if (isRealUserPrompt(line)) fact.prompt = 1;
  if (isTaskNotification(line)) fact.notif = 1;
  if (isWakeLine(line)) fact.wake = 1;

  const content = line.message == null ? undefined : line.message.content;
  if (Array.isArray(content)) {
    const uses = [];
    const results = [];
    for (const b of content) {
      if (b == null) continue;
      if (b.type === 'tool_use' && typeof b.name === 'string') {
        uses.push([typeof b.id === 'string' ? b.id : null, b.name]);
      } else if (b.type === 'tool_result' && line.type === 'user') {
        const declined = typeof b.content === 'string' && b.content.indexOf(PERMISSION_DECLINED_PREFIX) === 0;
        results.push([typeof b.tool_use_id === 'string' ? b.tool_use_id : null, declined ? 1 : 0]);
      }
    }
    if (uses.length > 0) fact.uses = uses;
    if (results.length > 0) fact.results = results;
  }

  if (hasSkillMatching(line, isPlanningSkill)) fact.planSkill = 1;
  if (hasSkillMatching(line, isExcludedPlanSkill)) fact.execSkill = 1;
  const edits = fileEditsOn(line);
  if (edits.plan) fact.planEdit = 1;
  if (edits.other) fact.otherEdit = 1;
  if (hasExitPlanMode(line)) fact.exitPlan = 1;
  return fact;
}

/** @returns {ClaudeFact[]} */
export function factsOf(lines) {
  return lines.map(factOfLine);
}

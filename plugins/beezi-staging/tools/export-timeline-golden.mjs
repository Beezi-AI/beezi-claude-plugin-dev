// Usage: node plugins/beezi/tools/export-timeline-golden.mjs <outDir>   (writes <outDir>/<name>.json per scenario)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computeSessionTimeline, timestampsOf } from '../lib/session-timeline.mjs';
import { readTranscript } from '../lib/transcript-reader.mjs';
import { listSubagentTranscripts } from '../lib/subagents.mjs';
import { TIMELINE_FACTS_VERSION, factsOf } from '../lib/timeline-facts.mjs';

const outDir = process.argv[2];
if (!outDir) {
  console.error('usage: node export-timeline-golden.mjs <outDir>');
  process.exit(2);
}

const BASE_MS = Date.parse('2026-07-14T10:00:00.000Z');
const ts = (sec) => new Date(BASE_MS + sec * 1000).toISOString();
const u = (text, sec, extra = {}) => ({ type: 'user', message: { content: text }, timestamp: ts(sec), ...extra });
const a = (text, sec, extra = {}) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] }, timestamp: ts(sec), ...extra });
const use = (id, name, input, sec) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] }, timestamp: ts(sec) });
const result = (id, content, sec, extra = {}) => ({
  type: 'user',
  toolUseResult: {},
  message: { content: [{ type: 'tool_result', tool_use_id: id, content, ...extra }] },
  timestamp: ts(sec),
});
const mode = (permissionMode) => ({ type: 'permission-mode', permissionMode });
const marker = (sec, toolName = 'Bash', permissionMode = 'default') => ({ ts: BASE_MS + sec * 1000, toolName, permissionMode });
const agent = (id, agentType, secs, extra = {}) => ({
  id,
  agentType,
  lines: secs.map((s) => ({ type: 'assistant', timestamp: typeof s === 'number' ? ts(s) : s })),
  ...extra,
});
const HOUR = 3600;
const DECLINED = "The user doesn't want to proceed with this tool use. The tool use was rejected.";

const SCENARIOS = [
  {
    name: 'basic-with-subagent',
    lines: [
      u('do X', 0), a('ok', 10), mode('plan'), a('planning', 30), mode('default'),
      { type: 'user', toolUseResult: { stdout: '' }, message: { content: [{ type: 'tool_result', content: 'ok' }] }, timestamp: ts(40) },
      a('more', 60), u('next', 600), a('resume', 610), a('after idle', 1000),
    ],
    agents: [agent('agent-abc', 'Explore', [100, 200])],
  },
  {
    name: 'workflow-subagent',
    lines: [u('go', 0), a('x', 20), a('y', 40)],
    agents: [agent('agent-w1', 'workflow-subagent', [1200, 1400], { workflow: 'wf_abc123' }), agent('agent-top', 'Explore', [10, 30])],
  },
  {
    name: 'lead-in-drop',
    lines: [
      { type: 'attachment', timestamp: ts(-3000) },
      { type: 'user', isMeta: true, message: { content: '<system-reminder>ctx</system-reminder>' }, timestamp: ts(-2990) },
      { type: 'queue-operation', timestamp: ts(-2900) },
      mode('plan'),
      u('first real prompt', 0), a('hello', 15), a('done', 40),
    ],
  },
  {
    name: 'no-timestamp-lead-and-malformed-line',
    lines: ['{not json', { type: 'summary', summary: 'x' }, u('hi', 0), a('a', 20), '', a('b', 45)],
  },
  {
    name: 'break-exactly-six-hours',
    lines: [u('start', 0), a('a', 10), u('back next day', 10 + 6 * HOUR), a('b', 20 + 6 * HOUR)],
  },
  {
    name: 'break-just-under-six-hours',
    lines: [u('start', 0), a('a', 10), u('back', 10 + 6 * HOUR - 1), a('b', 20 + 6 * HOUR)],
  },
  {
    name: 'idle-gap-boundary-300s',
    lines: [u('s', 0), a('299s gap', 299), a('exactly 300s gap', 599), a('301s gap', 900), a('tail', 910)],
  },
  {
    name: 'interrupt-and-notification',
    lines: [
      u('long task', 0), a('working', 20),
      { type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] }, timestamp: ts(200) },
      { type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] }, timestamp: ts(260) },
      a('bg', 300),
      u('<task-notification>agent done</task-notification>', 900),
      { type: 'user', message: { content: [{ type: 'text', text: '  <task-notification>block form</task-notification>' }] }, timestamp: ts(1500) },
      a('wrap up', 1510), u('thanks', 1600),
    ],
  },
  {
    name: 'ignored-line-types',
    lines: [
      u('go', 0), a('work', 20),
      u('<local-command-caveat>x</local-command-caveat>', 21),
      u('<command-name>/clear</command-name>', 22),
      { type: 'system', subtype: 'local_command', timestamp: ts(23) },
      { type: 'user', isMeta: true, message: { content: 'Continue from where you left off.' }, timestamp: ts(24) },
      { type: 'user', isCompactSummary: true, message: { content: 'summary' }, timestamp: ts(25) },
      { type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] }, timestamp: ts(26) },
      a('real work', 60),
      use('toolu_p1', 'Bash', {}, 70),
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_p1', is_error: true, content: 'Tool permission request failed: stream closed' }] }, timestamp: ts(70 + 18 * HOUR) },
      { type: 'system', subtype: 'away_summary', timestamp: ts(70 + 19 * HOUR) },
      { type: 'attachment', timestamp: ts(70 + 20 * HOUR) },
    ],
  },
  {
    name: 'user-decisions',
    lines: [
      u('ask me things', 0),
      use('toolu_q', 'AskUserQuestion', {}, 10), result('toolu_q', 'answer', 400),
      use('toolu_x', 'ExitPlanMode', {}, 410), result('toolu_x', 'approved', 1000),
      use('toolu_b', 'Bash', {}, 1010), result('toolu_b', DECLINED, 1700),
      use('toolu_e', 'Bash', {}, 1710), result('toolu_e', 'Exit code 1', 2500, { is_error: true }),
      use('toolu_d', 'ExitPlanMode', {}, 2510), result('toolu_d', DECLINED, 2600),
      use('toolu_ab', 'AskUserQuestion', {}, 2610), result('toolu_ab', 'late', 2610 + 7 * HOUR),
    ],
  },
  {
    name: 'permission-marker-snap',
    lines: [u('run it', 0), use('toolu_b1', 'Bash', {}, 30), result('toolu_b1', 'done', 30 + 22 * 60)],
    markers: [marker(27)],
  },
  {
    name: 'permission-marker-after-anchor',
    lines: [u('run it', 0), use('toolu_b1', 'Bash', {}, 30), result('toolu_b1', 'done', 30 + 22 * 60)],
    markers: [marker(35)],
  },
  {
    name: 'permission-marker-too-fast',
    lines: [u('run it', 0), use('toolu_b1', 'Bash', {}, 30), result('toolu_b1', 'done', 30 + 22 * 60)],
    markers: [marker(30 + 22 * 60 - 0.5), marker(30 + 22 * 60 - 0.9)],
  },
  {
    name: 'permission-marker-exactly-one-second',
    lines: [u('run it', 0), use('toolu_b1', 'Bash', {}, 30), result('toolu_b1', 'done', 30 + 22 * 60)],
    markers: [marker(30 + 22 * 60 - 1)],
  },
  {
    name: 'permission-marker-outside-span',
    lines: [u('run it', 0), use('toolu_b1', 'Bash', {}, 30), result('toolu_b1', 'done', 30 + 22 * 60)],
    markers: [marker(-60), marker(30 + 22 * 60), marker(30 + 22 * 60 + 90)],
  },
  {
    name: 'permission-marker-unattended-and-decision-tool',
    lines: [u('run it', 0), use('toolu_b1', 'Bash', {}, 30), result('toolu_b1', 'done', 30 + 22 * 60)],
    markers: [marker(35, 'Bash', 'dontAsk'), marker(36, 'Bash', 'bypassPermissions'), marker(37, 'ExitPlanMode'), marker(38, 'AskUserQuestion')],
  },
  {
    name: 'permission-marker-parallel-and-unmatched',
    lines: [
      u('batch', 0),
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }, { type: 'tool_use', id: 't2', name: 'Edit', input: {} }] }, timestamp: ts(30) },
      result('t1', 'ok', 30 + 15 * 60), result('t2', 'ok', 30 + 15 * 60 + 1),
      a('next', 3000), use('t3', 'Read', {}, 3010), result('t3', 'ok', 3010 + 20 * 60),
    ],
    markers: [marker(31), marker(32, 'Edit'), marker(3011, 'Grep'), marker(3010, 'Read')],
  },
  {
    name: 'permission-marker-abandoned-break',
    lines: [u('run it', 0), use('toolu_b1', 'Bash', {}, 30), result('toolu_b1', 'done', 30 + 8 * HOUR)],
    markers: [marker(33)],
  },
  {
    name: 'plan-mode-cycle',
    lines: [
      u('plan this', 0), mode('plan'), a('thinking', 20), a('more thinking', 60),
      use('toolu_x', 'ExitPlanMode', {}, 100), result('toolu_x', 'approved', 400),
      mode('default'), a('implementing', 420), u('again', 430),
      mode('plan'), a('second plan', 450), use('toolu_y', 'ExitPlanMode', {}, 470), result('toolu_y', 'ok', 480),
      mode('default'), a('code', 500),
      mode('plan'), a('plan never presented', 520),
    ],
  },
  {
    name: 'plan-mode-stamped-on-user-line',
    lines: [{ ...u('plan please', 0), permissionMode: 'plan' }, a('hmm', 30), { ...u('ok', 60), permissionMode: 'acceptEdits' }, a('go', 80)],
  },
  {
    name: 'skill-plan-cycle-open-at-eof',
    lines: [
      u('brainstorm it', 0),
      use('toolu_s', 'Skill', { skill: 'superpowers:brainstorming' }, 10),
      a('thinking', 40),
      use('toolu_w1', 'Write', { file_path: '/repo/docs/plans/2026-07-14-design.md' }, 80),
      use('toolu_w2', 'Edit', { file_path: '/repo/docs/specs/spec-final.md' }, 140),
      a('still writing', 200),
    ],
  },
  {
    name: 'skill-plan-cycle-open-no-doc',
    lines: [u('plan it', 0), use('toolu_s', 'Skill', { skill: 'writing-plans' }, 10), a('thinking', 40), a('more', 90)],
  },
  {
    name: 'skill-plan-cycles-closed',
    lines: [
      u('start', 0),
      u('<command-message>superpowers:brainstorming</command-message>\n<command-name>/superpowers:brainstorming</command-name>', 1),
      use('toolu_a', 'Write', { file_path: 'C:\\repo\\docs\\plans\\a-plan.md' }, 30),
      use('toolu_b', 'Edit', { file_path: '/repo/src/index.ts' }, 60),
      a('implementing', 100),
      use('toolu_c', 'Skill', { skill: 'superpowers:writing-plans' }, 120),
      use('toolu_d', 'Write', { file_path: '/repo/.claude/MEMORY.md' }, 140),
      use('toolu_e', 'Write', { file_path: '/repo/docs/superpowers/plans/2026-07-14-x.md' }, 160),
      use('toolu_f', 'Skill', { skill: 'superpowers:executing-plans' }, 200),
      use('toolu_g', 'Edit', { file_path: '/repo/docs/superpowers/plans/2026-07-14-x.md' }, 220),
      u('next', 260),
      use('toolu_h', 'Skill', { skill: 'inspect' }, 270),
      use('toolu_i', 'Write', { file_path: '/repo/notes/plan.txt' }, 280),
    ],
  },
  {
    name: 'skill-plan-inside-builtin-plan-mode',
    lines: [
      u('go', 0), mode('plan'), use('toolu_s', 'Skill', { skill: 'brainstorming' }, 20),
      use('toolu_w', 'Write', { file_path: '/repo/docs/plans/p.md' }, 40),
      use('toolu_x', 'ExitPlanMode', {}, 60), result('toolu_x', 'yes', 120),
      mode('default'), use('toolu_s2', 'Skill', { skill: 'brainstorming' }, 140), a('post', 160),
      mode('plan'), a('built-in closes skill cycle', 200),
    ],
  },
  {
    name: 'unparseable-timestamp-anchor-ignored',
    lines: [u('go', 0), a('fine', 20), { type: 'assistant', message: { content: [{ type: 'text', text: 'junk' }] }, timestamp: 'not-a-date' }, a('fine again', 50), a('end', 90)],
  },
  {
    name: 'unparseable-timestamp-last-anchor-throws',
    throws: true,
    lines: [u('go', 0), a('fine', 20), a('fine again', 50), { type: 'assistant', message: { content: [{ type: 'text', text: 'junk' }] }, timestamp: 'not-a-date' }],
  },
  {
    name: 'unparseable-timestamp-first-anchor-throws',
    throws: true,
    lines: [{ type: 'user', message: { content: 'go' }, timestamp: 'not-a-date' }, a('fine', 20), a('fine again', 50)],
  },
  {
    name: 'unparseable-timestamp-in-subagent-ignored',
    lines: [u('go', 0), a('x', 20)],
    agents: [agent('agent-mid', 'Explore', [100, 'not-a-date', 200])],
  },
  {
    name: 'unparseable-timestamp-in-subagent-throws',
    throws: true,
    lines: [u('go', 0), a('x', 20)],
    agents: [agent('agent-bad', 'Explore', [100, 200, 'not-a-date'])],
  },
  {
    name: 'numeric-timestamp',
    lines: [u('go', 0), a('fine', 20), { type: 'user', message: { content: 'p' }, timestamp: 12345 }, a('end', 90)],
  },
  {
    name: 'unparseable-timestamp-non-anchor',
    lines: [u('go', 0), a('a', 20), { type: 'attachment', timestamp: 'bogus' }, { type: 'system', subtype: 'away_summary', timestamp: 'bogus' }, a('b', 45)],
  },
  {
    name: 'subagent-extends-axis',
    lines: [u('spawn', 0), a('x', 20)],
    agents: [agent('agent-early', 'Explore', [-500, -400]), agent('agent-late', 'general-purpose', [700, 900, 800])],
  },
  {
    name: 'scheduled-task-wake',
    lines: [
      u('loop 3m check', 0), a('checked', 5),
      { type: 'system', subtype: 'scheduled_task_fire', content: 'Claude resuming /loop wakeup', timestamp: ts(180) },
      u('check', 180, { isMeta: true }), a('nothing new', 183),
      { type: 'system', subtype: 'scheduled_task_fire', content: 'Claude resuming /loop wakeup', timestamp: ts(5 + 7 * HOUR) },
      u('check', 5 + 7 * HOUR, { isMeta: true }), a('nothing new', 8 + 7 * HOUR),
    ],
  },
  {
    name: 'peer-message-wake',
    lines: [u('go', 0), a('done', 5), u('status?', 100, { isMeta: true, origin: { kind: 'peer' } }), a('all green', 103), u('next', 200, { origin: { kind: 'human' } }), a('ok', 205)],
  },
];

const isoOrNull = (ms) => (Number.isNaN(ms) ? null : new Date(ms).toISOString());
const stripGenerated = ({ generated_at: _g, ...rest }) => rest;
const writeJsonl = (file, rows) => fs.writeFileSync(file, rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n', 'utf-8');

function runScenario(root, sc) {
  const sessionId = `golden-${sc.name}`;
  const main = path.join(root, `${sessionId}.jsonl`);
  writeJsonl(main, sc.lines);
  for (const ag of sc.agents || []) {
    const dir = path.join(root, sessionId, 'subagents', ...(ag.workflow ? ['workflows', ag.workflow] : []));
    fs.mkdirSync(dir, { recursive: true });
    writeJsonl(path.join(dir, `${ag.id}.jsonl`), ag.lines);
    fs.writeFileSync(path.join(dir, `${ag.id}.meta.json`), JSON.stringify({ agentType: ag.agentType, spawnDepth: 1 }));
  }
  const markers = sc.markers || [];
  let timeline = null;
  let builderThrows;
  try {
    timeline = computeSessionTimeline(main, sessionId, { readPermissionMarkers: () => markers });
  } catch (err) {
    if (!sc.throws) throw err;
    builderThrows = `${err.name}: ${err.message}`;
  }
  if (timeline == null && !sc.throws) throw new Error(`${sc.name}: builder returned null`);
  if (sc.throws && builderThrows === undefined) throw new Error(`${sc.name}: expected the builder to throw`);

  const records = readTranscript(main, 0).records;
  const facts = factsOf(records.map((r) => r.line));
  if (facts.length !== records.length) throw new Error(`${sc.name}: ${facts.length} facts for ${records.length} records`);

  // Subagent fact = the builder's own span inputs: min/max parsed timestamp of the agent file as ISO strings.
  const subagents = [];
  for (const { agentId, path: agentPath, agentType } of listSubagentTranscripts(main, sessionId)) {
    const times = timestampsOf(readTranscript(agentPath, 0).records.map((r) => r.line));
    if (!times.length) continue;
    times.sort((x, y) => x - y);
    subagents.push({
      agentId,
      agentType,
      firstTs: isoOrNull(times[0]),
      lastTs: isoOrNull(times[times.length - 1]),
    });
  }
  if (timeline != null && subagents.length !== timeline.subagents.length) throw new Error(`${sc.name}: subagent fact count mismatch`);

  const fixture = { name: sc.name, factsVersion: TIMELINE_FACTS_VERSION, lines: facts, markers, subagents };
  if (timeline == null) return { ...fixture, expected: null, builderThrows };
  return { ...fixture, expected: stripGenerated(timeline) };
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'beezi-golden-claude-'));
fs.mkdirSync(outDir, { recursive: true });
try {
  for (const sc of SCENARIOS) {
    const fixture = runScenario(root, sc);
    fs.writeFileSync(path.join(outDir, `${sc.name}.json`), `${JSON.stringify(fixture, null, 2)}\n`, 'utf-8');
  }
  console.log(`wrote ${SCENARIOS.length} claude fixtures to ${outDir}`);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

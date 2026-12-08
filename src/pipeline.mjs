// The pipeline: game development as Goal → Build → Test → Verdict, goal by goal per track.
// - Tracks: gameplay, art, audio, tech. Each has its active goals ("Level 1: the Cabbagetown
//   underground, survival at L0 Greybox"), usually one, but the director can start another beside it
//   (Level 2 while Level 1 is still iterating): what it covers, the level of quality (LOQ) to reach, and
//   the GDD sections it touches. Ballast can suggest the next goal and the order after it.
// - Cycles: a goal is worked in small cycles. Claude plans each cycle (a handful of tickets, reusing
//   ones already on the board, plus a test plan: what to play, how to reach it, what to judge). When
//   the cycle's tickets are done Ballast builds, and the cycle waits for the director to play it.
// - Verdict: Hit (the goal's sections are marked at that LOQ; the director opens the next goal) or
//   Iterate (the notes become the next cycle). A track set to "auto" (not the director's field)
//   passes its own verdict once the build works.
// - Funnel: while a goal is active, only its current cycle's tickets are taken (plus urgent ones and
//   work the director asked for directly), and the automatic ticket makers stay quiet (funnel.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { db, save, uid, attachmentsDir } from './store.mjs';
import * as video from './video.mjs';
import { bus, changed } from './bus.mjs';
import * as claude from './claude.mjs';
import * as orch from './orchestrator.mjs';
import * as pace from './pace.mjs';
import * as roadmap from './roadmap.mjs';
import * as gdd from './gddreview.mjs';
import * as jungledocs from './jungledocs.mjs';
import * as funnel from './funnel.mjs';
import * as gddtree from './gddtree.mjs';
import { runBuild } from './scheduler.mjs';
import { recordUsage } from './usage.mjs';
import * as inbox from './inbox.mjs';
import * as agentsettings from './agentsettings.mjs';

export const TRACKS = [
  { id: 'gameplay', label: 'Gameplay', dept: 'gameplay', hint: 'Systems in the order the game needs them, level by level.', tags: 'gameplay, design, level, ui, qa', stages: [] },
  {
    id: 'art', label: 'Art', dept: 'art', hint: 'Look development first, until the look is defined; then one family at a time (characters, environments, interactables, UI), then the assets.', tags: 'art',
    stages: [
      { id: 'look', label: 'Look development', hint: 'Reference scenes that define the look: palette, lighting, materials, scale, the camera. Judged on stills and in the build. Stay here until the look is approved.' },
      { id: 'characters', label: 'Characters', hint: 'The cast and creatures, one family: silhouettes, turnarounds, then in-game models.' },
      { id: 'environments', label: 'Environments', hint: 'Places, one family: kits, dressing passes, lighting to the approved look.' },
      { id: 'interactables', label: 'Interactables', hint: 'Things the player picks up and uses: props, pickups, traces.' },
      { id: 'ui', label: 'UI', hint: 'HUD, menus, prompts, in the approved look and readable.' },
      { id: 'assets', label: 'Assets', hint: 'Production: the remaining assets, family by family, to the approved look.' },
    ],
  },
  {
    id: 'audio', label: 'Audio', dept: 'audio', hint: 'What matters most first (creature cues, survival feedback, ambience), then direction, then the sounds.', tags: 'audio',
    stages: [
      { id: 'priorities', label: 'Priorities', hint: 'A ranked list of what the player must hear and why (creature cues, survival feedback, ambience), with where each plays. Judged as a document.' },
      { id: 'direction', label: 'Direction', hint: 'The sound of the game: references, a few test sounds per priority, mix rules. Judged by listening.' },
      { id: 'sounds', label: 'Sounds', hint: 'The sounds themselves, priority by priority, placed in the build.' },
    ],
  },
  { id: 'tech', label: 'Tech', dept: 'backend', hint: 'Foundations: builds, saving, performance, platforms. Usually passes on its own.', tags: 'backend, tech, build, perf', stages: [] },
];
const stageOf = (tr, t) => tr.stages.find((s) => s.id === t.stage) || tr.stages[0] || null;
// What a cycle's tickets must hand the director, per track, on top of the build.
const DELIVER = {
  art: 'Art is judged by looking: every art ticket publishes its result as images (renders, sheets, in-game screenshots from the build, before and after) to the artifact shelf, so they show on the Pipeline card beside the build.',
  audio: 'Audio is judged by listening: every audio ticket publishes its sounds (or, for priorities, the document) to the artifact shelf with where each one plays, so the director hears them on the Pipeline card, and places them in the build where it can.',
};
const LEVELS = ['L0 Greybox', 'L1 Functional', 'L2 Polished', 'L3 Ship'];
const must = (v, msg, status = 400) => { if (!v) throw Object.assign(new Error(msg), { status }); return v; };
const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n)}…` : s; };
const busy = new Set();
const MAX_GOALS = 4; // active goals per track

// A track's active goals, oldest first (older games kept one goal in t.goal).
function goalsIn(t) {
  if (!t) return [];
  if (!Array.isArray(t.goals)) { t.goals = t.goal ? [t.goal] : []; delete t.goal; }
  return t.goals;
}
export const trackGoals = goalsIn;
function state(game) {
  const p = (game.pipeline ||= { on: true, tracks: {}, cycleSize: 6 });
  for (const t of TRACKS) p.tracks[t.id] ||= { review: t.id === 'tech' ? 'auto' : 'director', goals: [], done: [] };
  for (const t of Object.values(p.tracks)) goalsIn(t);
  return p;
}
const goalOf = (game, id) => { const p = state(game); return Object.values(p.tracks).flatMap(goalsIn).find((g) => g?.id === id) || null; };
export const activeGoals = (game) => (game?.pipeline?.on === false ? [] : Object.values(game?.pipeline?.tracks || {}).flatMap(goalsIn).filter((g) => g && g.status === 'active'));
// The goals on other tracks working on the same GDD section as this one (gameplay and art on one level):
// a review of one is often a review of them all.
const sectionsOf = (game, goal) => new Set((goal.sectionIds || []).map((id) => gddtree.nodeOf(game, id)?.section.id).filter(Boolean));
export function relatedGoals(game, goal) {
  const mine = sectionsOf(game, goal);
  if (!mine.size) return [];
  return activeGoals(game).filter((g) => g.id !== goal.id && g.track !== goal.track && [...sectionsOf(game, g)].some((id) => mine.has(id)));
}
// Takes a goal off its track's active list and files it under done.
function retire(game, goal) {
  const t = state(game).tracks[goal.track];
  t.goals = goalsIn(t).filter((g) => g.id !== goal.id);
  t.done.push(goal);
}
export const active = (game) => activeGoals(game).length > 0;
const cycleOf = (goal) => goal?.cycles?.at(-1) || null;
function post(game, text, attachments = []) { orch.feedPost(game.id, { kind: 'system', from: 'Pipeline', text, ...(attachments.length ? { attachments } : {}) }); }
function account() {
  return db.accounts.filter((a) => a.loggedIn && !(a.limitedUntil > Date.now()) && !a.authBroken && orch.utilization(a) * 100 < (db.settings.limitGuardPct || 95)).sort(pace.compareAccounts)[0] || null;
}

funnel.checks.push((game) => active(game));

// ---------------------------------------------------------------------------
// The funnel: what agents may take

export function heldBy(game, t) {
  if (!active(game)) return null;
  if (t.repoWide || t.gymId || t.subjectId || (t.priority ?? 1) >= 3) return null; // asked for directly, or urgent
  const g = t.goalId && goalOf(game, t.goalId);
  if (g && g.status === 'active' && t.cycle === cycleOf(g)?.n) return null;
  return { kind: 'pipeline', text: 'not in a current cycle' };
}
export const claimOk = (game, t) => !heldBy(game, t);

export function agentNote(game) {
  const goals = activeGoals(game);
  if (!goals.length) return '';
  return `[Pipeline: the director works goal by goal per track (sometimes two side by side) and judges each cycle by playing its build. Current: ${goals.map((g) => `${g.track} "${g.title}" (to ${LEVELS[g.loq]}, cycle ${cycleOf(g)?.n || 1})`).join('; ')}. Do your ticket for that goal and nothing beyond it: no extra features, no polish past ${goals.map((g) => LEVELS[g.loq]).join('/')}. Keep the build playable, and say in your report how the director reaches and tests your change in the build (menu path, key, gym link).]\n\n`;
}

// ---------------------------------------------------------------------------
// Goals

export function setGoal(gameId, body = {}) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  const p = state(game);
  const track = must(p.tracks[body.track] && body.track, 'Pick a track.');
  const cur = goalsIn(p.tracks[track]).filter((g) => g.status === 'active');
  if (body.replace) for (const g of cur) { g.status = 'stopped'; retire(game, g); }
  else must(cur.length < MAX_GOALS, `${TRACKS.find((t) => t.id === track).label} already has ${cur.length} goals going. Hit or stop one first.`);
  const secs = (body.sectionIds || []).filter((id) => gddtree.isNode(game, id));
  const goal = {
    id: uid('goal'), track, title: must(String(body.title || '').trim(), 'Name the goal.').slice(0, 140),
    text: String(body.text || '').trim().slice(0, 4000), loq: Math.max(0, Math.min(3, Number(body.loq) || 0)),
    sectionIds: secs, status: 'active', createdAt: Date.now(), cycles: [],
  };
  p.tracks[track].goals.push(goal);
  p.tracks[track].suggestion = null;
  save(); changed();
  const beside = cur.length && !body.replace ? ` It runs beside ${cur.map((g) => `"${g.title}"`).join(' and ')}.` : '';
  post(game, `New ${track} goal: "${goal.title}" (to ${LEVELS[goal.loq]}). Planning cycle 1.${beside} Until a goal is hit, only its cycles' tickets are worked.`);
  planCycle(game, goal);
  return goal;
}

export function updateTrack(gameId, track, body = {}) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  const t = must(state(game).tracks[track], 'Unknown track');
  if (body.review) t.review = body.review === 'auto' ? 'auto' : 'director';
  if (body.stage) { const tr = TRACKS.find((x) => x.id === track); if (tr.stages.some((s) => s.id === body.stage)) { t.stage = body.stage; t.suggestion = null; post(game, `${tr.label} moves to ${stageOf(tr, t).label}.`); } }
  if (body.stop) {
    const g = goalsIn(t).find((x) => x.id === body.goalId) || (!body.goalId && goalsIn(t).length === 1 ? goalsIn(t)[0] : null);
    must(g, 'Which goal?');
    g.status = 'stopped';
    retire(game, g);
    post(game, `${track} goal "${g.title}" stopped.`);
  }
  save(); changed();
  setTimeout(() => orch.wakeIdle(game.id), 300);
  return publicPipeline(game);
}

export function setOn(gameId, on) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  state(game).on = !!on;
  save(); changed();
  setTimeout(() => orch.wakeIdle(game.id), 300);
  return publicPipeline(game);
}

// ---------------------------------------------------------------------------
// Suggesting the next goal (coaching: what first, and why)

const SUGGEST_SCHEMA = {
  type: 'object', required: ['title', 'text', 'loq', 'why', 'next'],
  properties: {
    title: { type: 'string', description: 'The goal in a few words, e.g. "Level 1 underground: survival at greybox".' },
    text: { type: 'string', description: 'What done looks like, checkable by playing a build.' },
    loq: { type: 'integer', minimum: 0, maximum: 3 },
    sectionIds: { type: 'array', items: { type: 'string' } },
    why: { type: 'string', description: 'Why this first, in two plain sentences a first-time developer understands.' },
    next: { type: 'array', maxItems: 4, description: 'The goals after it, in order.', items: { type: 'object', required: ['title', 'why'], properties: { title: { type: 'string' }, why: { type: 'string' } } } },
  },
};

export function suggest(gameId, track) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  const t = must(state(game).tracks[track], 'Unknown track');
  const key = `${game.id}:suggest:${track}`;
  if (busy.has(key)) return publicPipeline(game);
  busy.add(key);
  t.suggestion = { status: 'thinking', at: Date.now() };
  changed();
  (async () => {
    const acct = must(account(), 'No account free.');
    const { files } = await gdd.pullLatest(game).catch(() => ({ files: [] }));
    const tr = TRACKS.find((x) => x.id === track);
    const done = t.done.filter((g) => ['hit', 'settled'].includes(g.status)).map((g) => `- ${g.title} (${g.status === 'hit' ? LEVELS[g.loq] : `stopped short of ${LEVELS[g.loq]}: the director is happy with it for now, so don't suggest polishing it further`})`).join('\n');
    const notes = orch.readFeed(game.id, 2000).filter((e) => e.kind === 'note' && e.source !== 'answer').slice(-12).map((e) => `- ${clip(e.text, 500)}`).join('\n');
    const { result } = await claude.runQuick({
      account: acct,
      cwd: game.repoPath,
      args: ['--model', db.settings.pipelineModel || 'opus', '--tools', 'Read,Glob,Grep', '--permission-mode', 'dontAsk', '--allowedTools', 'Read', 'Glob', 'Grep', '--add-dir', gdd.gddDirOf(game), ...jungledocs.forRun(game).args, '--json-schema', JSON.stringify(SUGGEST_SCHEMA)],
      prompt: `Suggest the next ${tr.label.toLowerCase()} goal for "${game.name}", the way an experienced producer would sequence production. ${tr.hint}
${stageOf(tr, t) ? `The track is at the ${stageOf(tr, t).label} stage: ${stageOf(tr, t).hint} Suggest a goal in this stage; if this stage looks done, say so in why and suggest the first goal of the next stage (${tr.stages.map((s) => s.label).join(' → ')}).\n` : ''}One goal: small enough to reach in a few short build-and-playtest cycles, judged by playing a build${DELIVER[track] ? ' and looking at or listening to what the cycle publishes' : ''}, at the lowest level of quality that proves it (usually L0 Greybox for new systems, L1 Functional once it plays). Point it at the narrowest GDD parts it covers: subsections where they exist. Build what a part needs before the part itself (the list says what each part needs). Respect the director's direction above all: follow the order they asked for (for example, a level first, or one system before another).

The GDD: ${files.join(', ') || '(none found)'}. Read it, and the code, to see what exists.
${game.roadmap?.features?.length ? `Its sections and subsections (ids for sectionIds):\n${gddtree.outline(game)}` : ''}
Goals already hit (or stopped at a point the director is happy with) on this track:\n${done || '(none)'}
${goalsIn(t).length ? `Goals in progress on this track (suggest a different one the director can run beside them, such as the next level; don't repeat them):\n${goalsIn(t).map((g) => `- ${g.title} (${LEVELS[g.loq]}, cycle ${cycleOf(g)?.n || 1})`).join('\n')}\n` : ''}
The director's recent notes, newest last:\n${notes || '(none)'}${jungledocs.forRun(game).text}`,
    });
    if (result) recordUsage({ account: acct, gameId: game.id, kind: 'pipeline-suggest', result });
    const out = must(result?.structured_output, clip(result?.result, 300) || 'No suggestion came back.');
    t.suggestion = { status: 'ready', at: Date.now(), ...out, sectionIds: (out.sectionIds || []).filter((id) => gddtree.isNode(game, id)) };
  })().catch((err) => { t.suggestion = { status: 'error', error: err.message, at: Date.now() }; }).finally(() => { busy.delete(key); save(); changed(); });
  return publicPipeline(game);
}

// ---------------------------------------------------------------------------
// Cycles

const CYCLE_SCHEMA = {
  type: 'object', required: ['summary', 'reuse', 'tasks', 'testPlan', 'judge'],
  properties: {
    summary: { type: 'string', description: 'One or two sentences: what this cycle adds, so the build shows it.' },
    reuse: { type: 'array', items: { type: 'integer' }, description: 'Numbers of open board tickets that belong in this cycle as they are.' },
    tasks: { type: 'array', items: { type: 'object', required: ['title', 'detail'], properties: { title: { type: 'string', description: 'Starts with a department tag like [gameplay] or [art].' }, detail: { type: 'string', description: 'What to do, and how the director reaches and checks it in the build.' }, part: { type: 'string', description: 'The id of the GDD section or subsection this ticket develops, from the list.' } } } },
    testPlan: { type: 'array', items: { type: 'string' }, description: 'Steps for the director: how to reach it in the build (menu path, gym link, keys) and what to try.' },
    judge: { type: 'string', description: 'What decides whether the goal is hit at its level, in one or two sentences.' },
  },
};

// What the director attached to a verdict, made readable for the planner: images it opens itself,
// videos watched (frames pulled, commentary transcribed, Claude's timestamped review with key
// frames), audio transcribed as a voice note or kept as a sound reference.
async function digestMedia(game, goal, cycle, media, notes) {
  const images = [];
  const parts = [];
  for (const a of media) {
    if (/\.(png|jpe?g|gif|webp)$/i.test(a.name)) images.push(a.path);
    else if (video.isVideo(a.name)) {
      cycle.stage = `Watching your video ${a.name}…`;
      changed();
      try {
        const r = await video.reviewOne(game, a, notes, uid('vid'));
        const mm = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
        parts.push(`Video ${a.name} (${mm(r.duration)}), watched frame by frame${r.transcript.length ? ' against the director\'s commentary' : ''}:\n${r.out.summary}\n${r.out.items.map((i) => `- [${mm(i.t)}] ${i.title}: ${i.detail}${i.frame ? ` (frame ${path.join(path.dirname(r.frames[0]?.path || ''), i.frame)})` : ''}`).join('\n')}${r.transcript.length ? `\nWhat they said while playing (speech recognition):\n${r.transcript.map((x) => `[${mm(x.start)}] ${x.text}`).join('\n').slice(0, 5000)}` : ''}`);
        for (const i of r.out.items) { const f = r.frames.find((x) => x.file === i.frame); if (f && images.length < 24) images.push(f.path); }
      } catch (err) { parts.push(`Video ${a.name}: couldn't be reviewed (${err.message}).`); }
    } else if (video.isAudio(a.name)) {
      cycle.stage = `Listening to ${a.name}…`;
      changed();
      parts.push((await video.audioNote(game, a)).text);
    } else parts.push(`${a.name}: a file (${a.path}); open it if it helps.`);
  }
  cycle.stage = null;
  return { images, text: parts.join('\n\n') };
}

function planCycle(game, goal, { notes = '', media = [] } = {}) {
  const key = `${game.id}:plan:${goal.id}`;
  if (busy.has(key)) return;
  busy.add(key);
  // Notes the director left on another track's goal on the same level, shared with this one.
  const shared = goal.sharedNotes || [];
  if (shared.length) {
    notes = [notes, ...shared.map((x) => `From the director's review of the ${x.track} goal "${x.goal}" (cycle ${x.cycle}) on the same part of the game. Act on what applies to this ${goal.track} goal and leave the rest to that track; if none of it applies, plan the cycle as you would without it:\n${x.notes || '(no words: see what they attached)'}`)].filter(Boolean).join('\n\n');
    media = [...media, ...shared.flatMap((x) => x.media || []).filter((a) => fs.existsSync(a.path))].slice(0, 12);
    delete goal.sharedNotes;
  }
  const n = (cycleOf(goal)?.n || 0) + 1;
  const cycle = { n, status: 'planning', startedAt: Date.now(), taskIds: [], notesIn: notes, mediaIn: media };
  goal.cycles.push(cycle);
  changed();
  (async () => {
    const acct = must(account(), 'No account free.');
    const seen = media.length ? await digestMedia(game, goal, cycle, media, notes) : { images: [], text: '' };
    const { files } = await gdd.pullLatest(game).catch(() => ({ files: [] }));
    const size = state(game).cycleSize || 6;
    const open = db.tasks.filter((t) => t.gameId === game.id && ['open', 'blocked'].includes(t.status)).map((t) => `#${t.num} [${t.status}${(t.priority ?? 1) >= 3 ? ', urgent' : ''}] ${t.title}`).slice(-150).join('\n');
    const prev = goal.cycles.slice(0, -1).map((c) => `Cycle ${c.n}: ${c.summary || ''}${c.verdictNotes ? ` Director after playing it: ${c.verdictNotes}` : ''}`).join('\n');
    const secs = goal.sectionIds.map((id) => `- ${gddtree.describe(game, id, goal.loq)}`).filter((s) => s.length > 2).join('\n');
    const tr = TRACKS.find((x) => x.id === goal.track);
    const stage = stageOf(tr, state(game).tracks[goal.track]);
    const { result } = await claude.runQuick({
      account: acct,
      cwd: game.repoPath,
      args: ['--model', db.settings.pipelineModel || 'opus', '--tools', 'Read,Glob,Grep', '--permission-mode', 'dontAsk', '--allowedTools', 'Read', 'Glob', 'Grep', '--add-dir', gdd.gddDirOf(game), ...(media.length ? ['--add-dir', attachmentsDir(game.id)] : []), ...jungledocs.forRun(game).args, '--json-schema', JSON.stringify(CYCLE_SCHEMA)],
      prompt: `${game.subdir ? `This game's own folder is ${game.subdir}/.\n\n` : ''}Plan cycle ${n} of the ${goal.track} goal for "${game.name}":
"${goal.title}" to ${LEVELS[goal.loq]}. ${goal.text}
${secs ? `\nThe GDD parts it covers (give each new ticket the id of the part it develops):\n${secs}\n` : ''}${stage ? `\nThe ${tr.label.toLowerCase()} track is at the ${stage.label} stage: ${stage.hint}\n` : ''}
${activeGoals(game).filter((g) => g.id !== goal.id).length ? `Other goals are being worked at the same time: ${activeGoals(game).filter((g) => g.id !== goal.id).map((g) => `${g.track} "${g.title}"`).join('; ')}. Keep this cycle to its own goal, and don't duplicate their tickets.\n` : ''}A cycle is a small batch of work (at most ${size} tickets) that ends in a build the director plays. Pick the next steps toward the goal that make the biggest visible difference in the build, smallest first. Reuse open tickets below that fit as they are (by number); add new ones only for what's missing. Nothing beyond the goal or past ${LEVELS[goal.loq]}. Every ticket says how the director reaches and checks it in the build.${DELIVER[goal.track] ? `\n${DELIVER[goal.track]}` : ''}
When a system is easier to judge on its own than inside the whole game, one ticket can build a gym for it: a page in the build (for a web game, gyms/<name>.html) that loads straight into that system with live tuning controls and readouts, and the test plan links it.
Then write the test plan the director follows on the build (how to get there, keys, gym links, what to try${DELIVER[goal.track] ? ', what to look at or listen to on the card' : ''}) and what decides whether the goal is hit. Where a part it changes is connected to other systems (see "Connected" above), end the plan with a step that checks the neighbours: a stretch of play where the changed system and the ones it feeds or pulls against meet. The director plays the BUILT game from Ballast's Play button, not a dev server: never tell them to run npm or any command. For a web game, name pages and options as paths inside the build written in backticks, e.g. \`tunnel.html?play&survival=fast\` (they become links to the build).

GDD: ${files.join(', ') || '(none found)'}.
${prev ? `Earlier cycles:\n${prev}\n` : ''}${notes || media.length ? `\nThe director's notes after playing the last cycle's build (this cycle answers them first):\n${notes || '(no words: see what they attached)'}\n` : ''}${seen.images.length ? `\nScreenshots and frames they attached: open every one with Read and see what they point at:\n${seen.images.map((p) => `- ${p}`).join('\n')}\n` : ''}${seen.text ? `\nWhat else they attached:\n${seen.text}\n` : ''}${media.length ? `\nThe agents working the tickets ${game.runner === 'cloud' ? "can't open these files" : 'get the file paths, but may not open them'}: put what matters from the attachments in each ticket's detail in words (what is wrong where, what it should look or sound like).\n` : ''}
Open tickets:
${open || '(none)'}${jungledocs.forRun(game).text}`,
    });
    if (result) recordUsage({ account: acct, gameId: game.id, kind: 'pipeline-cycle', result });
    const out = must(result?.structured_output, clip(result?.result, 300) || 'No plan came back.');
    const ids = [];
    for (const num of (out.reuse || []).slice(0, size)) {
      const t = db.tasks.find((x) => x.gameId === game.id && x.num === num && ['open', 'blocked'].includes(x.status));
      if (t) { Object.assign(t, { goalId: goal.id, cycle: n }); if (t.status === 'blocked') orch.updateTask(t.id, { status: 'open' }); ids.push(t.id); }
    }
    for (const x of (out.tasks || []).slice(0, Math.max(0, size - ids.length))) {
      const files = media.length && game.runner !== 'cloud' ? `\n\nWhat the director attached after playing cycle ${n - 1} (open the ones that bear on this ticket):\n${[...media.map((a) => a.path), ...seen.images.filter((p) => !media.some((a) => a.path === p))].map((p) => `- ${p}`).join('\n')}` : '';
      const t = orch.addTask(game.id, { title: x.title.trim().slice(0, 200), detail: `${x.detail}${files}\n\nPipeline: ${goal.track} goal "${goal.title}" (to ${LEVELS[goal.loq]}), cycle ${n}.`, createdBy: 'Pipeline' });
      Object.assign(t, { goalId: goal.id, cycle: n });
      const part = gddtree.nodeOf(game, x.part) || (goal.sectionIds.length === 1 && gddtree.nodeOf(game, goal.sectionIds[0]));
      if (part) Object.assign(t, { featureId: part.section.id, level: goal.loq, ...(part.sub ? { subId: part.sub.id } : {}) });
      ids.push(t.id);
    }
    Object.assign(cycle, { status: 'building', taskIds: ids, summary: clip(out.summary, 600), testPlan: (out.testPlan || []).map((s) => clip(s, 400)).slice(0, 12), judge: clip(out.judge, 400) });
    const nums = ids.map((id) => `#${db.tasks.find((t) => t.id === id)?.num}`).join(', ');
    post(game, `${goal.title}, cycle ${n}: ${cycle.summary}\nTickets: ${nums || 'none'}. When they're done, Ballast builds and you play it.`);
    setTimeout(() => orch.wakeIdle(game.id), 300);
  })().catch((err) => { cycle.status = 'error'; cycle.error = err.message; cycle.stage = null; }).finally(() => { busy.delete(key); save(); changed(); });
}

// The cycle's tickets are done: build, then wait for the verdict (or pass it, on an auto track).
async function finishCycle(game, goal, cycle) {
  cycle.status = 'building-game';
  save(); changed();
  let build = null;
  if (game.build?.command) {
    try { build = await runBuild(game.id, 'pipeline'); } catch (err) { cycle.buildError = err.message; }
  }
  cycle.buildId = build?.id || null;
  cycle.builtAt = Date.now();
  if (build && build.status !== 'success') {
    cycle.status = 'build-failed';
    post(game, `${goal.title}, cycle ${cycle.n}: the build failed. The Pipeline tab has the log and a button to fix it.`);
    return;
  }
  const track = state(game).tracks[goal.track];
  if (track.review === 'auto') { verdict(game.id, goal.id, { verdict: 'hit', notes: 'Passed on its own (this track passes without your review).', auto: true }); return; }
  cycle.status = 'testing';
  post(game, `${goal.title}, cycle ${cycle.n} is ready to play${build ? ` (build ${build.commit || ''})` : ' (no build command: set one on the Builds tab to get a build here)'}. Pipeline tab: play it, then say Hit or Iterate.`);
}

export function verdict(gameId, goalId, { verdict: v, notes = '', attachments = [], auto = false, share = false } = {}) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  const goal = must(goalOf(game, goalId), 'Unknown goal');
  const cycle = must(cycleOf(goal), 'No cycle yet.');
  must(['hit', 'settle', 'iterate'].includes(v), 'Hit, stopping point or iterate?');
  notes = String(notes || '').trim().slice(0, 6000);
  const dir = path.resolve(attachmentsDir(game.id)) + path.sep;
  const media = (Array.isArray(attachments) ? attachments : []).slice(0, 12)
    .filter((a) => a?.path && path.resolve(a.path).startsWith(dir) && fs.existsSync(a.path))
    .map((a) => ({ name: path.basename(String(a.name || a.path)), path: path.resolve(a.path), url: String(a.url || '') }));
  Object.assign(cycle, { status: 'judged', verdict: v, verdictNotes: notes, verdictMedia: media, judgedAt: Date.now() });
  if (v === 'hit') {
    goal.status = 'hit';
    goal.hitAt = Date.now();
    for (const f of (game.roadmap?.features || []).filter((x) => goal.sectionIds.includes(x.id))) {
      if ((f.base ?? -1) < goal.loq) roadmap.update(game.id, { feature: { id: f.id, base: goal.loq } });
    }
    gddtree.markHit(game, goal.sectionIds, goal.loq);
    retire(game, goal);
    post(game, `${auto ? 'Passed' : 'Hit'}: "${goal.title}" at ${LEVELS[goal.loq]} after ${goal.cycles.length} cycle${goal.cycles.length > 1 ? 's' : ''}.${notes && !auto ? ` ${notes}` : ''} Set the next ${goal.track} goal on the Pipeline tab.`, media);
  } else if (v === 'settle') {
    // A stopping point: the director is happy with it as it is for now, but it hasn't reached the goal's
    // level, so the level stays where it was and its parts are marked so nobody keeps polishing them.
    goal.status = 'settled';
    goal.hitAt = Date.now();
    gddtree.markSettled(game, goal.sectionIds, goal.loq, goal.title);
    retire(game, goal);
    post(game, `Stopping point: "${goal.title}" after ${goal.cycles.length} cycle${goal.cycles.length > 1 ? 's' : ''}. The director is happy with it as it is for now. It hasn't reached ${LEVELS[goal.loq]}, so its level stays where it was, and nobody polishes it further unless the director asks.${notes ? ` ${notes}` : ''} Set the next ${goal.track} goal on the Pipeline tab.`, media);
  } else {
    must(notes || media.length, 'Say what to change for the next cycle (or attach what you saw).');
    const others = share ? relatedGoals(game, goal) : [];
    post(game, `${goal.title}, cycle ${cycle.n}: iterate${others.length ? ` (shared with ${others.map((g) => g.track).join(' and ')} too)` : ''}. ${notes ? `${notes}\n` : ''}Planning cycle ${cycle.n + 1} from your notes${media.length ? ` and ${media.length} attachment${media.length > 1 ? 's' : ''}${media.some((a) => video.isVideo(a.name)) ? ' (Claude watches the video first)' : ''}` : ''}.`, media);
    planCycle(game, goal, { notes, media });
    for (const g of others) shareNotes(game, g, { from: goal, cycle: cycle.n, notes, media });
  }
  save(); changed();
  setTimeout(() => orch.wakeIdle(game.id), 300);
  // The judged cycle is your review of its tickets (settle.mjs closes those still waiting), and the
  // notes may make other reviews pointless. Questions go through the Inbox's own check just below.
  bus.emit('work-done', { gameId: game.id, label: `Your ${{ hit: 'Hit', settle: 'Stopping point', iterate: 'Iterate' }[v]} verdict on "${goal.title}" (cycle ${cycle.n})`, text: notes && !auto ? notes : '', questions: false });
  // Verdict notes often make choices the team asked about in the Inbox; close those too.
  if (notes && !auto) inbox.settleFromFeedback(game.id, { label: `${{ hit: 'Hit', settle: 'Stopping point', iterate: 'Iterate' }[v]} verdict on "${goal.title.length > 70 ? `${goal.title.slice(0, 70).replace(/[\s,:;]+\S*$/, '')}…` : goal.title}" (cycle ${cycle.n})`, text: notes, context: `Pipeline goal: ${goal.title}\nCycle ${cycle.n}: ${cycle.summary || ''}` }).catch(() => {});
  return publicPipeline(game);
}

// Notes from one track's review, passed to another track's goal on the same part of the game. A goal
// waiting for its own verdict iterates on them now; one still planning or building takes them into its
// next cycle.
function shareNotes(game, goal, { from, cycle, notes, media }) {
  const c = cycleOf(goal);
  (goal.sharedNotes ||= []).push({ track: from.track, goal: from.title, cycle, notes, media, at: Date.now() });
  const head = `${goal.title}: your notes on ${from.track} "${from.title}" are shared with this ${goal.track} goal too.`;
  if (c && ['testing', 'build-failed'].includes(c.status)) {
    Object.assign(c, { status: 'judged', verdict: 'iterate', verdictNotes: `(Shared from the ${from.track} review) ${notes}`.trim(), verdictMedia: media, judgedAt: Date.now() });
    post(game, `${head} Planning cycle ${c.n + 1} from what applies to ${goal.track}.`);
    planCycle(game, goal);
  } else if (c?.status === 'error' && !busy.has(`${game.id}:plan:${goal.id}`)) {
    goal.cycles.pop();
    post(game, `${head} Planning it again with them.`);
    planCycle(game, goal, { notes: c.notesIn || '', media: c.mediaIn || [] });
  } else {
    post(game, `${head} Its cycle ${c?.n || 1} is still under way, so its next cycle starts from what applies to ${goal.track}.`);
  }
}

// Pull a ticket into the current cycle (or out of it).
export function moveTicket(gameId, taskId, { goalId = null } = {}) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  const t = must(db.tasks.find((x) => x.id === taskId && x.gameId === game.id), 'Unknown ticket');
  if (!goalId) { delete t.goalId; delete t.cycle; }
  else {
    const goal = must(goalOf(game, goalId), 'Unknown goal');
    const c = must(cycleOf(goal), 'No cycle yet.');
    Object.assign(t, { goalId: goal.id, cycle: c.n });
    if (!c.taskIds.includes(t.id)) c.taskIds.push(t.id);
    if (c.status === 'testing' || c.status === 'build-failed') c.status = 'building';
  }
  save(); changed();
  setTimeout(() => orch.wakeIdle(game.id), 300);
  return publicPipeline(game);
}

export function retryCycle(gameId, goalId, { fix = false } = {}) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  const goal = must(goalOf(game, goalId), 'Unknown goal');
  const c = must(cycleOf(goal), 'No cycle yet.');
  if (c.status === 'error') { goal.cycles.pop(); planCycle(game, goal, { notes: c.notesIn || '', media: c.mediaIn || [] }); return publicPipeline(game); }
  if (fix && c.status === 'build-failed') {
    const b = db.builds.find((x) => x.id === c.buildId);
    // The log lives on the director's PC, where cloud agents can't read it: put its end in the ticket.
    let tail = '';
    try { tail = fs.readFileSync(b.logFile, 'utf8').trim().split(/\r?\n/).slice(-60).join('\n').slice(-5000); } catch { /* no log */ }
    const t = orch.addTask(game.id, {
      title: `[tech] Fix the build for ${goal.title}`,
      detail: `The cycle ${c.n} build failed${b?.error ? `: ${b.error}` : ''}. Find the cause and keep the build passing.${tail ? `\n\nEnd of the build log:\n\`\`\`\n${tail}\n\`\`\`` : `\nThe build log is on the Builds tab (${b?.logFile || 'not saved'}).`}\n\n${agentsettings.describe(game)}\n\nIf the cause is one of these settings (the command, the output folder or the timeout), change the setting instead of bending the code to fit it.`,
      createdBy: 'Pipeline',
    });
    Object.assign(t, { goalId: goal.id, cycle: c.n, priority: 3 });
    c.taskIds.push(t.id);
  }
  c.status = 'building';
  save(); changed();
  setTimeout(() => orch.wakeIdle(game.id), 300);
  return publicPipeline(game);
}

// ---------------------------------------------------------------------------

export function publicPipeline(game) {
  const p = state(game);
  const tasks = db.tasks.filter((t) => t.gameId === game.id);
  const goalView = (g) => {
    const c = cycleOf(g);
    const mine = c ? c.taskIds.map((id) => tasks.find((x) => x.id === id)).filter(Boolean) : [];
    const media = c ? db.artifacts.filter((a) => a.gameId === game.id && a.taskId && c.taskIds.includes(a.taskId)).slice(-24).map((a) => ({ id: a.id, gameId: a.gameId, title: a.title, kind: a.kind, entry: a.entry, description: clip(a.description, 200) })) : [];
    return {
      ...g, planning: busy.has(`${game.id}:plan:${g.id}`), related: relatedGoals(game, g).map((x) => ({ id: x.id, track: x.track, title: x.title })),
      cycle: c && { ...c, tickets: mine.map((x) => ({ id: x.id, num: x.num, title: x.title, status: x.status, claimedBy: x.claimedBy ? orch.getAgent(x.claimedBy)?.name : null, part: x.subId || x.featureId ? gddtree.nameOf(game, x.subId || x.featureId) : null })), media, build: c.buildId ? db.builds.find((b) => b.id === c.buildId) || null : null },
    };
  };
  const track = (tr) => {
    const t = p.tracks[tr.id];
    return {
      ...tr, review: t.review, suggestion: t.suggestion || null, stage: stageOf(tr, t)?.id || null, maxGoals: MAX_GOALS,
      deptPending: tasks.filter((x) => x.discipline === tr.dept && x.review?.state === 'pending').length,
      done: t.done.slice(-8).reverse().map((x) => ({ id: x.id, title: x.title, loq: x.loq, status: x.status, cycles: x.cycles.length, at: x.hitAt || x.createdAt })),
      goals: goalsIn(t).map(goalView),
    };
  };
  const goals = activeGoals(game);
  const waiting = active(game) ? tasks.filter((t) => ['open', 'blocked'].includes(t.status) && heldBy(game, t)).slice(-60).map((t) => ({ id: t.id, num: t.num, title: t.title, createdBy: t.createdBy })) : [];
  return { on: p.on !== false, cycleSize: p.cycleSize || 6, tracks: TRACKS.map(track), waiting, active: goals.length > 0 };
}

export function init() {
  for (const g of db.games) for (const t of Object.values(g.pipeline?.tracks || {})) {
    if (t.suggestion?.status === 'thinking') t.suggestion = { status: 'error', error: 'Ballast restarted while thinking. Ask again.' };
    for (const goal of goalsIn(t)) {
      const c = cycleOf(goal);
      if (c?.status === 'planning') Object.assign(c, { status: 'error', error: 'Ballast restarted while planning. Plan it again.' });
      if (c?.status === 'building-game') c.status = 'building';
    }
  }
  // Every 30 s: a cycle whose tickets are all done (or blocked, with at least one done) gets built.
  setInterval(() => {
    for (const game of db.games) {
      if ((game.status || 'active') !== 'active') continue;
      for (const goal of activeGoals(game)) {
        const c = cycleOf(goal);
        if (!c || c.status !== 'building' || !c.taskIds.length) continue;
        const ts = c.taskIds.map((id) => db.tasks.find((t) => t.id === id)).filter(Boolean);
        if (!ts.length || !ts.every((t) => t.status === 'done' || t.status === 'blocked') || !ts.some((t) => t.status === 'done')) continue;
        if (db.builds.some((b) => b.gameId === game.id && b.status === 'running')) continue;
        finishCycle(game, goal, c).catch((err) => { c.status = 'build-failed'; c.buildError = err.message; }).finally(() => { save(); changed(); });
      }
    }
  }, 30e3).unref();
}

// Moments (advanced pipeline): a catalog of the moments that make a game memorable, kept per game:
// story beats, player moments, set pieces, dialogue and scripts, Easter eggs. The director writes them
// (or pastes or uploads a script), or Claude drafts ideas from the GDD for the director to keep or
// drop. Any moment can be built: Ballast puts a ticket on the board to build it into its place in a
// level, and marks it built when that ticket is done. Agents building a level get the moments that
// belong there with their ticket.
import fs from 'node:fs';
import { db, save, uid } from './store.mjs';
import { changed } from './bus.mjs';
import * as claude from './claude.mjs';
import * as orch from './orchestrator.mjs';
import * as pace from './pace.mjs';
import * as gdd from './gddreview.mjs';
import * as jungledocs from './jungledocs.mjs';
import { recordUsage } from './usage.mjs';

export const KINDS = {
  story: 'Story beat', player: 'Player moment', setpiece: 'Set piece', dialogue: 'Dialogue or script', easteregg: 'Easter egg',
  tension: 'Tension', challenge: 'Challenge', mastery: 'Mastery test', breather: 'Breather', other: 'Other',
};
// Mechanic moments, on a Rational Game Design footing: a moment of tension or challenge is a set of
// mechanics put under constraints that test particular player skills, at an intensity, at a stage of
// the skill's arc (introduce it safely, practise it, twist it, test mastery). Its parameters are the
// knobs that set difficulty; the build exposes them so they can be tuned without code changes.
export const MECHANIC = new Set(['tension', 'challenge', 'mastery', 'breather']);
export const SKILLS = {
  reaction: 'Reaction', precision: 'Precision and aim', timing: 'Timing and rhythm', perception: 'Perception and noticing',
  spatial: 'Spatial reasoning and navigation', planning: 'Planning and strategy', management: 'Resource management',
  memory: 'Memory and pattern learning', deduction: 'Deduction', composure: 'Composure under pressure', social: 'Social and reading people',
};
export const PHASES = { introduce: 'Introduce (safe to learn)', practise: 'Practise', twist: 'Twist (a new combination or constraint)', master: 'Test of mastery', none: 'Not part of a skill arc' };
const skillList = (v) => (Array.isArray(v) ? v : String(v || '').split(',')).map((x) => String(x).trim()).filter((x) => SKILLS[x]).slice(0, 6);
export const STATUSES = { idea: 'Idea', ready: 'Ready to build', building: 'Being built', built: 'Built', cut: 'Cut' };
const must = (v, msg, status = 400) => { if (!v) throw Object.assign(new Error(msg), { status }); return v; };
const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n)}…` : s; };
const words = (s) => String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
export const enabled = (game) => !!(game?.advanced?.on && game.advanced.moments !== false);
const list = (game) => (game.moments ||= []);
const generating = new Set();

function clean(m, p) {
  if (p.title !== undefined) m.title = String(p.title).trim().slice(0, 140) || m.title;
  if (p.kind !== undefined && KINDS[p.kind]) m.kind = p.kind;
  if (p.status !== undefined && STATUSES[p.status]) m.status = p.status;
  for (const [k, n] of [['text', 30000], ['where', 300], ['trigger', 600], ['feel', 600], ['mechanics', 600], ['params', 1200], ['fail', 600]]) if (p[k] !== undefined) m[k] = String(p[k] || '').trim().slice(0, n);
  if (p.skills !== undefined) m.skills = skillList(p.skills);
  if (p.phase !== undefined) m.phase = PHASES[p.phase] ? p.phase : 'none';
  if (p.intensity !== undefined) m.intensity = Math.min(5, Math.max(0, Number(p.intensity) || 0));
  // Where it is in the level (Direct tab): a point, a saved camera view, its start point (added to the
  // page's address to start a few seconds before it), the page it's on, and its place in the level's order.
  const point = (v) => (v && ['x', 'y', 'z'].every((k) => Number.isFinite(+v[k])) ? { x: +(+v.x).toFixed(3), y: +(+v.y).toFixed(3), z: +(+v.z).toFixed(3) } : null);
  if (p.pos !== undefined) m.pos = point(p.pos);
  if (p.view !== undefined) m.view = p.view && typeof p.view === 'object' && JSON.stringify(p.view).length < 2000 ? JSON.parse(JSON.stringify(p.view)) : null;
  if (p.start !== undefined) m.start = String(p.start || '').trim().slice(0, 300);
  if (p.page !== undefined) m.page = String(p.page || '').trim().slice(0, 300);
  if (p.order !== undefined) m.order = Number.isFinite(+p.order) && p.order !== null && p.order !== '' ? +p.order : null;
  // The game's debug trigger that sets it off (window.__ballast.triggers[name]) and the scene object it
  // belongs to, when it was made from something the director clicked.
  if (p.debug !== undefined) m.debug = String(p.debug || '').trim().slice(0, 80);
  if (p.anchor !== undefined) m.anchor = String(p.anchor || '').trim().slice(0, 200);
}

export function add(gameId, body = {}) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  must(String(body.title || body.text || '').trim(), 'Give the moment a title or some words.');
  const all = list(game);
  const m = { id: uid('mo'), num: (all.reduce((n, x) => Math.max(n, x.num || 0), 0)) + 1, title: '', kind: 'player', text: '', where: '', trigger: '', feel: '', status: 'ready', by: orch.directorName(), taskIds: [], createdAt: Date.now() };
  clean(m, body);
  if (!m.title) m.title = clip(m.text, 60);
  all.push(m);
  save(); changed();
  return m;
}

export function update(gameId, id, patch = {}) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  const m = must(list(game).find((x) => x.id === id), 'Unknown moment');
  clean(m, patch);
  // Keeping one of Claude's ideas makes it the director's.
  if (patch.keep && m.status === 'idea') m.status = 'ready';
  save(); changed();
  return m;
}

export function remove(gameId, id) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  game.moments = list(game).filter((x) => x.id !== id);
  save(); changed();
}

export const line = (m) => `M${m.num} ${m.title} (${KINDS[m.kind].toLowerCase()}${m.where ? `, ${m.where}` : ''})`;
// The RGD lines of a mechanic moment (empty for other kinds).
export function design(m) {
  return [
    m.skills?.length ? `Skills it tests: ${m.skills.map((k) => SKILLS[k].toLowerCase()).join(', ')}` : '',
    m.mechanics ? `Mechanics: ${m.mechanics}` : '',
    m.intensity ? `Intensity: ${m.intensity}/5` : '',
    m.phase && m.phase !== 'none' ? `Stage of the skill arc: ${PHASES[m.phase]}` : '',
    m.params ? `Parameters (the difficulty knobs): ${m.params}` : '',
    m.fail ? `On failure: ${m.fail}` : '',
  ].filter(Boolean);
}
export function describe(m, { full = false } = {}) {
  return `${line(m)}${m.trigger ? `\n  Trigger: ${m.trigger}` : ''}${m.feel ? `\n  What the player should feel: ${m.feel}` : ''}${design(m).map((x) => `\n  ${x}`).join('')}${m.text ? `\n  ${full ? m.text.replace(/\n/g, '\n  ') : clip(m.text, 700)}` : ''}`;
}

// A ticket to build it into its place.
export function build(gameId, id, { note = '' } = {}) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  const m = must(list(game).find((x) => x.id === id), 'Unknown moment');
  const open = (m.taskIds || []).map((t) => db.tasks.find((x) => x.id === t)).find((t) => t && t.status !== 'done');
  must(!open, `It's already being built as #${open?.num}.`);
  const script = m.kind === 'dialogue' || (m.text || '').length > 1500;
  const mech = MECHANIC.has(m.kind);
  const t = orch.addTask(gameId, {
    title: `[gameplay] Build moment M${m.num}: ${m.title}`,
    detail: `Build this moment into the game${m.where ? ` at ${m.where}` : ''}. It's from the director's moments catalog${m.by === 'Claude' ? ' (drafted by Claude, kept by the director)' : ''}.

${describe(m, { full: true })}
${note ? `\nThe director: ${note}\n` : ''}
1. Find or make its place${m.where ? ` (${m.where})` : ' in the level or section where it fits best, and say where you put it'}.
2. Make it happen: ${m.trigger ? `the trigger above` : 'a clear trigger the player will hit'}, then the beat itself: staging, camera, sound, timing.${script ? ' Build the text as written: lines, beats and stage directions. Where the game can\'t do something it asks for, build the nearest thing and say what you changed.' : ''}
3. Make it feel the way it should${m.feel ? ` (${m.feel})` : ''}: pacing, a pause before the payoff, sound and light on the beat.${m.kind === 'easteregg' ? ' Keep it hidden: easy to miss, delightful to find.' : ''}${mech ? `
4. Build it as a challenge, not a script: it tests ${m.skills?.length ? m.skills.map((k) => SKILLS[k].toLowerCase()).join(', ') : 'the skills named above'} and nothing else by accident (no surprise deaths from things the player hasn't learned). ${m.phase === 'introduce' ? 'It introduces the skill: forgiving, readable, impossible to fail badly.' : m.phase === 'master' ? 'It tests mastery: everything the player learned about this skill, at full pressure, with a fair read on every threat.' : m.phase === 'twist' ? 'It twists the skill: a new combination or constraint the player can read before it bites.' : ''}
5. Expose its parameters (${m.params || 'speeds, timing windows, counts, distances, damage'}) as named tunables in one place (a config object or data file), with the values you chose and why, so they can be tuned without code changes. Say what each does to the intensity.` : ''}
${mech ? 6 : 4}. Give it a start point: a checkpoint or debug start that drops the player a few seconds before the moment (a URL parameter, a debug menu entry or a save), so it can be played, tuned and replayed again and again. Say in your report exactly how to start there.
${mech ? 7 : 5}. Record a short video of it playing in the game and attach it, so the director can watch the moment land.`,
    createdBy: orch.directorName(),
  });
  m.taskIds = [...(m.taskIds || []), t.id].slice(-6);
  m.status = 'building';
  save(); changed();
  orch.feedPost(gameId, { kind: 'system', text: `Moment M${m.num} "${m.title}" is on the board as #${t.num}.` });
  return t;
}

// Moments that belong in the place a ticket works on.
export function forTask(task, game) {
  if (!enabled(game)) return [];
  const tw = new Set(words(`${task.title} ${task.detail || ''}`));
  return list(game).filter((m) => ['ready', 'building', 'built'].includes(m.status) && !(m.taskIds || []).includes(task.id))
    .map((m) => ({ m, score: [...words(m.where), ...words(m.title)].filter((w) => tw.has(w)).length }))
    .filter((x) => x.score >= 2 || (x.score >= 1 && words(x.m.where).some((w) => tw.has(w))))
    .sort((a, b) => b.score - a.score).slice(0, 4).map((x) => x.m);
}
export function note(game, tasks) {
  const ms = [...new Map((Array.isArray(tasks) ? tasks : [tasks]).flatMap((t) => forTask(t, game)).map((m) => [m.id, m])).values()];
  return ms.length ? `\n\n[Moments from the director's catalog that belong where you're working. Leave room for them and don't build over them:\n${ms.map((m) => `- ${describe(m)}`).join('\n')}]` : '';
}

// ---------------------------------------------------------------------------
// Claude drafts ideas from the GDD, the brief and what's already in the catalog.

const SCHEMA = {
  type: 'object', required: ['moments'],
  properties: {
    moments: {
      type: 'array', maxItems: 12,
      items: { type: 'object', required: ['title', 'kind', 'text', 'where', 'trigger', 'feel'], properties: {
        title: { type: 'string', description: 'Short and evocative.' },
        kind: { enum: Object.keys(KINDS) },
        text: { type: 'string', description: 'What happens, beat by beat, concrete enough to build. For dialogue, the lines.' },
        where: { type: 'string', description: 'The level, section or situation it belongs in, named the way the GDD names it.' },
        trigger: { type: 'string', description: 'What sets it off.' },
        feel: { type: 'string', description: 'What the player should feel.' },
        skills: { type: 'array', maxItems: 4, items: { enum: Object.keys(SKILLS) }, description: 'For tension, challenge, mastery and breather moments: the player skills it tests. Empty for story beats, dialogue and Easter eggs.' },
        mechanics: { type: 'string', description: 'For mechanic moments: the mechanics it uses, named as the game names them. Empty otherwise.' },
        intensity: { type: 'integer', minimum: 0, maximum: 5, description: 'How intense it is, 1 (calm) to 5 (peak). 0 if it does not apply.' },
        phase: { enum: Object.keys(PHASES), description: 'Where it sits in the arc of the skill it tests.' },
        params: { type: 'string', description: 'For mechanic moments: the parameters that set its difficulty (speeds, windows, counts), with starting values.' },
      } },
    },
  },
};

function account() {
  return db.accounts.filter((a) => a.loggedIn && !(a.limitedUntil > Date.now()) && !a.authBroken && orch.utilization(a) * 100 < (db.settings.limitGuardPct || 95)).sort(pace.compareAccounts)[0] || null;
}

export function generate(gameId, { ask = '', count = 6, kind = '' } = {}) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  must(!generating.has(gameId), 'Claude is already drafting moments for this game.');
  const acct = must(account(), 'No logged-in account has usage free right now.');
  generating.add(gameId);
  game.momentsDrafting = { at: Date.now(), ask: clip(ask, 300) };
  save(); changed();
  const dir = gdd.gddDirOf(game);
  const have = list(game).filter((m) => m.status !== 'cut');
  (async () => {
    const { result } = await claude.runQuick({
      account: acct,
      cwd: game.repoPath && fs.existsSync(game.repoPath) ? game.repoPath : undefined,
      args: ['--model', db.settings.gddModel || 'opus', '--tools', 'Read,Glob,Grep', '--permission-mode', 'dontAsk', '--allowedTools', 'Read', 'Glob', 'Grep', ...(fs.existsSync(dir) ? ['--add-dir', dir] : []), ...jungledocs.forRun(game).args, '--json-schema', JSON.stringify(SCHEMA)],
      prompt: `You are the narrative and level designer on "${game.name}". Draft ${Math.min(12, Math.max(1, Number(count) || 6))} moments for the director's moments catalog: the beats players remember and retell. Story beats, player moments (a jump they barely make, a view that opens up, the first time a system clicks), set pieces, lines of dialogue, Easter eggs.${kind && KINDS[kind] ? ` This time: ${KINDS[kind].toLowerCase()}s only.` : ''}

Think in Rational Game Design terms for moments of tension and challenge: name the player skills each one tests (reaction, timing, perception, planning, resource management…), the mechanics it puts under constraint, its intensity, where it sits in the skill's arc (introduce safely, practise, twist, test mastery), and the parameters that set its difficulty. Pace them: tension needs breathers around it, and a mastery test only comes after the skill has been introduced and practised.

Read the game design document first${fs.existsSync(dir) ? ` (${dir})` : ''}, and the game's code and levels if they help you name real places. Each moment must fit this game's tone, mechanics and places, be buildable with what the game has or nearly has, and be specific: what happens, where, what sets it off, what the player feels. No generic beats.
${game.brief ? `\nThe brief: ${clip(game.brief, 1500)}\n` : ''}${have.length ? `\nAlready in the catalog (don't repeat these; build on them):\n${have.map((m) => `- ${line(m)}`).join('\n')}\n` : ''}${ask ? `\nThe director asks for: ${ask}\n` : ''}`,
    });
    if (result) recordUsage({ account: acct, gameId: game.id, kind: 'moments', result });
    const out = must(result?.structured_output, clip(result?.result, 300) || 'No moments came back.');
    for (const x of out.moments || []) { const m = add(game.id, x); Object.assign(m, { status: 'idea', by: 'Claude' }); }
    orch.feedPost(game.id, { kind: 'system', from: 'Moments', text: `Claude drafted ${(out.moments || []).length} moment idea(s). Keep the ones you like on the Moments tab.` });
    game.momentsDrafting = null;
  })().catch((err) => { game.momentsDrafting = { error: clip(err.message, 300), at: Date.now() }; })
    .finally(() => { generating.delete(gameId); save(); changed(); });
  return { ok: true };
}

// Built once its ticket is done.
function settle() {
  let moved = false;
  for (const game of db.games) for (const m of game.moments || []) {
    if (m.status !== 'building') continue;
    const ts = (m.taskIds || []).map((id) => db.tasks.find((t) => t.id === id)).filter(Boolean);
    if (ts.length && ts.at(-1).status === 'done') { m.status = 'built'; m.builtAt = Date.now(); moved = true; }
    else if (!ts.length) { m.status = 'ready'; moved = true; }
  }
  if (moved) { save(); changed(); }
}

export function init() {
  for (const g of db.games) if (g.momentsDrafting && !g.momentsDrafting.error) g.momentsDrafting = { error: 'Ballast restarted while Claude was drafting. Ask again.', at: Date.now() };
  setInterval(settle, 30e3).unref();
}

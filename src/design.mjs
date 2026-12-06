// Game design mode: the director and Claude work out a game's design together, as a conversation.
// - A design is a structured document: the pitch, the target players (a mix of Bartle's four types),
//   the core loops, the mechanics, the progression beats with a mastery curve, and the player skills
//   in Rational Game Design terms (which mechanic trains which skill, where each is taught, practised
//   and mastered). It doesn't need a game: ideas come before projects. It can be attached to a game.
// - Each message goes to the account with the most weekly room. Claude is briefed as a critical
//   partner: it pushes back, asks a few questions, names gaps, and proposes concrete changes. A
//   proposed change is only a button until the director applies it.
// - Ballast checks the design itself as it changes (no model): types nobody serves, mechanics that
//   train no skill, skills tested before they're taught, challenge spikes. Claude sees those checks.
// - It carries on: into a game's GDD (a normal GDD draft, reviewed and accepted as usual), into a
//   new game's brief, or out as Markdown.
// - It also comes back from a GDD: a game that already has one gets its design worked out from it
//   (Claude's changes applied straight away, Undo takes them back), and kept in step each time a new
//   GDD version is accepted, so the design and the GDD stay one source of truth.
// Stored in ~/.ballast/designs/<id>/: design.json (the design and its conversation), history.json
// (snapshots for undo).
import fs from 'node:fs';
import path from 'node:path';
import { db, HOME, paths, uid } from './store.mjs';
import { bus, changed } from './bus.mjs';
import * as claude from './claude.mjs';
import * as orch from './orchestrator.mjs';
import * as gddedit from './gddedit.mjs';
import * as gddrev from './gddreview.mjs';
import * as roadmap from './roadmap.mjs';
import * as gddtree from './gddtree.mjs';
import * as pipeline from './pipeline.mjs';
import { recordUsage } from './usage.mjs';
import { pickAccount } from './ask.mjs';
import { SUBTYPES } from './audits.mjs';

const DIR = path.join(HOME, 'designs');
fs.mkdirSync(DIR, { recursive: true });

export const TYPES = ['achiever', 'explorer', 'socializer', 'killer'];
export const TYPE_NAME = { achiever: 'Achievers', explorer: 'Explorers', socializer: 'Socializers', killer: 'Killers' };
const FAMILY = { Achiever: 'achiever', Explorer: 'explorer', Socialiser: 'socializer', Killer: 'killer' };
export const SCALES = ['moment', 'encounter', 'session', 'meta'];
export const ROLES = ['core', 'supporting', 'candidate', 'cut'];
export const SKILL_KINDS = ['motor', 'perception', 'decision', 'knowledge', 'social'];
export const PHASES = ['teach', 'practise', 'master'];
const KINDS = { loop: 'loops', mechanic: 'mechanics', skill: 'skills', beat: 'beats' };
const CONTENT = ['name', 'pitch', 'players', 'loops', 'mechanics', 'skills', 'matrix', 'beats', 'questions'];
const HISTORY = 40;

const must = (v, msg, status = 400) => { if (!v) throw Object.assign(new Error(msg), { status }); return v; };
const clip = (s, n) => { s = String(s ?? '').trim(); return s.length > n ? `${s.slice(0, n)}…` : s; };
const one = (s, n) => clip(String(s ?? '').replace(/\s+/g, ' '), n);
const num = (v, lo, hi) => { const x = Math.round(Number(v)); return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : null; };
const typesOf = (list) => [...new Set((Array.isArray(list) ? list : [list]).map((t) => String(t || '').toLowerCase().replace(/s$/, '').replace('socialiser', 'socializer')).filter((t) => TYPES.includes(t)))];

// ---------------------------------------------------------------------------
// Storage

const cache = new Map();
const busy = new Set();
const live = new Map(); // id -> { text, account }
const fileOf = (id) => path.join(DIR, id, 'design.json');
const histOf = (id) => path.join(DIR, id, 'history.json');
const emit = (id) => bus.emit('event', { type: 'design', id });

function blank({ name = 'Untitled idea', gameId = null } = {}) {
  return {
    id: uid('dz'), name: one(name, 80) || 'Untitled idea', gameId, model: '', createdAt: Date.now(), updatedAt: Date.now(),
    pitch: { oneLine: '', fantasy: '', constraints: '' },
    players: { mix: { achiever: 0, explorer: 0, socializer: 0, killer: 0 }, reasons: { achiever: '', explorer: '', socializer: '', killer: '' }, subtypes: [], notFor: '' },
    loops: [], mechanics: [], skills: [], matrix: [], beats: [], questions: [], chat: [], seen: null, sent: [],
  };
}

function get(id) {
  if (cache.has(id)) return cache.get(id);
  let d = null;
  try { d = JSON.parse(fs.readFileSync(fileOf(id), 'utf8')); } catch { /* missing */ }
  must(d, 'Unknown design', 404);
  // A reply that was being written when Ballast stopped never arrives.
  for (const m of d.chat || []) if (m.status === 'thinking' && !busy.has(id)) Object.assign(m, { status: 'error', text: 'Ballast restarted before Claude answered. Send it again.' });
  cache.set(id, d);
  return d;
}

function write(d, { touch = true } = {}) {
  if (touch) d.updatedAt = Date.now();
  fs.mkdirSync(path.dirname(fileOf(d.id)), { recursive: true });
  fs.writeFileSync(fileOf(d.id), JSON.stringify(d, null, 1));
  emit(d.id);
  changed();
}

const contentOf = (d) => JSON.parse(JSON.stringify(Object.fromEntries(CONTENT.map((k) => [k, d[k]]))));
function readHistory(id) { try { return JSON.parse(fs.readFileSync(histOf(id), 'utf8')); } catch { return []; } }
function snapshot(d, label) {
  const h = readHistory(d.id);
  h.push({ at: Date.now(), label: one(label, 120), content: contentOf(d) });
  fs.writeFileSync(histOf(d.id), JSON.stringify(h.slice(-HISTORY)));
}

export function list({ gameId } = {}) {
  let ids = [];
  try { ids = fs.readdirSync(DIR).filter((x) => fs.existsSync(fileOf(x))); } catch { /* none */ }
  return ids.map((id) => { try { return get(id); } catch { return null; } }).filter(Boolean)
    .filter((d) => gameId === undefined || d.gameId === gameId)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((d) => ({ id: d.id, name: d.name, gameId: d.gameId, updatedAt: d.updatedAt, oneLine: d.pitch.oneLine, messages: d.chat.length, gaps: checks(d).filter((c) => c.level === 'gap').length, busy: busy.has(d.id) }));
}

export function publicDesign(id) {
  const d = get(id);
  const g = d.gameId && orch.getGame(d.gameId);
  return {
    ...d, seen: undefined, checks: checks(d), busy: busy.has(id), live: live.get(id) || null,
    production: publicProduction(d), prodBusy: busy.has(`${id}:prod`) || busy.has(`${id}:after`),
    game: g ? { id: g.id, name: g.name, hasGdd: !!g.gdd?.versions?.length, gddVersion: gddVersionOf(g), canInfer: hasGdd(g) } : null,
    undo: readHistory(id).at(-1)?.label || null,
    defaultModel: db.settings.designModel || 'opus',
    subtypes: Object.entries(SUBTYPES).map(([name, s]) => ({ name, type: FAMILY[s.family], gist: s.gist })),
  };
}

export function create({ name, gameId = null } = {}) {
  if (gameId) must(orch.getGame(gameId), 'Unknown game');
  const d = blank({ name: name || (gameId ? `${orch.getGame(gameId).name} design` : 'Untitled idea'), gameId });
  cache.set(d.id, d);
  write(d);
  return publicDesign(d.id);
}

export function remove(id) {
  get(id);
  must(!busy.has(id), 'Claude is still answering on this design.', 409);
  cache.delete(id);
  fs.rmSync(path.join(DIR, id), { recursive: true, force: true });
  changed();
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Changes: the same operations for the director's edits and Claude's proposals

function find(d, kind, ref) {
  const items = d[KINDS[kind]];
  const r = String(ref ?? '').trim();
  if (!r) return null;
  return items.find((x) => x.id === r) || items.find((x) => x.name.toLowerCase() === r.toLowerCase()) || null;
}
const need = (d, kind, ref) => must(find(d, kind, ref), `There's no ${kind} called "${ref}"${kind === 'skill' || kind === 'mechanic' ? ' yet: add it first' : ''}.`);
const ids = (d, kind, refs) => [...new Set((Array.isArray(refs) ? refs : []).map((r) => need(d, kind, r).id))];

const FIELDS = {
  loop: (d, x, it) => {
    if (it.scale !== undefined && SCALES.includes(it.scale)) x.scale = it.scale;
    if (it.skill !== undefined) x.skill = it.skill ? need(d, 'skill', it.skill).id : '';
    if (it.steps !== undefined) x.steps = (Array.isArray(it.steps) ? it.steps : String(it.steps).split(/\s*(?:→|->|\n)\s*/)).map((s) => one(s, 160)).filter(Boolean).slice(0, 8);
    if (it.types !== undefined) x.types = typesOf(it.types);
    if (it.core !== undefined) x.core = !!it.core;
    if (it.why !== undefined) x.why = clip(it.why, 600);
  },
  mechanic: (d, x, it) => {
    for (const [k, n] of [['verb', 200], ['rules', 1500], ['params', 800], ['why', 600]]) if (it[k] !== undefined) x[k] = clip(it[k], n);
    if (it.role !== undefined && ROLES.includes(it.role)) x.role = it.role;
    if (it.types !== undefined) x.types = typesOf(it.types);
  },
  skill: (d, x, it) => {
    if (it.category !== undefined && SKILL_KINDS.includes(it.category)) x.category = it.category;
    if (it.description !== undefined) x.description = clip(it.description, 600);
  },
  beat: (d, x, it) => {
    if (it.introduces !== undefined) x.introduces = ids(d, 'mechanic', it.introduces);
    if (it.combines !== undefined) x.combines = ids(d, 'mechanic', it.combines);
    if (it.twist !== undefined) x.twist = clip(it.twist, 600);
    for (const k of ['challenge', 'mastery']) if (it[k] !== undefined) { const v = num(it[k], 1, 10); if (v != null) x[k] = v; }
  },
};
const DEFAULTS = {
  loop: () => ({ scale: 'moment', skill: '', steps: [], types: [], core: false, why: '' }),
  mechanic: () => ({ verb: '', rules: '', params: '', role: 'candidate', types: [], why: '' }),
  skill: () => ({ category: 'decision', description: '' }),
  beat: () => ({ introduces: [], combines: [], twist: '', challenge: 3, mastery: 3, phases: {} }),
};

function upsert(d, kind, ref, item = {}) {
  must(KINDS[kind], 'Unknown kind of item.');
  const list = d[KINDS[kind]];
  let x = ref ? need(d, kind, ref) : item.name ? find(d, kind, item.name) : null;
  const fresh = !x;
  if (fresh) {
    must(String(item.name || '').trim(), `Give the ${kind} a name.`);
    x = { id: uid(kind.slice(0, 2)), name: '', ...DEFAULTS[kind]() };
  }
  if (item.name !== undefined && String(item.name).trim()) {
    const other = find(d, kind, item.name);
    must(!other || other === x, `There's already a ${kind} called "${item.name}".`);
    x.name = one(item.name, 80);
  }
  FIELDS[kind](d, x, item);
  if (fresh) {
    const at = num(item.at, 1, list.length + 1);
    list.splice(at ? at - 1 : list.length, 0, x);
  }
  return `${fresh ? 'Added' : 'Updated'} ${kind} "${x.name}"`;
}

function drop(d, kind, ref) {
  const x = need(d, kind, ref);
  d[KINDS[kind]] = d[KINDS[kind]].filter((y) => y !== x);
  // Nothing keeps pointing at it.
  if (kind === 'skill') {
    d.matrix = d.matrix.filter((m) => m.skill !== x.id);
    for (const l of d.loops) if (l.skill === x.id) l.skill = '';
    for (const b of d.beats) delete b.phases[x.id];
  }
  if (kind === 'mechanic') {
    d.matrix = d.matrix.filter((m) => m.mechanic !== x.id);
    for (const b of d.beats) { b.introduces = b.introduces.filter((i) => i !== x.id); b.combines = b.combines.filter((i) => i !== x.id); }
  }
  return `Removed ${kind} "${x.name}"`;
}

export function applyOp(d, op = {}, by = 'director') {
  switch (op.op) {
    case 'meta': {
      must(by === 'director', 'Only you can rename or attach a design.');
      if (op.name !== undefined) d.name = one(op.name, 80) || d.name;
      if (op.gameId !== undefined) d.gameId = op.gameId ? must(orch.getGame(op.gameId), 'Unknown game').id : null;
      if (op.model !== undefined) d.model = ['', 'opus', 'sonnet', 'fable'].includes(op.model) ? op.model : '';
      return 'Updated the design';
    }
    case 'pitch':
      for (const [k, n] of [['oneLine', 300], ['fantasy', 1500], ['constraints', 1000]]) if (op[k] !== undefined) d.pitch[k] = clip(op[k], n);
      return 'Updated the pitch';
    case 'players': {
      const p = d.players;
      for (const t of TYPES) {
        const v = op.mix?.[t] ?? op.mix?.[TYPE_NAME[t]];
        if (v !== undefined) p.mix[t] = num(v, 0, 100) ?? p.mix[t];
        const r = op.reasons?.[t] ?? op.reasons?.[TYPE_NAME[t]];
        if (r !== undefined) p.reasons[t] = clip(r, 600);
      }
      if (op.subtypes !== undefined) p.subtypes = (op.subtypes || []).map((s) => Object.keys(SUBTYPES).find((n) => n.toLowerCase() === String(s).toLowerCase())).filter(Boolean);
      if (op.notFor !== undefined) p.notFor = clip(op.notFor, 600);
      return 'Updated the players';
    }
    case 'upsert': return upsert(d, op.kind, op.ref, op.item || {});
    case 'remove': return drop(d, op.kind, op.ref);
    case 'move': {
      const list = d[KINDS[must(KINDS[op.kind] && op.kind, 'Unknown kind of item.')]];
      const x = need(d, op.kind, op.ref);
      const i = list.indexOf(x);
      const j = Math.min(list.length - 1, Math.max(0, i + (Number(op.dir) < 0 ? -1 : 1)));
      list.splice(i, 1); list.splice(j, 0, x);
      return `Moved ${op.kind} "${x.name}"`;
    }
    case 'link': {
      const s = need(d, 'skill', op.skill);
      const m = need(d, 'mechanic', op.mechanic);
      d.matrix = d.matrix.filter((c) => !(c.skill === s.id && c.mechanic === m.id));
      if (['primary', 'secondary'].includes(op.weight)) d.matrix.push({ skill: s.id, mechanic: m.id, weight: op.weight, note: clip(op.note, 400) });
      return `${m.name} ${op.weight === 'primary' ? 'mainly trains' : op.weight === 'secondary' ? 'also trains' : 'no longer trains'} ${s.name}`;
    }
    case 'phase': {
      const s = need(d, 'skill', op.skill);
      const b = need(d, 'beat', op.beat);
      if (PHASES.includes(op.phase)) b.phases[s.id] = op.phase; else delete b.phases[s.id];
      return `${s.name}: ${PHASES.includes(op.phase) ? op.phase : 'nothing'} in "${b.name}"`;
    }
    case 'question':
      d.questions.push({ id: uid('q'), text: clip(must(String(op.text || '').trim(), 'Write the question.'), 600), by, status: 'open', at: Date.now() });
      return 'Added an open question';
    case 'resolve': {
      const q = must(d.questions.find((x) => x.id === op.id), 'Unknown question');
      q.status = ['open', 'resolved', 'dismissed'].includes(op.status) ? op.status : 'resolved';
      if (op.text !== undefined) q.text = clip(op.text, 600) || q.text;
      return `Question ${q.status}`;
    }
    default: throw Object.assign(new Error(`Unknown change "${op.op}".`), { status: 400 });
  }
}

// The director edits the design by hand.
export function edit(id, op = {}) {
  const d = get(id);
  const before = contentOf(d);
  const label = applyOp(structuredClone(d), op, 'director'); // throws before anything changes
  const h = readHistory(id);
  const last = h.at(-1);
  // Typing in one field saves on every change: keep one undo step per field per minute.
  const key = JSON.stringify([op.op, op.kind, op.ref, Object.keys(op.item || op).sort()]);
  if (!(last && last.key === key && Date.now() - last.at < 60e3)) {
    h.push({ at: Date.now(), label, key, content: before });
    fs.mkdirSync(path.dirname(histOf(id)), { recursive: true });
    fs.writeFileSync(histOf(id), JSON.stringify(h.slice(-HISTORY)));
  }
  applyOp(d, op, 'director');
  write(d);
  return publicDesign(id);
}

export function undo(id) {
  const d = get(id);
  const h = readHistory(id);
  const last = must(h.pop(), 'Nothing to undo.');
  Object.assign(d, last.content);
  fs.writeFileSync(histOf(id), JSON.stringify(h));
  write(d);
  return { undid: last.label, design: publicDesign(id) };
}

// Claude's proposed changes: applied one at a time, or all of a reply's at once, in order.
export function applyChanges(id, msgId, { changeIds = null, dismiss = false } = {}) {
  const d = get(id);
  const m = must(d.chat.find((x) => x.id === msgId), 'Unknown message');
  const todo = (m.changes || []).filter((c) => (changeIds ? changeIds.includes(c.id) : true) && (c.status === 'pending' || c.status === 'failed'));
  must(todo.length, 'Nothing left to apply.');
  if (dismiss) { for (const c of todo) c.status = 'dismissed'; write(d, { touch: false }); return publicDesign(id); }
  snapshot(d, todo.length === 1 ? todo[0].summary : `${todo.length} changes from Claude`);
  // A change can name an item another change in the same reply adds later: failures get a second
  // pass after the rest, so the order Claude listed them in doesn't matter.
  for (let pass = 0; pass < 2; pass++) {
    for (const c of todo.filter((x) => x.status !== 'applied')) {
      try { applyOp(d, c.op, 'claude'); c.status = 'applied'; delete c.error; } catch (err) { c.status = 'failed'; c.error = err.message; }
    }
  }
  write(d);
  return publicDesign(id);
}

// ---------------------------------------------------------------------------
// Ballast's own checks: computed from the design, no model

export function checks(d) {
  const out = [];
  const add = (level, area, text) => out.push({ level, area, text });
  const name = (kind, id) => find(d, kind, id)?.name || '?';
  const mix = d.players.mix;
  const total = TYPES.reduce((s, t) => s + (mix[t] || 0), 0);
  const share = (t) => (total ? (mix[t] || 0) / total : 0);
  const liveMechs = d.mechanics.filter((m) => m.role !== 'cut');

  if (!total) add('gap', 'players', 'No target players yet: set the mix of Bartle types the game is for.');
  else {
    const lead = TYPES.filter((t) => share(t) >= 0.2);
    for (const t of lead) {
      const served = d.loops.some((l) => l.types.includes(t)) || liveMechs.some((m) => m.types.includes(t));
      if (!served && (d.loops.length || liveMechs.length)) add('gap', 'players', `${TYPE_NAME[t]} are ${Math.round(share(t) * 100)}% of the target, but no loop or mechanic serves them.`);
    }
    if (TYPES.every((t) => share(t) >= 0.18)) add('warn', 'players', 'Every type gets a similar share: a mix that serves everyone equally usually serves nobody well. Pick the type that leads.');
    if (share('killer') >= 0.25 && share('socializer') >= 0.25) add('warn', 'players', 'Killers and Socializers are both targeted: Killers drive Socializers away unless the design contains them (opt-in conflict, safe spaces). Say how.');
    if (share('killer') >= 0.25 && share('achiever') >= 0.25 && !/\b(protect|safe|opt|consent|zone)\b/i.test(d.players.reasons.killer + d.pitch.constraints)) add('warn', 'players', 'Killers alongside Achievers: losses to other players can wipe out progress Achievers care about. Say what protects it.');
  }

  if (!d.loops.length) add('gap', 'loop', 'No core loop yet.');
  else {
    if (!d.loops.some((l) => l.core)) add('gap', 'loop', 'No loop is marked as the core loop.');
    for (const l of d.loops) {
      if (!l.skill) add('gap', 'loop', `Loop "${l.name}" names no skill: a loop is a question about one skill.`);
      if (l.steps.length < 3) add('warn', 'loop', `Loop "${l.name}" has ${l.steps.length || 'no'} step${l.steps.length === 1 ? '' : 's'}: say what the player does, what they see, what they get and what that makes them want next.`);
      if (!l.types.length && total) add('warn', 'loop', `Loop "${l.name}" doesn't say which players it's for.`);
    }
    const scales = new Set(d.loops.map((l) => l.scale));
    if (d.loops.length >= 2 && !scales.has('meta') && !scales.has('session')) add('warn', 'loop', 'Nothing beyond the moment-to-moment loop: what brings a player back for another session?');
  }

  if (!liveMechs.length) add('gap', 'mechanics', 'No mechanics yet.');
  const core = liveMechs.filter((m) => m.role === 'core');
  if (core.length > 4) add('warn', 'mechanics', `${core.length} core mechanics: a clean design usually has 2-4 that combine well.`);
  for (const m of liveMechs) {
    if (!d.matrix.some((c) => c.mechanic === m.id)) add(m.role === 'candidate' ? 'warn' : 'gap', 'skills', `Mechanic "${m.name}" trains no skill: what does the player get better at by using it?`);
  }
  for (const s of d.skills) if (!d.matrix.some((c) => c.skill === s.id && find(d, 'mechanic', c.mechanic)?.role !== 'cut')) add('gap', 'skills', `Skill "${s.name}": no mechanic trains it.`);
  if (liveMechs.length && !d.skills.length) add('gap', 'skills', 'No player skills yet: name what the game trains and tests.');

  // Progression: introductions, combinations, teach → practise → master, the mastery curve.
  if (d.beats.length) {
    const introAt = {};
    d.beats.forEach((b, i) => { for (const m of b.introduces) introAt[m] ??= i; });
    d.beats.forEach((b, i) => {
      if (b.introduces.length > 2) add('warn', 'progression', `"${b.name}" introduces ${b.introduces.length} mechanics at once: introduce one at a time so each can be learned.`);
      for (const m of b.combines) if (!(introAt[m] < i) && !b.introduces.includes(m)) add('gap', 'progression', `"${b.name}" combines ${name('mechanic', m)} before it has been introduced.`);
      const gapv = (b.challenge || 0) - (b.mastery || 0);
      if (gapv >= 3) add('warn', 'progression', `"${b.name}": challenge ${b.challenge} against mastery ${b.mastery} is a spike (frustration), unless it's a deliberate test followed by relief.`);
      if (gapv <= -3) add('warn', 'progression', `"${b.name}": challenge ${b.challenge} against mastery ${b.mastery}: players will be bored here.`);
      const prev = d.beats[i - 1];
      if (prev && b.challenge - prev.challenge >= 4) add('warn', 'progression', `Challenge jumps from ${prev.challenge} to ${b.challenge} between "${prev.name}" and "${b.name}".`);
    });
    for (const m of liveMechs.filter((x) => x.role === 'core' || x.role === 'supporting')) if (introAt[m.id] == null) add('gap', 'progression', `Mechanic "${m.name}" is never introduced in the progression.`);
    for (const s of d.skills) {
      const at = (p) => d.beats.findIndex((b) => b.phases[s.id] === p);
      const t = at('teach'), p = at('practise'), mm = at('master');
      if (t < 0) add('gap', 'skills', `Skill "${s.name}" is never taught.`);
      else {
        if ((p >= 0 && p < t) || (mm >= 0 && mm < t)) add('gap', 'skills', `Skill "${s.name}" is tested before it's taught.`);
        if (mm < 0) add('warn', 'skills', `Skill "${s.name}" is never mastered: where does the game test it under pressure?`);
        else if (p < 0) add('warn', 'skills', `Skill "${s.name}" goes from taught to mastered with no practice.`);
      }
    }
  } else if (liveMechs.length) add('gap', 'progression', 'No progression yet: how are the mechanics introduced and combined over the game?');

  for (const q of d.questions.filter((x) => x.status === 'open')) add('question', 'questions', q.text);
  return out;
}

// ---------------------------------------------------------------------------
// The design as text: for Claude (with ids), the GDD and Markdown export

export function markdown(d, { ids: withIds = false } = {}) {
  const tag = (x) => (withIds ? ` [${x.id}]` : '');
  const mech = (id) => find(d, 'mechanic', id)?.name || '?';
  const skill = (id) => find(d, 'skill', id)?.name || '?';
  const mix = d.players.mix;
  const total = TYPES.reduce((s, t) => s + (mix[t] || 0), 0);
  const L = [];
  L.push(`# ${d.name}`, '');
  if (d.pitch.oneLine) L.push(`**${d.pitch.oneLine}**`, '');
  if (d.pitch.fantasy) L.push('## The fantasy', '', d.pitch.fantasy, '');
  if (d.pitch.constraints) L.push('## Constraints', '', d.pitch.constraints, '');
  L.push('## Target players', '');
  if (total) {
    for (const t of [...TYPES].sort((a, b) => mix[b] - mix[a])) if (mix[t]) L.push(`- **${TYPE_NAME[t]}: ${Math.round((mix[t] / total) * 100)}%**${d.players.reasons[t] ? `. ${d.players.reasons[t]}` : ''}`);
    if (d.players.subtypes.length) L.push(`- Subtypes: ${d.players.subtypes.join(', ')}`);
  } else L.push('(not set)');
  if (d.players.notFor) L.push(`- Not for: ${d.players.notFor}`);
  L.push('');
  L.push('## Core loop', '');
  if (!d.loops.length) L.push('(none yet)', '');
  for (const s of SCALES) for (const l of d.loops.filter((x) => x.scale === s)) {
    L.push(`### ${l.name}${l.core ? ' (core)' : ''}, ${l.scale} scale${tag(l)}`, '');
    if (l.steps.length) L.push(l.steps.join(' → '), '');
    L.push(`- Skill: ${l.skill ? skill(l.skill) : '(none named)'}`);
    if (l.types.length) L.push(`- For: ${l.types.map((t) => TYPE_NAME[t]).join(', ')}`);
    if (l.why) L.push(`- Why: ${l.why}`);
    L.push('');
  }
  L.push('## Mechanics', '');
  if (!d.mechanics.length) L.push('(none yet)', '');
  for (const m of d.mechanics) {
    L.push(`### ${m.name} (${m.role})${tag(m)}`, '');
    if (m.verb) L.push(`- The player: ${m.verb}`);
    if (m.rules) L.push(`- Rules: ${m.rules}`);
    if (m.params) L.push(`- Key parameters: ${m.params}`);
    const tr = d.matrix.filter((c) => c.mechanic === m.id);
    if (tr.length) L.push(`- Trains: ${tr.map((c) => `${skill(c.skill)}${c.weight === 'secondary' ? ' (secondary)' : ''}${c.note ? `: ${c.note}` : ''}`).join('; ')}`);
    if (m.types.length) L.push(`- For: ${m.types.map((t) => TYPE_NAME[t]).join(', ')}`);
    if (m.why) L.push(`- Why: ${m.why}`);
    L.push('');
  }
  L.push('## Player skills', '');
  if (!d.skills.length) L.push('(none yet)', '');
  for (const s of d.skills) L.push(`- **${s.name}** (${s.category})${tag(s)}${s.description ? `: ${s.description}` : ''}`);
  if (d.skills.length && d.mechanics.length) {
    const ms = d.mechanics.filter((m) => m.role !== 'cut');
    L.push('', '### Skill matrix: what each mechanic trains', '', `| Skill | ${ms.map((m) => m.name).join(' | ')} |`, `|---|${ms.map(() => '---').join('|')}|`);
    for (const s of d.skills) L.push(`| ${s.name} | ${ms.map((m) => { const c = d.matrix.find((x) => x.skill === s.id && x.mechanic === m.id); return c ? (c.weight === 'primary' ? '●' : '○') : ''; }).join(' | ')} |`);
    L.push('', '● trains it mainly, ○ also trains it.');
  }
  L.push('');
  L.push('## Progression and mastery', '');
  if (!d.beats.length) L.push('(none yet)', '');
  d.beats.forEach((b, i) => {
    L.push(`### ${i + 1}. ${b.name}${tag(b)}`, '');
    if (b.introduces.length) L.push(`- Introduces: ${b.introduces.map(mech).join(', ')}`);
    if (b.combines.length) L.push(`- Combines: ${b.combines.map(mech).join(' + ')}`);
    if (b.twist) L.push(`- Twist: ${b.twist}`);
    L.push(`- Challenge ${b.challenge}/10 against expected mastery ${b.mastery}/10`);
    const ph = Object.entries(b.phases).filter(([s]) => find(d, 'skill', s));
    if (ph.length) L.push(`- Skills: ${ph.map(([s, p]) => `${skill(s)}: ${p}`).join('; ')}`);
    L.push('');
  });
  if (d.beats.length && d.skills.length) {
    const short = { teach: 'Teach', practise: 'Practise', master: 'Master' };
    L.push('### Where each skill is taught, practised and mastered', '', `| Skill | ${d.beats.map((b, i) => `${i + 1}. ${b.name}`).join(' | ')} |`, `|---|${d.beats.map(() => '---').join('|')}|`);
    for (const s of d.skills) L.push(`| ${s.name} | ${d.beats.map((b) => short[b.phases[s.id]] || '').join(' | ')} |`);
    L.push('');
  }
  const open = d.questions.filter((q) => q.status === 'open');
  if (open.length) { L.push('## Open questions', ''); for (const q of open) L.push(`- ${q.text}${tag(q)}`); L.push(''); }
  return L.join('\n');
}

// What the director changed by hand since Claude's last reply, so Claude can react to it.
function editsSince(d) {
  if (!d.seen) return [];
  const was = d.seen;
  const out = [];
  for (const k of ['oneLine', 'fantasy', 'constraints']) if ((was.pitch?.[k] || '') !== d.pitch[k]) out.push(`pitch ${k}: "${one(d.pitch[k], 200)}"`);
  if (JSON.stringify(was.players) !== JSON.stringify(d.players)) out.push('the target players');
  for (const [kind, key] of Object.entries(KINDS)) {
    const before = new Map((was[key] || []).map((x) => [x.id, x]));
    for (const x of d[key]) {
      const b = before.get(x.id);
      if (!b) out.push(`added ${kind} "${x.name}"`);
      else if (JSON.stringify(b) !== JSON.stringify(x)) out.push(`changed ${kind} "${x.name}" (${Object.keys(x).filter((f) => JSON.stringify(b[f]) !== JSON.stringify(x[f])).join(', ')})`);
      before.delete(x.id);
    }
    for (const b of before.values()) out.push(`removed ${kind} "${b.name}"`);
  }
  if (JSON.stringify(was.matrix) !== JSON.stringify(d.matrix)) out.push('the skill matrix');
  return out;
}

// ---------------------------------------------------------------------------
// The conversation

const ITEM = {
  type: 'object',
  description: 'The fields to set. Only the ones that change; a new item needs a name.',
  properties: {
    name: { type: 'string' },
    at: { type: 'integer', description: 'New items only: 1-based position in the list (beats are in play order). Omit to add at the end.' },
    scale: { enum: SCALES, description: 'loop' },
    skill: { type: 'string', description: 'loop: the one skill it is about (skill id or name).' },
    steps: { type: 'array', items: { type: 'string' }, maxItems: 8, description: 'loop: what the player does, sees, gets, and what that makes them want next; short.' },
    core: { type: 'boolean', description: 'loop: the core loop.' },
    types: { type: 'array', items: { enum: TYPES }, description: 'loop or mechanic: the player types it serves.' },
    verb: { type: 'string', description: 'mechanic: what the player does, one line.' },
    rules: { type: 'string', description: 'mechanic: how it works.' },
    params: { type: 'string', description: 'mechanic: the atomic parameters that tune it (e.g. "dash distance, cooldown, i-frames").' },
    role: { enum: ROLES, description: 'mechanic' },
    category: { enum: SKILL_KINDS, description: 'skill' },
    description: { type: 'string', description: 'skill: what getting better at it looks like.' },
    introduces: { type: 'array', items: { type: 'string' }, description: 'beat: mechanics introduced here (ids or names).' },
    combines: { type: 'array', items: { type: 'string' }, description: 'beat: known mechanics combined here.' },
    twist: { type: 'string', description: 'beat: what is new about it for the player.' },
    challenge: { type: 'integer', minimum: 1, maximum: 10, description: 'beat: how hard it is.' },
    mastery: { type: 'integer', minimum: 1, maximum: 10, description: 'beat: how good a player arriving here is expected to be.' },
    why: { type: 'string', description: 'loop or mechanic: why it is in the design.' },
  },
};

const CHANGE = {
  type: 'object',
  required: ['summary', 'op'],
  properties: {
    summary: { type: 'string', description: 'The button text: a short line, e.g. "Add mechanic: Grapple" or "Teach Timing in beat 1".' },
    op: { enum: ['pitch', 'players', 'upsert', 'remove', 'link', 'phase', 'question'] },
    oneLine: { type: 'string', description: 'pitch' }, fantasy: { type: 'string', description: 'pitch' }, constraints: { type: 'string', description: 'pitch' },
    mix: { type: 'object', description: 'players: weights 0-100 per type (shares are worked out from them).', properties: Object.fromEntries(TYPES.map((t) => [t, { type: 'integer', minimum: 0, maximum: 100 }])) },
    reasons: { type: 'object', description: 'players: why each type, per type.', properties: Object.fromEntries(TYPES.map((t) => [t, { type: 'string' }])) },
    subtypes: { type: 'array', items: { enum: Object.keys(SUBTYPES) }, description: 'players: the Bartle subtypes that matter most.' },
    notFor: { type: 'string', description: 'players: who it is deliberately not for.' },
    kind: { enum: Object.keys(KINDS), description: 'upsert, remove' },
    ref: { type: 'string', description: 'upsert (to change an existing item), remove: its id or exact name.' },
    item: ITEM,
    skill: { type: 'string', description: 'link, phase: skill id or name.' },
    mechanic: { type: 'string', description: 'link: mechanic id or name.' },
    weight: { enum: ['primary', 'secondary', 'none'], description: 'link: how much the mechanic trains the skill; none removes the link.' },
    note: { type: 'string', description: 'link: how the mechanic exercises the skill, one line.' },
    beat: { type: 'string', description: 'phase: beat id or name.' },
    phase: { enum: [...PHASES, 'none'], description: 'phase: what this beat does for the skill.' },
    text: { type: 'string', description: 'question: an open design question to keep on the list.' },
  },
};

const replySchema = (max = 24) => ({
  type: 'object',
  required: ['changes'],
  properties: {
    reply: { type: 'string', description: 'Only if you did not already write your reply as message text before this.' },
    changes: { type: 'array', maxItems: max, items: CHANGE, description: 'Concrete changes to the design you propose, or that record what the director decided. Each becomes a button; nothing changes until they apply it. Empty when the exchange decided nothing concrete.' },
    resolves: { type: 'array', items: { type: 'string' }, description: 'Ids of open questions this exchange settled.' },
  },
});
const REPLY_SCHEMA = replySchema();
const GDD_MAX = 90; // changes one GDD read may make

const FRAMEWORKS = `Bartle's player types, as the design target. Achievers want goals and visible progress (Planners pursue long goals deliberately; Opportunists take what chances come). Explorers want to understand and discover (Scientists experiment methodically; Hackers poke for surprises and secrets). Socializers want people (Networkers meet new ones; Friends play with people they know). Killers want to act on other players (Politicians with forethought: reputation, alliances; Griefers for the immediate reaction). The types interact: Killers drive Socializers and Achievers away unless the design contains them (opt-in conflict, protected progress, safe spaces); Achievers need goals others can see; Explorers are the most self-sufficient but need depth that rewards understanding; Socializers need reasons to talk and to come back together. A mix is fine when it's deliberate: one type leads, and the design says how the others are kept.

Rational Game Design: design from player skills. A skill is something the player gets measurably better at: motor (timing, aim, execution), perception (reading tells, spotting threats), decision (risk, priorities, routing, resource trade-offs), knowledge (rules, enemy patterns, the map), social (coordination, persuasion, reading people). Each mechanic exists to exercise one or more skills; its atomic parameters (distances, timings, costs) set how hard. Every skill goes through teach (introduced alone, safely, with clear signs), practise (variations and rising pressure), master (combined with other skills, tested under pressure, no help). New mechanics arrive one at a time, then combine with ones the player knows: combinations are where depth comes from, not new verbs. Challenge tracks the player's growing mastery (the flow channel): spikes only as deliberate tests, followed by relief.

The Readable Loop (Ballast's loop framework): a loop is a readable question with an uncertain answer about one skill. Signs come before outcomes, so the player can predict and then act. The answer stays open for new and expert players alike. Feedback is in proportion to what the player did. Every pass changes what the player knows, has or wants; when it stops teaching, the loop needs an arc. Loops nest across time scales: moment, encounter, session, meta; the answer at one scale feeds the question at the next.`;

function systemPrompt(d, game) {
  return `You're a senior game designer working with ${orch.directorName()}, a solo developer, on a game design in Ballast's design mode. This is a conversation between two designers, not a generator: you think out loud together and build the design up over many exchanges.

How to work:
- Be a critical partner. When an idea is weak, generic, unclear, or works against the target players or the rest of the design, say so plainly and why, then offer a better direction. Don't flatter, and don't agree to be agreeable. Credit what's genuinely good in a few words.
- Ask at most two or three questions per turn: the ones whose answers change the design most. Don't ask what you can propose yourself; propose it and say it's a proposal.
- Point out gaps and contradictions. Ballast's own checks of the design are listed with it; raise the ones that matter at this stage, not all of them every turn.
- Recommend. When there's a choice, pick one and say why; mention the alternative in a line if it's close.
- Aim for a clean design: a few mechanics that combine well beat many. Every mechanic earns its place by training a skill the target players care about. Name what to cut when something doesn't earn its place.
- Keep replies short and plain: a few short paragraphs or bullets, no long essays, no headings unless it's long. The director reads them between other work. Use player-facing language; explain any term of art in a few words the first time.
- When the design is nearly empty, start with the idea itself: the fantasy, who it's for, and the thing the player does most.
- You can search the web for comparable games and what's known about them. Name comparables when they sharpen a point.${game ? `
- This design is attached to the game "${game.name}". ${game.repoPath ? `Its files are in ${game.subdir ? path.join(game.repoPath, game.subdir) : game.repoPath}. ` : ''}${gddedit.currentFile(game) ? `Its current GDD is ${gddedit.currentFile(game)}. ` : ''}Read them when the question touches what already exists; say when the design and the game disagree.` : ''}
- Don't change files.

Changing the design: after your reply, return the changes as structured output. Each becomes a button the director presses to apply it, so propose concrete changes freely when you suggest something specific, and record what the director decided in their message without being asked. Don't re-propose something they just turned down, and keep their own words where they wrote them. Refer to existing items by id or exact name; a change can refer to an item added earlier in the same list by its name. Use a separate change per item, link and phase so the director can take some and leave others. Put open design questions worth tracking (not the ones you're asking right now) in question changes, and list the ids of open questions this exchange settled in resolves.
The design's parts: the pitch (one line, the fantasy, constraints); the players (a weight 0-100 per Bartle type, reasons, subtypes, who it's not for); loops (name, scale, its one skill, steps, the types it serves, core or not); mechanics (what the player does, rules, key parameters, role: core, supporting, candidate or cut; types served); skills (name, category, what getting better looks like); the skill matrix (link: a mechanic trains a skill, primary or secondary, with how); beats in play order (mechanics introduced, mechanics combined, the twist, challenge and expected mastery 1-10, and per skill: teach, practise or master).

${FRAMEWORKS}`;
}

function turnPrompt(d, text) {
  const cs = checks(d).filter((c) => c.level !== 'question');
  const edits = editsSince(d);
  const turns = d.chat.filter((m) => m.status !== 'thinking' && !m.error && m.text).slice(-16)
    .map((m) => `${m.role === 'director' ? 'Director' : 'You'}: ${clip(m.text, 3000)}${m.changes?.length ? `\n(Your proposed changes: ${m.changes.map((c) => `${c.summary} [${c.status}]`).join('; ')})` : ''}`).join('\n\n---\n\n');
  return `The design as it stands (ids in brackets):

${markdown(d, { ids: true })}
Ballast's checks of the design right now:
${cs.map((c) => `- ${c.level === 'gap' ? 'Gap' : 'Warning'} (${c.area}): ${c.text}`).join('\n') || '- none'}
${edits.length ? `\nThe director changed by hand since your last reply: ${edits.join('; ')}.\n` : ''}
${turns ? `The conversation so far:\n\n${turns}\n\n---\n\n` : ''}Director: ${text}

Write your reply to the director as your message text first. Then return the structured output with the changes.`;
}

export function say(id, { text = '' } = {}) {
  const d = get(id);
  text = String(text || '').trim();
  must(text, 'Write something first.');
  must(!busy.has(id), 'Claude is still answering on this design.', 409);
  const acct = must(pickAccount(), 'No logged-in account has usage free right now.');
  const q = { id: uid('m'), role: 'director', text: text.slice(0, 8000), at: Date.now() };
  const a = { id: uid('m'), role: 'claude', text: '', at: Date.now(), status: 'thinking', account: acct.name, changes: [] };
  const prompt = turnPrompt(d, q.text);
  d.chat.push(q, a);
  d.chat = d.chat.slice(-300);
  busy.add(id);
  write(d);
  reply(d, acct, a, prompt).catch((err) => Object.assign(a, { status: 'error', error: true, text: `Couldn't answer: ${err.message}` })).finally(() => {
    busy.delete(id);
    live.delete(id);
    if (a.status === 'thinking') a.status = 'done';
    a.at = Date.now();
    write(d);
  });
  return { ok: true, account: acct.name };
}

async function reply(d, acct, a, prompt, { max = 24, dirs = [] } = {}) {
  const game = d.gameId ? orch.getGame(d.gameId) : null;
  const folder = game?.repoPath ? (game.subdir ? path.join(game.repoPath, game.subdir) : game.repoPath) : null;
  const sysFile = path.join(paths.tmp, `design-${d.id}.md`);
  fs.writeFileSync(sysFile, systemPrompt(d, game));
  const gddDir = game && gddedit.currentFile(game) ? path.dirname(gddedit.currentFile(game)) : null;
  let text = '';
  let last = 0;
  const push = (force) => { if (force || Date.now() - last > 150) { last = Date.now(); live.set(d.id, { text, account: acct.name }); bus.emit('event', { type: 'design-live', id: d.id, text, account: acct.name }); } };
  const { result, stderr, code } = await claude.runQuick({
    account: acct,
    cwd: folder && fs.existsSync(folder) ? folder : undefined,
    args: [
      '--include-partial-messages', '--append-system-prompt-file', sysFile,
      '--model', d.model || db.settings.designModel || 'opus',
      '--tools', 'Read,Glob,Grep,WebSearch,WebFetch', '--permission-mode', 'dontAsk', '--allowedTools', 'Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch',
      ...(gddDir ? ['--add-dir', gddDir] : []), ...dirs.filter((x) => x && x !== gddDir).flatMap((x) => ['--add-dir', x]),
      '--json-schema', JSON.stringify(max === 24 ? REPLY_SCHEMA : replySchema(max)),
    ],
    prompt,
    onMessage: (m) => {
      if (m.type === 'stream_event' && !m.parent_tool_use_id && m.event?.type === 'content_block_delta' && m.event.delta?.type === 'text_delta') { text += m.event.delta.text; push(); }
      else if (m.type === 'stream_event' && !m.parent_tool_use_id && m.event?.type === 'message_start' && text) text += '\n\n';
      else if (m.type === 'rate_limit_event') orch.updateUsage(acct, m.rate_limit_info || {});
    },
  });
  if (result) recordUsage({ account: acct, gameId: d.gameId || null, kind: 'design', result });
  const out = result?.structured_output || {};
  const body = (text.trim() || String(out.reply || '').trim() || (result?.structured_output ? '' : String(result?.result || '').trim()));
  must(body, result?.is_error ? clip(result.result, 300) || 'Claude returned an error.' : (stderr || `claude exited with ${code}`).trim().split('\n').slice(-2).join(' ').slice(0, 300));
  a.text = body;
  a.cost = result?.total_cost_usd || 0;
  a.changes = (out.changes || []).filter((c) => c && c.op).slice(0, max).map((c) => {
    const { summary, ...op } = c;
    return { id: uid('c'), summary: one(summary || op.op, 140), op, status: 'pending' };
  });
  // Questions it settled are closed straight away: the director sees them under Resolved.
  for (const qid of out.resolves || []) { const q = d.questions.find((x) => x.id === qid && x.status === 'open'); if (q) q.status = 'resolved'; }
  d.seen = contentOf(d);
  a.status = 'done';
}

// ---------------------------------------------------------------------------
// From the GDD

const gddVersionOf = (game) => game?.gdd?.versions?.at(-1)?.v || 0;
const hasGdd = (game) => !!(gddVersionOf(game) || game?.roadmap?.features?.length || game?.gddReview?.files?.length);

// The game's design, worked out from its GDD (made and attached if it has none yet).
export function fromGdd(gameId) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  must(hasGdd(game), `${game.name} has no GDD to work from yet.`);
  let d = list({ gameId }).map((x) => get(x.id))[0];
  if (!d) { d = blank({ name: `${game.name} design`, gameId }); cache.set(d.id, d); write(d); }
  must(!busy.has(d.id), 'Claude is still answering on this design.', 409);
  syncFromGdd(d);
  return publicDesign(d.id);
}

// One turn of Claude reading the GDD and changing the design to match; its changes are applied.
function syncFromGdd(d) {
  const game = d.gameId && orch.getGame(d.gameId);
  if (!game || busy.has(d.id)) return false;
  const acct = pickAccount();
  if (!acct) { d.gddSync = { status: 'error', error: 'No logged-in account has usage free right now.', at: Date.now() }; write(d, { touch: false }); return false; }
  const v = gddVersionOf(game);
  const was = d.fromGdd?.v;
  const empty = !d.pitch.oneLine && !d.loops.length && !d.mechanics.length && !d.skills.length;
  const text = empty || !d.fromGdd
    ? `Work this design out from ${game.name}'s GDD${v ? ` (v${v})` : ''}. Read all of it, then fill in the pitch, the target players, the loops, the mechanics, the skills and which mechanics train them, and the progression beats in play order, as the GDD describes them. Where the GDD is silent or vague, add an open question rather than invent. Keep what's already in the design where the GDD agrees with it.`
    : `${game.name}'s GDD has moved on (v${was || '?'} → v${v}). Bring the design in step with it: change what the GDD changed, add what it added, remove what it cut. Keep the director's own edits unless the GDD now contradicts them, and say which ones it does.`;
  const q = { id: uid('m'), role: 'director', auto: true, text, at: Date.now() };
  const a = { id: uid('m'), role: 'claude', text: '', at: Date.now(), status: 'thinking', account: acct.name, changes: [] };
  d.chat.push(q, a);
  d.chat = d.chat.slice(-300);
  d.gddSync = { status: 'running', at: Date.now(), v };
  busy.add(d.id);
  write(d);
  (async () => {
    const { files } = await gddrev.pullLatest(game).catch(() => ({ files: [] }));
    const where = files.length ? `\n\nThe GDD, as plain text: ${files.join(', ')}.` : gddedit.currentFile(game) ? `\n\nThe GDD: ${gddedit.currentFile(game)}.` : '';
    const prompt = `${turnPrompt(d, text)}${where}\nThis is Ballast keeping the design in step with the GDD, not the director talking: your changes are applied straight away (the director can undo them), so make every one the GDD supports. Write a short reply: what you filled in or changed, and the open questions that matter most.`;
    await reply(d, acct, a, prompt, { max: GDD_MAX, dirs: [gddrev.gddDirOf(game)] });
    if (a.changes.length) applyChanges(d.id, a.id);
    d.seen = contentOf(d); // what Claude applied isn't the director's hand edits
    d.fromGdd = { v, at: Date.now() };
    d.gddSync = { status: 'done', at: Date.now(), v, applied: a.changes.filter((c) => c.status === 'applied').length, failed: a.changes.filter((c) => c.status === 'failed').length };
  })().catch((err) => {
    Object.assign(a, { status: 'error', error: true, text: `Couldn't work it out from the GDD: ${err.message}` });
    d.gddSync = { status: 'error', error: err.message, at: Date.now(), v };
  }).finally(() => {
    busy.delete(d.id);
    live.delete(d.id);
    if (a.status === 'thinking') a.status = 'done';
    a.at = Date.now();
    write(d);
  });
  return true;
}

// A new GDD version: designs kept from the GDD catch up (unless the design itself wrote it).
gddedit.acceptHooks.push((game, gd) => {
  for (const x of list({ gameId: game.id })) {
    const d = get(x.id);
    if (!d.fromGdd) continue;
    const ours = d.sent?.some((s) => s.draftId === gd.id) || d.production?.draftId === gd.id;
    if (ours) { d.fromGdd = { v: gddVersionOf(game), at: Date.now() }; write(d, { touch: false }); continue; }
    syncFromGdd(d);
  }
});

// ---------------------------------------------------------------------------
// Carrying it on

// Into the attached game's GDD, through the normal GDD draft (review, then accept).
export async function toGdd(id) {
  const d = get(id);
  const game = must(d.gameId && orch.getGame(d.gameId), 'Attach the design to a game first.');
  const md = markdown(d);
  if (!game.gdd?.versions?.length) {
    const src = gddedit.sourceOf(game);
    must(src.kind === 'ballast', `${game.name}'s GDD isn't in Ballast yet. Import it on the GDD tab (Document view) first, then send the design: it becomes a draft of edits to that GDD.`);
    await gddedit.importGdd(game.id, { text: md, name: `the design "${d.name}"` });
    d.sent.push({ at: Date.now(), gameId: game.id, kind: 'import' });
    write(d, { touch: false });
    return { imported: true, game: game.name };
  }
  const file = path.join(path.dirname(gddedit.currentFile(game)), `design-${d.id}.md`);
  fs.writeFileSync(file, md);
  const draft = gddedit.draft(game.id, {
    feedback: `Bring the GDD in line with the game design worked out with the director on Ballast's Design page, saved in ${file}. Read it in full.
Add or update the GDD's sections on: the target players (the Bartle mix and why), the core loop(s), the mechanics, the progression (how mechanics are introduced and combined, the challenge and mastery curve), and the player skills (what each mechanic trains, where each skill is taught, practised and mastered; keep the tables).
Where the GDD already covers something, edit it in place, in the GDD's own structure and words. Where the GDD says something different, the design wins, but ask where the difference looks deliberate. Leave alone what the design doesn't cover. Leave the design's open questions out of the GDD.`,
    from: `the design "${d.name}"`,
  });
  d.sent.push({ at: Date.now(), gameId: game.id, kind: 'draft', draftId: draft.id });
  write(d, { touch: false });
  return { draftId: draft.id, game: game.name };
}

// ---------------------------------------------------------------------------
// Put into production: (1) a readiness check, (2) the game's GDD written in the AI-first format from
// the design and its conversation, reviewed as a normal GDD draft, (3) once the director accepts it,
// the roadmap (sections by system, milestones from First playable), the GDD tree's subsections, and a
// suggested first gameplay goal on the Pipeline. Nothing starts building on its own: the goal is only
// a suggestion, and autopilot is left as it is.

const READY_SCHEMA = {
  type: 'object', required: ['verdict', 'items'],
  properties: {
    verdict: { type: 'string', description: 'Two plain sentences: is it ready to build, and the one thing that matters most.' },
    items: {
      type: 'array', maxItems: 10,
      items: {
        type: 'object', required: ['severity', 'area', 'text', 'fix'],
        properties: {
          severity: { enum: ['blocker', 'risk', 'note'], description: 'blocker: agents would have to guess at the core of the game. risk: likely rework later. note: worth knowing.' },
          area: { type: 'string', description: 'players, loop, mechanics, skills, progression, scope or content.' },
          text: { type: 'string', description: 'The gap, in one plain sentence.' },
          fix: { type: 'string', description: 'What to settle in the design to close it, in one sentence.' },
        },
      },
    },
  },
};

const prodOf = (d) => (d.production ||= { stage: 'idle', steps: {} });
const pstep = (d, key, patch) => { const p = prodOf(d); p.steps[key] = { ...(p.steps[key] || {}), ...patch, at: Date.now() }; write(d, { touch: false }); };
const serious = (p) => [...(p.check?.ballast || []), ...(p.check?.claude?.items || []).filter((x) => x.severity === 'blocker')];

// (1) Ballast's own gaps straight away, then a quick read by Claude: is it buildable without guessing?
export function productionCheck(id) {
  const d = get(id);
  must(!busy.has(`${id}:prod`), 'Already working on this.', 409);
  const acct = must(pickAccount(), 'No logged-in account has usage free right now.');
  const p = prodOf(d);
  must(['idle', 'checking', 'checked'].includes(p.stage), 'This design is already past the check. Start again to check it anew.', 409);
  Object.assign(p, { stage: 'checking', error: null, override: false, check: { at: Date.now(), ballast: checks(d).filter((c) => c.level === 'gap'), claude: { status: 'thinking' } } });
  write(d, { touch: false });
  busy.add(`${id}:prod`);
  (async () => {
    const { result } = await claude.runQuick({
      account: acct,
      args: ['--model', 'sonnet', '--tools', '', '--permission-mode', 'dontAsk', '--json-schema', JSON.stringify(READY_SCHEMA)],
      prompt: `A solo developer wants to put this game design into production: AI agents will build it from a GDD written from the design, a ticket at a time, starting with the core loop at L0 Greybox (placeholder art, proves the idea is fun). Judge whether it is ready for that.

Blockers are gaps that would make the agents guess at the heart of the game: no core loop, a core mechanic with no rules or no numbers to start from, no idea what the first playable must prove, target players missing. Risks are things that will likely cause rework later. Notes are worth knowing. Don't list polish, content volume or late-game detail as blockers: those can come after the first playable. At most ten items, most important first. Plain words.

The design:

${markdown(d, { ids: false })}

Ballast's own checks found these gaps:
${p.check.ballast.map((c) => `- (${c.area}) ${c.text}`).join('\n') || '- none'}`,
    });
    if (result) recordUsage({ account: acct, gameId: d.gameId || null, kind: 'design-ready', result });
    const out = must(result?.structured_output, clip(result?.result, 300) || 'No answer came back.');
    p.check.claude = { status: 'done', verdict: one(out.verdict, 600), items: (out.items || []).slice(0, 10).map((x) => ({ severity: ['blocker', 'risk', 'note'].includes(x.severity) ? x.severity : 'note', area: one(x.area, 30), text: one(x.text, 300), fix: one(x.fix, 300) })) };
    p.stage = 'checked';
  })().catch((err) => { p.check.claude = { status: 'error', error: one(err.message, 300) }; p.stage = 'checked'; })
    .finally(() => { busy.delete(`${id}:prod`); write(d, { touch: false }); });
  return publicDesign(id);
}

// (2) The GDD. A game without a GDD gets its first one; a game with one gets the design's systems added
// as AI-first sections (or, if the director picks it, the whole GDD rewritten with the design in it).
export async function productionDraft(id, { override = false, mode = 'add' } = {}) {
  const d = get(id);
  const p = prodOf(d);
  must(p.check, 'Run the readiness check first.');
  must(p.stage !== 'checking', 'The readiness check is still running.', 409);
  const game = must(d.gameId && orch.getGame(d.gameId), 'Make it a game first: production needs a game to build.');
  if (serious(p).length && !override) throw Object.assign(new Error(`${serious(p).length} serious gap${serious(p).length > 1 ? 's' : ''}: settle them in the design, or go ahead anyway.`), { status: 409 });
  must(!busy.has(`${id}:prod`), 'Already working on this.', 409);
  busy.add(`${id}:prod`);
  try {
    // A GDD that lives elsewhere (Claude Docs, the repo) is brought into Ballast first.
    if (!game.gdd?.versions?.length) await gddedit.importGdd(game.id).catch(() => null);
    const has = !!game.gdd?.versions?.length;
    const dir = path.join(HOME, 'gdd', game.id);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `design-${d.id}.md`);
    const talk = path.join(dir, `design-${d.id}-conversation.md`);
    fs.writeFileSync(file, markdown(d));
    fs.writeFileSync(talk, `# The conversation behind "${d.name}"\n\n${d.chat.filter((m) => m.text && !m.error).map((m) => `**${m.role === 'director' ? 'Director' : 'Claude'}:** ${m.text}${m.changes?.length ? `\n\n_Proposed changes: ${m.changes.map((c) => `${c.summary} (${c.status})`).join('; ')}_` : ''}`).join('\n\n---\n\n')}\n`);
    const rewrite = !has || mode === 'rewrite';
    const what = !has ? 'Write the game\'s first GDD' : rewrite ? 'Rewrite the whole GDD, with the design in it,' : 'Add the design\'s systems to the GDD';
    const feedback = `Put the game design "${d.name}" into production. ${what} in the AI-first format, so AI agents can build the game from it.
The design, worked out with the director on Ballast's Design page, is in ${file}. The conversation that produced it is in ${talk}. Read both in full: the design is the source of truth for the players, loops, mechanics, progression and skills; the conversation says why, and what the director turned down.
How the design maps into the GDD:
- Each core loop and each core or supporting mechanic becomes a system section. Candidate mechanics go under Open questions; cut ones are left out.
- The skill matrix becomes the Skills table and each system's Purpose. Keep the design's skill names; give each a stable id.
- The progression beats become the progression (what each beat introduces and combines, its twist, the challenge and mastery curve) and the content tables.
- The design's open questions become OPEN items, each with the default to build on.
- The core loop comes first in the build order, at L0 Greybox. Its L0 done checks are what the First playable milestone proves.
- Every done check is something an agent can verify: a test, a gym check, or a capture.${has && !rewrite ? '\nAdd each system as a new section. Where the GDD already has a section on the same system, rewrite that section into the AI-first format, keeping its decisions; where it says something different, the design wins, but ask where the difference looks deliberate. Add or update the Skills, Build order and Open questions sections. Leave the rest of the GDD as it is.' : ''}${has && rewrite ? '\nKeep every decision in the current GDD that the design doesn\'t change; list anything you leave out in dropped.' : ''}`;
    const gd = gddedit.draft(game.id, { feedback, mode: rewrite ? 'rewrite' : 'edit', model: 'opus', title: `Put "${d.name}" into production: the ${has && !rewrite ? 'design\'s systems in the GDD' : has ? 'GDD rewritten' : 'first GDD'}, AI-first`, from: `the design "${d.name}"` });
    Object.assign(p, { stage: 'drafting', override: !!override, gameId: game.id, draftId: gd.id, mode: rewrite ? 'rewrite' : 'add', steps: {}, error: null });
    d.sent.push({ at: Date.now(), gameId: game.id, kind: 'production', draftId: gd.id });
    write(d, { touch: false });
    return publicDesign(id);
  } finally { busy.delete(`${id}:prod`); }
}

// Where the GDD draft stands, from the game (the draft is reviewed on the GDD tab).
function draftOf(p) {
  const game = p.gameId && orch.getGame(p.gameId);
  return game?.gdd?.drafts?.find((x) => x.id === p.draftId) || null;
}

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
async function until(test, { every = 4000, max = 60 * 60e3 } = {}) {
  const end = Date.now() + max;
  while (Date.now() < end) { const v = test(); if (v) return v; await sleep(every); }
  throw new Error('Took longer than an hour.');
}

// (3) After the director accepts the GDD: roadmap, subsections, a suggested first goal. Each step
// waits for the one before; a step that can't run says why and the chain carries on where it can.
async function afterAccept(d, game) {
  const p = prodOf(d);
  const key = `${d.id}:after`;
  if (busy.has(key)) return;
  busy.add(key);
  p.stage = 'setting-up';
  write(d, { touch: false });
  try {
    // Roadmap: sections by system, with the default milestones (First playable first).
    if (p.steps.roadmap?.status !== 'done' && p.steps.roadmap?.status !== 'skipped') {
      if (!game.repoPath) pstep(d, 'roadmap', { status: 'skipped', note: 'The game has no folder yet, so the roadmap can\'t read the code. Break it down on the Roadmap tab once it has one.' });
      else if (game.roadmap?.features?.length) pstep(d, 'roadmap', { status: 'skipped', note: `The game already has ${game.roadmap.features.length} sections, so they were kept. If the new GDD changes them, break it down again on the Roadmap tab (that replaces the sections).` });
      else {
        pstep(d, 'roadmap', { status: 'running' });
        if (game.roadmap?.status !== 'running') roadmap.start(game.id, { scheme: 'systems' });
        await until(() => game.roadmap?.status !== 'running');
        if (game.roadmap?.status === 'error') throw Object.assign(new Error(`Roadmap: ${game.roadmap.error}`), { step: 'roadmap' });
        pstep(d, 'roadmap', { status: 'done', note: `${game.roadmap.features.length} sections, milestones from ${game.roadmap.milestones?.[0]?.name || 'First playable'}.` });
      }
    }
    // The GDD tree: each section split into the parts a director builds and judges one at a time.
    if (game.roadmap?.features?.length && p.steps.tree?.status !== 'done') {
      pstep(d, 'tree', { status: 'running' });
      gddtree.breakDown(game.id);
      await until(() => game.roadmap.features.every((f) => !['queued', 'thinking'].includes(f.subsStatus?.status)));
      const bad = game.roadmap.features.filter((f) => f.subsStatus?.status === 'error');
      pstep(d, 'tree', { status: 'done', note: `${game.roadmap.features.reduce((s, f) => s + (f.subs?.length || 0), 0)} subsections${bad.length ? `; ${bad.length} section${bad.length > 1 ? 's' : ''} failed (try again on the GDD tree)` : ''}.` });
    } else if (!game.roadmap?.features?.length) pstep(d, 'tree', { status: 'skipped', note: 'No sections to split yet.' });
    // A suggested first gameplay goal. Only a suggestion: the director sets it on the Pipeline tab.
    const track = game.pipeline?.tracks?.gameplay;
    const going = pipeline.trackGoals(track).filter((g) => g.status === 'active');
    if (going.length) pstep(d, 'suggest', { status: 'skipped', note: `Gameplay already has a goal: "${going[0].title}".` });
    else if (!game.repoPath) pstep(d, 'suggest', { status: 'skipped', note: 'The game has no folder yet.' });
    else {
      pstep(d, 'suggest', { status: 'running' });
      pipeline.suggest(game.id, 'gameplay');
      await until(() => game.pipeline?.tracks?.gameplay?.suggestion?.status !== 'thinking');
      const s = game.pipeline.tracks.gameplay.suggestion;
      if (s?.status === 'error') throw Object.assign(new Error(`Pipeline suggestion: ${s.error}`), { step: 'suggest' });
      pstep(d, 'suggest', { status: 'done', note: s?.title ? `"${s.title}"` : '' });
    }
    p.stage = 'done';
    orch.feedPost(game.id, { kind: 'system', from: 'Design', text: `"${d.name}" is in production: the AI-first GDD is saved${p.steps.roadmap?.status === 'done' ? ', the roadmap has its sections and milestones' : ''}${p.steps.tree?.status === 'done' ? ', the GDD tree its subsections' : ''}${p.steps.suggest?.status === 'done' ? ', and the Pipeline tab has a suggested first gameplay goal waiting for you to set it' : ''}. Nothing builds until you set a goal or turn autopilot on.` });
  } catch (err) {
    if (err.step) pstep(d, err.step, { status: 'error', note: one(err.message, 300) });
    Object.assign(p, { stage: 'error', error: one(err.message, 300) });
  } finally {
    busy.delete(key);
    write(d, { touch: false });
  }
}

// Carry on after a failed step or a restart.
export function productionContinue(id) {
  const d = get(id);
  const p = prodOf(d);
  const game = must(p.gameId && orch.getGame(p.gameId), 'The game is gone.');
  must(draftOf(p)?.status === 'accepted', 'Accept the GDD draft first (GDD tab).');
  for (const k of Object.keys(p.steps)) if (p.steps[k].status === 'error' || p.steps[k].status === 'running') p.steps[k].status = 'pending';
  afterAccept(d, game);
  return publicDesign(id);
}

// Start over (a new check), e.g. after changing the design.
export function productionReset(id) {
  const d = get(id);
  must(!busy.has(`${id}:prod`) && !busy.has(`${id}:after`), 'Still working on it.', 409);
  d.production = { stage: 'idle', steps: {} };
  write(d, { touch: false });
  return publicDesign(id);
}

// What the page shows: the stage, the check, the draft's state on the GDD tab, the steps after it.
function publicProduction(d) {
  const p = d.production;
  if (!p || p.stage === 'idle') return null;
  const gd = draftOf(p);
  let stage = p.stage;
  if (stage === 'drafting' && gd) stage = gd.status === 'thinking' ? 'drafting' : gd.status === 'review' ? 'review' : gd.status === 'accepted' ? 'accepted' : gd.status === 'discarded' ? 'discarded' : gd.status === 'error' ? 'draft-error' : stage;
  return { ...p, stage, serious: serious(p).length, draft: gd ? { id: gd.id, status: gd.status, summary: gd.summary, questions: gd.questions?.length || 0, version: gd.version, error: gd.error, writeBack: gd.writeBack } : null };
}

gddedit.acceptHooks.push((game, gd) => {
  for (const x of list({ gameId: game.id })) {
    const d = get(x.id);
    if (d.production?.draftId === gd.id) { afterAccept(d, game); return; }
  }
});

export function initProduction() {
  let wait = 20e3;
  for (const x of list()) {
    const d = get(x.id);
    if (d.gddSync?.status === 'running') { d.gddSync = { ...d.gddSync, status: 'error', error: 'Ballast restarted while reading the GDD.' }; write(d, { touch: false }); }
    const game = d.gameId && orch.getGame(d.gameId);
    if (d.fromGdd && game && (game.status || 'active') === 'active' && gddVersionOf(game) > (d.fromGdd.v || 0)) { setTimeout(() => syncFromGdd(get(d.id)), wait).unref?.(); wait += 60e3; }
    const p = d.production;
    if (!p) continue;
    if (p.stage === 'checking') Object.assign(p, { stage: 'checked', check: { ...p.check, claude: { status: 'error', error: 'Ballast restarted during the check. Check again.' } } });
    else if (p.stage === 'setting-up') Object.assign(p, { stage: 'error', error: 'Ballast restarted while setting up. Press Continue.' });
    else continue;
    write(d, { touch: false });
  }
}

// A game brief written from the design, for "Make it a game". No model: it's the design, condensed.
export function brief(id) {
  const d = get(id);
  const mix = d.players.mix;
  const total = TYPES.reduce((s, t) => s + (mix[t] || 0), 0);
  const skill = (sid) => find(d, 'skill', sid)?.name;
  const lines = [];
  if (d.pitch.oneLine) lines.push(d.pitch.oneLine);
  if (d.pitch.fantasy) lines.push(`Fantasy: ${one(d.pitch.fantasy, 500)}`);
  if (total) lines.push(`For: ${[...TYPES].sort((a, b) => mix[b] - mix[a]).filter((t) => mix[t]).map((t) => `${TYPE_NAME[t]} ${Math.round((mix[t] / total) * 100)}%`).join(', ')}${d.players.notFor ? `. Not for: ${one(d.players.notFor, 200)}` : ''}.`);
  if (d.pitch.constraints) lines.push(`Constraints: ${one(d.pitch.constraints, 400)}`);
  const core = d.loops.filter((l) => l.core);
  for (const l of core.length ? core : d.loops.slice(0, 1)) lines.push(`Core loop (${l.scale}): ${l.steps.join(' → ') || l.name}${l.skill ? `. Skill: ${skill(l.skill)}` : ''}.`);
  const mechs = d.mechanics.filter((m) => m.role === 'core' || m.role === 'supporting');
  if (mechs.length) lines.push(`Mechanics: ${mechs.map((m) => `${m.name}${m.verb ? ` (${one(m.verb, 100)})` : ''}`).join('; ')}.`);
  if (d.skills.length) lines.push(`Skills the game trains: ${d.skills.map((s) => s.name).join(', ')}.`);
  if (d.beats.length) lines.push(`Progression: ${d.beats.map((b) => b.name).join(' → ')}.`);
  lines.push('The full design (loops, skill matrix, mastery curve) is on Ballast\'s Design page.');
  return { name: d.name, brief: lines.join('\n') };
}

export const isBusy = (id) => busy.has(id);

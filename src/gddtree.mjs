// The GDD as a tree: sections (the roadmap breakdown's features) split into subsections, the parts
// the director judges one at a time (Survival → Dehydration, Hunger, Fear).
// - Breakdown: Claude reads the GDD and the code and splits a section into subsections, each with
//   what it is, what L0-L3 mean for it, and where it stands in the game now. Breaking down again
//   keeps the subsections it still recognises (their ids, levels and notes).
// - Notes: a note on a section or subsection becomes a GDD draft (gddedit.mjs): exact edits the
//   director accepts or revises. Accepting one refreshes that section's subsections from the new text.
// - Levels: a subsection's level is set when a pipeline goal covering it is hit (or by the director).
//   Goals, cycles and tickets can point at subsections (t.subId, beside t.featureId).
import { db, save, uid } from './store.mjs';
import { changed } from './bus.mjs';
import * as claude from './claude.mjs';
import * as orch from './orchestrator.mjs';
import * as pace from './pace.mjs';
import * as roadmap from './roadmap.mjs';
import * as gdd from './gddreview.mjs';
import * as gddedit from './gddedit.mjs';
import * as jungledocs from './jungledocs.mjs';
import { recordUsage } from './usage.mjs';

const LEVELS = ['L0 Greybox', 'L1 Functional', 'L2 Polished', 'L3 Ship'];
const must = (v, msg, status = 400) => { if (!v) throw Object.assign(new Error(msg), { status }); return v; };
const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n)}…` : s; };
const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
const busy = new Set();
const queue = [];
let running = 0;

function account() {
  return db.accounts.filter((a) => a.loggedIn && !(a.limitedUntil > Date.now()) && !a.authBroken && orch.utilization(a) * 100 < (db.settings.limitGuardPct || 95)).sort(pace.compareAccounts)[0] || null;
}
const sections = (game) => game?.roadmap?.features || [];

// Any node by id: a section, or a subsection with its section.
export function nodeOf(game, id) {
  for (const f of sections(game)) {
    if (f.id === id) return { section: f, sub: null };
    const s = (f.subs || []).find((x) => x.id === id);
    if (s) return { section: f, sub: s };
  }
  return null;
}
export const isNode = (game, id) => !!nodeOf(game, id);
export const nameOf = (game, id) => { const n = nodeOf(game, id); return !n ? id : n.sub ? `${n.section.name} › ${n.sub.name}` : n.section.name; };

// ---------------------------------------------------------------------------
// Links: how the parts connect (the web). Kept on game.roadmap.links as
// { id, from, to, kind, why, by: 'claude' | 'director' }.
// - feeds: from changes or drives to (Hunger feeds Health).
// - needs: from can't work without to (the right photograph needs the creature's reveal).
// - against: the two pull against each other, a trade-off the player feels (Torch against Dread).
export const LINK_KINDS = { feeds: 'feeds', needs: 'needs', against: 'pulls against' };
export const links = (game) => (game.roadmap ? (game.roadmap.links ||= []) : []);
const linkKey = (l) => `${l.from}|${l.to}|${l.kind}`;
function addLinks(game, list, by = 'claude') {
  const have = new Set(links(game).map(linkKey));
  for (const l of list) {
    if (!LINK_KINDS[l.kind] || l.from === l.to || !isNode(game, l.from) || !isNode(game, l.to) || have.has(linkKey(l))) continue;
    have.add(linkKey(l));
    links(game).push({ id: uid('ln'), from: l.from, to: l.to, kind: l.kind, why: clip(l.why, 240), by });
  }
}
// Everything a part connects to, both ways, in words.
export function neighbours(game, id) {
  const out = [];
  for (const l of links(game)) {
    if (l.from === id) out.push(`${LINK_KINDS[l.kind]} ${nameOf(game, l.to)}`);
    else if (l.to === id) out.push(`${l.kind === 'feeds' ? 'is fed by' : l.kind === 'needs' ? 'is needed by' : 'pulls against'} ${nameOf(game, l.from)}`);
  }
  return out;
}

// What the pipeline's planning and suggesting read about a node at a level.
export function describe(game, id, loq = null) {
  const n = nodeOf(game, id);
  if (!n) return '';
  const x = n.sub || n.section;
  const lv = loq == null ? '' : ` At ${LEVELS[loq]}: ${x.levels?.[loq]?.done || ''}`;
  const nb = neighbours(game, id);
  return `${n.sub ? `${n.section.name} › ${n.sub.name}` : n.section.name} (id ${x.id}): ${x.summary || ''}${lv}${nb.length ? ` Connected: it ${nb.join('; ')}.` : ''}`;
}

// Ids and names for prompts: every section, with its subsections and what each needs.
export function outline(game) {
  const needs = (id) => { const n = links(game).filter((l) => l.from === id && l.kind === 'needs').map((l) => nameOf(game, l.to)); return n.length ? `; needs ${n.join(', ')}` : ''; };
  const settled = (n) => (n.settled ? `; the director is happy with it for now, short of L${n.settled.aim}: don't polish it further unless they ask` : '');
  return sections(game).map((f) => `- ${f.id} ${f.name} (now L${roadmap.levelOf(game, f)}${needs(f.id)}${settled(f)})${(f.subs || []).map((s) => `\n  - ${s.id} ${s.name} (now ${s.base == null || s.base < 0 ? 'not started' : `L${s.base}`}${needs(s.id)}${settled(s)})`).join('')}`).join('\n');
}

// A pipeline goal covering these nodes stopped at a point the director is happy with for now: its level
// doesn't go up, but the parts are marked so nobody keeps polishing them. A later hit clears the mark.
export function markSettled(game, ids, loq, goalTitle) {
  for (const id of ids) {
    const n = nodeOf(game, id);
    if (n) (n.sub || n.section).settled = { aim: loq, at: Date.now(), goal: goalTitle };
  }
}

// A pipeline goal covering these nodes was hit at loq.
export function markHit(game, ids, loq) {
  for (const id of ids) {
    const n = nodeOf(game, id);
    if (n?.sub && (n.sub.base ?? -1) < loq) Object.assign(n.sub, { base: loq, estimated: false, hitAt: Date.now() });
    if (n) delete (n.sub || n.section).settled;
  }
}

// ---------------------------------------------------------------------------
// Breakdown

const SUBS_SCHEMA = {
  type: 'object', required: ['subs'],
  properties: {
    subs: {
      type: 'array', minItems: 1, maxItems: 10,
      items: {
        type: 'object', required: ['name', 'summary', 'levels', 'now'],
        properties: {
          keep: { type: 'string', description: 'The id of an existing subsection this one continues (same part, maybe renamed). Empty for a new one.' },
          name: { type: 'string', description: 'A few words, e.g. "Hunger" or "Dehydration".' },
          summary: { type: 'string', description: 'What this part is in the GDD, in two or three plain sentences.' },
          gdd: { type: 'string', description: 'Where the GDD covers it (headings or section numbers).' },
          levels: { type: 'array', minItems: 4, maxItems: 4, items: { type: 'string' }, description: 'What done means for this part at L0 Greybox, L1 Functional, L2 Polished and L3 Ship, each checkable by playing.' },
          now: { type: 'integer', minimum: -1, maximum: 3, description: 'The highest level the game already meets for this part, from the code (-1: not started).' },
          links: {
            type: 'array', maxItems: 8,
            description: 'How this part connects to other parts of the game: feeds (it changes or drives the other), needs (it cannot work without the other), against (the two pull against each other, a trade-off the player feels). Only connections the GDD or the code really has.',
            items: { type: 'object', required: ['to', 'kind', 'why'], properties: { to: { type: 'string', description: 'The id of the other part (from the list), or the name of a sibling part in this answer.' }, kind: { enum: ['feeds', 'needs', 'against'] }, why: { type: 'string', description: 'One short sentence: what passes between them, as the player feels it.' } } },
          },
        },
      },
    },
  },
};

export function breakDown(gameId, { sectionId = null } = {}) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  const list = sectionId ? [must(sections(game).find((f) => f.id === sectionId), 'Unknown section')] : sections(game);
  must(list.length, 'Break the GDD into sections first (the Sections view).');
  for (const f of list) {
    const key = `${game.id}:${f.id}`;
    if (busy.has(key) || queue.some((q) => q.key === key)) continue;
    f.subsStatus = { status: 'queued', at: Date.now() };
    queue.push({ key, gameId: game.id, sectionId: f.id });
  }
  save(); changed();
  pump();
  return publicTree(game);
}

function pump() {
  while (running < 2 && queue.length) {
    const job = queue.shift();
    const game = orch.getGame(job.gameId);
    const f = game && sections(game).find((x) => x.id === job.sectionId);
    if (!f) continue;
    running++;
    busy.add(job.key);
    f.subsStatus = { status: 'thinking', at: Date.now() };
    changed();
    runBreakdown(game, f)
      .then(() => { f.subsStatus = { status: 'done', at: Date.now() }; })
      .catch((err) => { f.subsStatus = { status: 'error', error: clip(err.message, 300), at: Date.now() }; })
      .finally(() => { running--; busy.delete(job.key); save(); changed(); pump(); });
  }
}

async function runBreakdown(game, f) {
  const acct = must(account(), 'No logged-in account has usage free right now.');
  const { files } = await gdd.pullLatest(game).catch(() => ({ files: [] }));
  const old = f.subs || [];
  const { result } = await claude.runQuick({
    account: acct,
    cwd: game.repoPath,
    args: ['--model', db.settings.gddModel || 'opus', '--tools', 'Read,Glob,Grep', '--permission-mode', 'dontAsk', '--allowedTools', 'Read', 'Glob', 'Grep', '--add-dir', gdd.gddDirOf(game), ...jungledocs.forRun(game).args, '--json-schema', JSON.stringify(SUBS_SCHEMA)],
    prompt: `${game.subdir ? `This game's own folder is ${game.subdir}/.\n\n` : ''}Split one section of the game design document (GDD) of "${game.name}" into its subsections: the separate parts a director would build, play and judge one at a time. For example a Survival section splits into Dehydration, Hunger and Fear; a level splits into its route, its encounters and its set pieces; an art look splits into palette, lighting, materials and characters. Two to eight parts, each one a thing a player meets, in the order the game needs them. Don't split finer than the director would judge.

The section: "${f.name}" (${f.area || 'gameplay'}). ${f.summary || ''}${f.gdd ? ` GDD: ${f.gdd}` : ''}
What the levels mean for the whole section: ${(f.levels || []).map((l, i) => `${LEVELS[i]}: ${l.done}`).join(' | ')}

The GDD: ${files.join(', ') || '(none found)'}. Read what it says about this section. Read the code to judge where each part stands now (the highest level the game already meets).

For each part, also say how it connects to the rest of the game (links): what it feeds, what it needs, what it pulls against, inside this section or across the game. The other parts of the game, with ids:
${outline(game)}
${old.length ? `\nSubsections it has now (keep one by putting its id in keep when the part is still there, even if renamed; drop parts the GDD no longer has):\n${old.map((s) => `- ${s.id} ${s.name}: ${clip(s.summary, 200)}`).join('\n')}\n` : ''}${jungledocs.forRun(game).text}`,
  });
  if (result) recordUsage({ account: acct, gameId: game.id, kind: 'gdd-tree', result });
  const out = must(result?.structured_output, clip(result?.result, 300) || 'No breakdown came back.');
  const subs = [];
  for (const x of out.subs || []) {
    const prev = x.keep && old.find((s) => s.id === x.keep);
    const now = Math.max(-1, Math.min(3, Number(x.now ?? -1)));
    const s = prev || { id: uid('sub'), notes: [], createdAt: Date.now() };
    Object.assign(s, {
      key: slug(x.name), name: clip(x.name, 80), summary: clip(x.summary, 800), gdd: clip(x.gdd, 200),
      levels: (x.levels || []).slice(0, 4).map((d) => ({ done: clip(d, 500) })),
    });
    // The director's hits stand; estimates follow the code.
    if (!prev || prev.estimated !== false) Object.assign(s, { base: now, estimated: true });
    subs.push(s);
  }
  must(subs.length, 'The breakdown came back empty.');
  // This section's parts get the links this breakdown found. The director's own links stay,
  // unless they touched a part that was dropped.
  const gone = new Set(old.filter((x) => !subs.includes(x)).map((x) => x.id));
  const mine = new Set([f.id, ...subs.map((x) => x.id), ...old.map((x) => x.id)]);
  game.roadmap.links = links(game).filter((l) => (l.by === 'director' ? !gone.has(l.from) && !gone.has(l.to) : !mine.has(l.from) && !gone.has(l.to)));
  const byName = new Map(subs.map((x) => [x.name.toLowerCase(), x.id]));
  const found = [];
  (out.subs || []).forEach((x, i) => { for (const l of x.links || []) found.push({ from: subs[i]?.id, to: byName.get(String(l.to || '').toLowerCase()) || l.to, kind: l.kind, why: l.why }); });
  // Tickets and goals that pointed at a dropped subsection fall back to the section.
  const dropped = old.filter((s) => !subs.includes(s)).map((s) => s.id);
  if (dropped.length) for (const t of db.tasks) if (t.gameId === game.id && dropped.includes(t.subId)) delete t.subId;
  f.subs = subs;
  f.subsAt = Date.now();
  addLinks(game, found.filter((l) => l.from));
}

// ---------------------------------------------------------------------------
// The whole map: one pass over every part, for connections across sections (and for games whose
// sections aren't split yet). Claude's earlier links are replaced; the director's stay.

const MAP_SCHEMA = {
  type: 'object', required: ['links'],
  properties: {
    links: {
      type: 'array', maxItems: 160,
      items: { type: 'object', required: ['from', 'to', 'kind', 'why'], properties: { from: { type: 'string' }, to: { type: 'string' }, kind: { enum: ['feeds', 'needs', 'against'] }, why: { type: 'string', description: 'One short sentence: what passes between them, as the player feels it.' } } },
    },
  },
};

export function mapLinks(gameId) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  must(sections(game).length, 'Break the GDD into sections first.');
  const key = `${game.id}:map`;
  if (busy.has(key)) return publicTree(game);
  busy.add(key);
  game.roadmap.linksStatus = { status: 'thinking', at: Date.now() };
  save(); changed();
  (async () => {
    const acct = must(account(), 'No logged-in account has usage free right now.');
    const { files } = await gdd.pullLatest(game).catch(() => ({ files: [] }));
    const { result } = await claude.runQuick({
      account: acct,
      cwd: game.repoPath,
      args: ['--model', db.settings.gddModel || 'opus', '--tools', 'Read,Glob,Grep', '--permission-mode', 'dontAsk', '--allowedTools', 'Read', 'Glob', 'Grep', '--add-dir', gdd.gddDirOf(game), ...jungledocs.forRun(game).args, '--json-schema', JSON.stringify(MAP_SCHEMA)],
      prompt: `${game.subdir ? `This game's own folder is ${game.subdir}/.\n\n` : ''}Map how the systems of "${game.name}" connect, the way a systems designer draws a game's web. Every link is one of:
- feeds: the first changes or drives the second (Hunger feeds Health; the torch feeds the creature's attention).
- needs: the first can't work without the second (photographing a diagnostic feature needs the creature's reveal).
- against: the two pull against each other, a trade-off the player feels (using the torch against staying hidden).
Only connections the GDD or the code really has, between the parts below (use their ids; prefer the narrowest part, a subsection over its section). Leave out the obvious "a subsection belongs to its section". Most important first.

The GDD: ${files.join(', ') || '(none found)'}. Read it, and the code where it helps.
The parts:
${outline(game)}${jungledocs.forRun(game).text}`,
    });
    if (result) recordUsage({ account: acct, gameId: game.id, kind: 'gdd-map', result });
    const out = must(result?.structured_output, clip(result?.result, 300) || 'No map came back.');
    game.roadmap.links = links(game).filter((l) => l.by === 'director');
    addLinks(game, out.links || []);
    game.roadmap.linksStatus = { status: 'done', at: Date.now(), count: links(game).length };
  })().catch((err) => { game.roadmap.linksStatus = { status: 'error', error: clip(err.message, 300), at: Date.now() }; }).finally(() => { busy.delete(key); save(); changed(); });
  return publicTree(game);
}

// The director adds or removes a link by hand.
export function editLink(gameId, body = {}) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  if (body.remove) game.roadmap.links = links(game).filter((l) => l.id !== body.remove);
  if (body.add) {
    const { from, to, kind } = body.add;
    must(isNode(game, from) && isNode(game, to) && from !== to, 'Pick two different parts.');
    must(LINK_KINDS[kind], 'Pick how they connect.');
    addLinks(game, [{ from, to, kind, why: String(body.add.why || '').trim() || 'Added by the director.' }], 'director');
  }
  save(); changed();
  return publicTree(game);
}

// ---------------------------------------------------------------------------
// Editing by hand, and notes that edit the GDD

export function update(gameId, body = {}) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  const f = must(sections(game).find((x) => x.id === body.sectionId), 'Unknown section');
  f.subs ||= [];
  if (body.add) {
    const name = must(String(body.add.name || '').trim(), 'Name the subsection.').slice(0, 80);
    f.subs.push({ id: uid('sub'), key: slug(name), name, summary: String(body.add.summary || '').trim().slice(0, 800), gdd: '', levels: [], base: -1, estimated: false, notes: [], createdAt: Date.now() });
  }
  const s = body.subId && must(f.subs.find((x) => x.id === body.subId), 'Unknown subsection');
  if (s && body.name) s.name = String(body.name).trim().slice(0, 80) || s.name;
  if (s && body.base != null) Object.assign(s, { base: Math.max(-1, Math.min(3, Number(body.base))), estimated: false });
  if (s && body.remove) {
    f.subs = f.subs.filter((x) => x !== s);
    for (const t of db.tasks) if (t.gameId === game.id && t.subId === s.id) delete t.subId;
    game.roadmap.links = links(game).filter((l) => l.from !== s.id && l.to !== s.id);
  }
  if (s && body.move) { const i = f.subs.indexOf(s); const j = i + (body.move < 0 ? -1 : 1); if (j >= 0 && j < f.subs.length) [f.subs[i], f.subs[j]] = [f.subs[j], f.subs[i]]; }
  save(); changed();
  return publicTree(game);
}

export function note(gameId, { id, text } = {}) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  const n = must(nodeOf(game, id), 'Unknown section');
  text = must(String(text || '').trim(), 'Write the note first.').slice(0, 6000);
  const where = n.sub ? `${n.section.name} › ${n.sub.name}` : n.section.name;
  const nb = neighbours(game, id);
  const d = gddedit.draft(game.id, {
    feedback: `${text}\n\n(This note is about "${where}"; the GDD covers it at ${(n.sub || n.section).gdd || 'a place to find'}. Keep the edits to this part of the design, plus anything elsewhere that would contradict it.${nb.length ? ` It is connected to other systems: it ${nb.join('; ')}. Check whether the change ripples into those, and edit them too where it does (say so in why).` : ''})`,
    from: where,
  });
  const x = n.sub || n.section;
  (x.notes ||= []).unshift({ id: uid('nt'), text, at: Date.now(), draftId: d.id });
  x.notes = x.notes.slice(0, 30);
  save(); changed();
  return { draftId: d.id };
}

// An accepted draft from a note: that section's subsections are re-read from the new GDD.
gddedit.acceptHooks.push((game, d) => {
  for (const f of sections(game)) {
    const hit = [f, ...(f.subs || [])].some((x) => (x.notes || []).some((nt) => nt.draftId === d.id));
    if (hit && f.subs?.length) breakDown(game.id, { sectionId: f.id });
  }
});

// ---------------------------------------------------------------------------

export function publicTree(game) {
  const tasks = db.tasks.filter((t) => t.gameId === game.id);
  const count = (pred) => { const ts = tasks.filter(pred); return { open: ts.filter((t) => t.status !== 'done').length, done: ts.filter((t) => t.status === 'done').length }; };
  return {
    links: links(game), linksStatus: game.roadmap?.linksStatus || null,
    sections: sections(game).map((f) => ({
      id: f.id, name: f.name, area: f.area, core: f.core, summary: f.summary, gdd: f.gdd, gate: f.gate, levels: f.levels, level: roadmap.levelOf(game, f),
      subsStatus: f.subsStatus || null, subsAt: f.subsAt || null, notes: f.notes || [], tickets: count((t) => t.featureId === f.id && !t.subId),
      subs: (f.subs || []).map((s) => ({ ...s, tickets: count((t) => t.subId === s.id) })),
    })),
  };
}

export function init() {
  for (const g of db.games) for (const f of sections(g)) if (['thinking', 'queued'].includes(f.subsStatus?.status)) f.subsStatus = { status: 'error', error: 'Ballast restarted while breaking it down. Try again.' };
  for (const g of db.games) if (g.roadmap?.linksStatus?.status === 'thinking') g.roadmap.linksStatus = { status: 'error', error: 'Ballast restarted while mapping. Try again.' };
}

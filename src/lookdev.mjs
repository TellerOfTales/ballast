// Look development: steering agents toward one specific look without the director touching Blender.
// - References with roles: each reference image says what it's for (palette, lighting, materials,
//   shape, framing, detail, the overall look, or what to avoid) and what to take from it.
// - The look bible: Claude studies the reference images and writes the look down as rules an agent
//   can follow and a critic can check: palette hexes, value structure, light rig, materials, pixel
//   and outline rules, camera, post-processing, dos and don'ts, measurable checks. Versioned; the
//   director accepts each version. Notes on the look become proposed edits to it, and a variant the
//   director picks becomes a rule straight away.
// - Every visual ticket carries the bible and the reference files, with an order to open them.
// - The look kit: one ticket builds the look in code (palette, shared materials, light rig, post),
//   a look-development scene with locked cameras and a palette chart, and a look-check script.
// - Art rounds (workbench.mjs) are judged by a critic before the director: Claude compares the
//   captures with the references and the bible, and a round that misses gets a fix round on its own
//   (up to two), so the director sees work that already passes the checklist.
import fs from 'node:fs';
import path from 'node:path';
import { db, save, uid, HOME, paths } from './store.mjs';
import { changed } from './bus.mjs';
import * as claude from './claude.mjs';
import * as orch from './orchestrator.mjs';
import * as pace from './pace.mjs';
import * as targets from './targets.mjs';
import * as jungledocs from './jungledocs.mjs';
import { recordUsage } from './usage.mjs';

export const ROLES = {
  look: 'The overall look', palette: 'Palette', lighting: 'Lighting', materials: 'Materials and texture',
  shape: 'Shape and silhouette', framing: 'Framing and camera', detail: 'Detail level', avoid: 'Avoid this', skip: 'Not used',
};
const must = (v, msg, status = 400) => { if (!v) throw Object.assign(new Error(msg), { status }); return v; };
const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n)}…` : s; };
const busy = new Set();
export const READABLE = /\.(png|jpe?g|gif|webp)$/i; // what Claude can look at with Read
export const MAX_CRITIC_ROUNDS = 2;

const state = (game) => {
  const l = (game.look ||= { refs: {}, versions: [], drafts: [], kit: { status: 'none' } });
  l.refs ||= {}; l.versions ||= []; l.drafts ||= []; l.kit ||= { status: 'none' };
  return l;
};
export const bibleOf = (game) => state(game).versions.at(-1)?.bible || null;
const dirOf = (game) => path.join(HOME, 'look', game.id);
function post(game, text) { orch.feedPost(game.id, { kind: 'system', from: 'Look', text }); }
function account() {
  return db.accounts.filter((a) => a.loggedIn && !(a.limitedUntil > Date.now()) && !a.authBroken && orch.utilization(a) * 100 < (db.settings.limitGuardPct || 95)).sort(pace.compareAccounts)[0] || null;
}

// The game's art references, with the role and the take the director gave each.
export function references(game) {
  const l = state(game);
  return db.targets.filter((t) => t.gameId === game.id && t.discipline === 'art').map((t) => ({ ...t, role: l.refs[t.id]?.role || 'look', take: l.refs[t.id]?.take || '' }));
}
export const usable = (game) => references(game).filter((r) => r.role !== 'skip');
export const refLine = (r, local = true) => `- ${r.title} [${ROLES[r.role]}]${r.take ? `: take ${r.take}` : ''}${local ? ` (file: ${targets.fileOf(r)})` : ` (in the ${targets.TARGETS_BRANCH} branch: ${targets.branchName(r)})`}${READABLE.test(r.file) ? '' : ' (not an image Claude can open)'}${targets.wordsOf(r)}`;

export function setRef(gameId, { targetId, role, take } = {}) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  must(db.targets.some((t) => t.id === targetId && t.gameId === game.id), 'Unknown reference');
  const r = (state(game).refs[targetId] ||= {});
  if (role !== undefined) r.role = ROLES[role] ? role : 'look';
  if (take !== undefined) r.take = String(take || '').trim().slice(0, 400);
  save(); changed();
  return publicLook(game);
}

// ---------------------------------------------------------------------------
// The bible

const BIBLE = {
  type: 'object', required: ['summary', 'palette', 'value', 'lighting', 'materials', 'shape', 'pixel', 'camera', 'post', 'dos', 'donts', 'refs', 'checks'],
  properties: {
    summary: { type: 'string', description: 'The look in two or three sentences a new artist could hold in their head.' },
    palette: { type: 'array', maxItems: 32, items: { type: 'object', required: ['hex', 'name', 'use'], properties: { hex: { type: 'string', description: '#rrggbb, sampled from the references.' }, name: { type: 'string' }, use: { type: 'string', description: 'Where it goes: shadows, skin, rim light, signage…' } } } },
    value: { type: 'string', description: 'Value structure: how dark the darks go (never pure black?), how much of a frame sits in shadow, where the brightest values are allowed, contrast.' },
    lighting: { type: 'string', description: 'The light rig: key/fill/rim, ratios, colour temperatures as hex, light shapes (pools, shafts), fog and falloff.' },
    materials: { type: 'string', description: 'Surfaces: roughness ranges, specular rules, texture density and noise, wear and grime.' },
    shape: { type: 'string', description: 'Shape language and silhouettes: proportions, chunkiness, how forms read at play distance.' },
    pixel: { type: 'string', description: 'Pixel-art and resolution rules where they apply: texel density, render resolution and upscale, dithering, outlines (width, colour), filtering. Say "none" if not a pixel look.' },
    camera: { type: 'string', description: 'Camera: FOV, height, framing habits, depth of field.' },
    post: { type: 'string', description: 'Post-processing: grading, bloom, grain, vignette, chromatic aberration, scanlines; with amounts.' },
    dos: { type: 'array', maxItems: 12, items: { type: 'string' } },
    donts: { type: 'array', maxItems: 12, items: { type: 'string' } },
    refs: { type: 'array', items: { type: 'object', required: ['title', 'take'], properties: { title: { type: 'string' }, take: { type: 'string', description: 'What this reference contributes, concretely.' } } } },
    checks: { type: 'array', maxItems: 10, description: 'Checks a critic or a script can run on a capture to say whether it is on the look, each with a target.', items: { type: 'object', required: ['name', 'target'], properties: { name: { type: 'string' }, target: { type: 'string', description: 'e.g. "at least 85% of pixels within a small distance of a palette colour", "darkest values never below #14101c".' } } } },
  },
};
const DRAFT_SCHEMA = { type: 'object', required: ['bible', 'changes'], properties: { bible: BIBLE, changes: { type: 'array', maxItems: 20, items: { type: 'string' }, description: 'What changed from the current version, one line each (all of it for a first version).' } } };

export function bibleText(b, { short = false } = {}) {
  if (!b) return '';
  const pal = b.palette.map((p) => `${p.hex} ${p.name} (${p.use})`).join('; ');
  const lines = [
    `Look: ${b.summary}`,
    `Palette: ${pal}`,
    `Values: ${b.value}`,
    `Lighting: ${b.lighting}`,
    `Materials: ${b.materials}`,
    `Shapes: ${b.shape}`,
    b.pixel && !/^none/i.test(b.pixel) ? `Pixels and outlines: ${b.pixel}` : '',
    `Camera: ${b.camera}`,
    `Post: ${b.post}`,
    `Do: ${b.dos.join('; ')}`,
    `Don't: ${b.donts.join('; ')}`,
    short ? '' : `Checks: ${b.checks.map((c) => `${c.name}: ${c.target}`).join('; ')}`,
  ].filter(Boolean);
  return lines.join('\n');
}

function writeFiles(game) {
  const b = bibleOf(game);
  if (!b) return;
  fs.mkdirSync(dirOf(game), { recursive: true });
  const v = state(game).versions.at(-1).v;
  const md = `# ${game.name}: look bible v${v}\n\n${b.summary}\n\n## Palette\n\n${b.palette.map((p) => `- \`${p.hex}\` ${p.name}: ${p.use}`).join('\n')}\n\n## Values\n\n${b.value}\n\n## Lighting\n\n${b.lighting}\n\n## Materials\n\n${b.materials}\n\n## Shapes\n\n${b.shape}\n\n## Pixels and outlines\n\n${b.pixel}\n\n## Camera\n\n${b.camera}\n\n## Post\n\n${b.post}\n\n## Do\n\n${b.dos.map((x) => `- ${x}`).join('\n')}\n\n## Don't\n\n${b.donts.map((x) => `- ${x}`).join('\n')}\n\n## Checks\n\n${b.checks.map((c) => `- ${c.name}: ${c.target}`).join('\n')}\n\n## What each reference is for\n\n${b.refs.map((r) => `- ${r.title}: ${r.take}`).join('\n')}\n`;
  fs.writeFileSync(path.join(dirOf(game), `bible-v${v}.md`), md);
  fs.writeFileSync(path.join(dirOf(game), 'bible.md'), md);
  return md;
}
export const bibleFile = (game) => path.join(dirOf(game), 'bible.md');

// Claude studies the references (and the current bible, and a note) and proposes a version.
export function draft(gameId, { note = '', kind = null, autoAccept = false, by = '' } = {}) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  const refs = usable(game);
  must(refs.some((r) => READABLE.test(r.file)), 'Add reference images first (Art tab, Quality targets): PNG, JPEG, WebP or GIF.');
  note = String(note || '').trim().slice(0, 4000);
  const cur = bibleOf(game);
  must(cur || !note || kind === 'extract', 'Extract the bible from the references first.');
  const d = { id: uid('lk'), kind: kind || (cur ? (note ? 'note' : 'extract') : 'extract'), note, status: 'thinking', autoAccept, by, createdAt: Date.now() };
  state(game).drafts.unshift(d);
  state(game).drafts = state(game).drafts.slice(0, 30);
  busy.add(d.id);
  save(); changed();
  (async () => {
    const acct = must(account(), 'No logged-in account has usage free right now.');
    const tdir = path.join(paths.targets, game.id);
    const { result } = await claude.runQuick({
      account: acct,
      cwd: game.repoPath || tdir,
      args: ['--model', db.settings.lookModel || 'opus', '--tools', 'Read,Glob,Grep', '--permission-mode', 'dontAsk', '--allowedTools', 'Read', 'Glob', 'Grep', '--add-dir', tdir, ...jungledocs.forRun(game).args, '--json-schema', JSON.stringify(DRAFT_SCHEMA)],
      prompt: `You are the art director's look-development lead on "${game.name}". ${cur && note ? 'Revise the look bible to answer the director\'s note.' : 'Write the look bible: the specific look the director wants, written as rules an artist (another AI model working in code or Blender, without your eyes) can follow and a critic can check.'}

Open every reference image below with Read and study it closely before writing anything. Each has a role: take only that from it (a palette reference gives colours, not subject matter; an "avoid" reference shows what the look is NOT). Sample real colours for the palette as #rrggbb. Be concrete and measurable: numbers, hex colours, ratios, pixel sizes, never "moody" or "high quality" on their own. Where references disagree, follow the roles and the director's takes, and say what you chose. Each reference may carry the director's intention for it and what they like about it: those are the point of the reference, so the bible must deliver them. Lessons learned in earlier rounds are hard-won: keep them as rules unless the director's note overturns one.

References:
${refs.map((r) => refLine(r)).join('\n')}
${(() => { const own = [...new Set(refs.map((r) => r.notes).filter(Boolean))]; return own.length ? `\nThe director's words on the references:\n${own.map((n) => `- ${clip(n, 600)}`).join('\n')}\n` : ''; })()}${game.brief ? `\nThe game's brief: ${clip(game.brief, 1500)}\n` : ''}${cur ? `\nThe current bible (v${state(game).versions.at(-1).v}); keep what the note doesn't touch:\n${JSON.stringify(cur)}\n` : ''}${note ? `\nThe director's note${kind === 'pick' ? ' (they picked a variant: write it in as a rule)' : ''}:\n${note}\n` : ''}${game.repoPath ? '\nThe game\'s code is here if it helps to see how things are rendered now (shaders, materials, post).' : ''}`,
    });
    if (result) recordUsage({ account: acct, gameId: game.id, kind: 'look-bible', result });
    const out = must(result?.structured_output, clip(result?.result, 300) || 'No bible came back.');
    Object.assign(d, { status: 'review', bible: out.bible, changes: (out.changes || []).map((c) => clip(c, 300)) });
    if (d.autoAccept) accept(game.id, d.id);
  })().catch((err) => { Object.assign(d, { status: 'error', error: clip(err.message, 300) }); }).finally(() => { busy.delete(d.id); save(); changed(); });
  return d;
}

export function updateDraft(gameId, draftId, { accept: yes = false, discard = false } = {}) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  const d = must(state(game).drafts.find((x) => x.id === draftId), 'Unknown draft');
  if (discard) { d.status = 'discarded'; save(); changed(); return publicLook(game); }
  if (yes) return accept(gameId, draftId);
  return publicLook(game);
}

function accept(gameId, draftId) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  const d = must(state(game).drafts.find((x) => x.id === draftId), 'Unknown draft');
  must(d.status === 'review' && d.bible, 'This draft is not ready.');
  const v = (state(game).versions.at(-1)?.v || 0) + 1;
  state(game).versions.push({ v, at: Date.now(), by: d.by || orch.directorName(), summary: d.changes?.slice(0, 3).join(' ') || d.bible.summary, bible: d.bible, draftId: d.id });
  state(game).versions = state(game).versions.slice(-30);
  Object.assign(d, { status: 'accepted', version: v });
  writeFiles(game);
  post(game, `Look bible v${v}${d.kind === 'pick' ? ' (your pick)' : ''}: ${clip(d.changes?.join(' ') || d.bible.summary, 400)} Every art, UI and VFX ticket now carries it.`);
  save(); changed();
  return publicLook(game);
}

// ---------------------------------------------------------------------------
// What agents get

export const isVisual = (t) => !!t && (t.discipline === 'art' || !!t.subjectId || /^\s*\[(art|ui|vfx|fx|lighting|look|anim)/i.test(t.title || ''));

// On claiming a visual ticket (and at the start of a turn holding one): the bible and the references.
export function claimNote(game, task, { local = true } = {}) {
  const b = bibleOf(game);
  if (!b || !isVisual(task)) return '';
  const refs = usable(game).filter((r) => READABLE.test(r.file));
  const kit = state(game).kit;
  return `\n\n[Look bible v${state(game).versions.at(-1).v}: the director's look. Follow it in everything you make for this ticket.${local ? ` The whole bible: ${bibleFile(game)}.` : ''}
${bibleText(b, { short: true })}
Before you start, open each reference image (${local ? 'Read the file' : 'reference_targets, or the ballast/targets branch'}) and note in one line what you take from each:
${refs.slice(0, 14).map((r) => refLine(r, local)).join('\n')}
${kit.status === 'ready' ? `Use the look kit: render in the look-development scene (${kit.open || 'see its report'}) with its palette, materials, light rig and post, never your own.${kit.check ? ` Run the look check on your captures (${kit.check}) and put its numbers in your report as LOOKCHECK: ….` : ''}` : 'Keep camera and lighting the same between captures so they compare.'}
Before you report, put your captures next to the references and list the three biggest differences left.]`;
}
// At the start of each turn while the agent holds a visual ticket: a short reminder (the whole bible
// came with the ticket when it was claimed).
export function agentNote(game, task, { local = true } = {}) {
  const b = game && task && isVisual(task) ? bibleOf(game) : null;
  if (!b) return '';
  return `[Look bible v${state(game).versions.at(-1).v} applies to #${task.num} (it came with the ticket${local ? `; the whole bible: ${bibleFile(game)}` : ''}). ${clip(b.summary, 400)} Palette: ${b.palette.map((p) => p.hex).join(' ')}. Compare your captures with the references before you report.]\n\n`;
}

// ---------------------------------------------------------------------------
// The look kit

export function requestKit(gameId) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  const b = must(bibleOf(game), 'Accept a look bible first: the kit is built from it.');
  const kit = state(game).kit;
  must(kit.status !== 'building', `The kit is being built (#${kit.taskNum}).`);
  const web = !!(game.build?.outputPath || '').match(/dist|build|out|public/i) || /vite|npm/.test(game.build?.command || '');
  const t = orch.addTask(game.id, {
    title: '[art] Look kit: the look in code, a look-development scene and a look check',
    detail: `Build the look kit for "${game.name}" from the look bible below, so every asset gets the director's look from shared code instead of each artist re-deriving it from pictures.

1. The look in code, one module everything uses: the palette as named constants (exact hexes below), shared materials or shaders (roughness and specular rules), the light rig (key, fill, rim, colour temperatures, fog), the render resolution and upscale, outlines and dithering, and post-processing. Move existing assets onto it where that's a small change; list the rest.
2. A look-development scene${web ? ', as a page in the build (lookdev.html)' : ''}: locked camera presets (close, mid, play distance, and the references' framings), the bible's light rig, a grey ball, a chrome ball, a palette chart, a turntable, and a way to load any asset or art subject into it${web ? ' (lookdev.html?subject=<name>)' : ''}. Every art round renders here, so rounds compare.
3. A look check: a script that takes a capture (and optionally a reference) and prints JSON with palette coverage (share of pixels near a palette colour), value spread (dark, mid and light shares, darkest and brightest), mean saturation, and outline darkness where outlines apply, each against the bible's checks. Plus a side-by-side tool: capture next to reference at the same size.

Capture the scene with the grey ball, chrome ball and palette chart and attach the captures. End your report with three lines:
KIT: <how to open the look-development scene>
LOOKCHECK: <the command that checks a capture>
SIDEBYSIDE: <the command that makes a side-by-side sheet>

The look bible (v${state(game).versions.at(-1).v}):
${bibleText(b)}

References (open each and check the scene against them):
${usable(game).filter((r) => READABLE.test(r.file)).map((r) => refLine(r, game.runner !== 'cloud')).join('\n')}`,
    createdBy: orch.directorName(),
  });
  Object.assign(t, { lookKit: true, priority: Math.max(t.priority ?? 1, 2) });
  Object.assign(kit, { status: 'building', taskId: t.id, taskNum: t.num, error: null });
  save(); changed();
  post(game, `The look kit is on the board as #${t.num}.`);
  return publicLook(game);
}

function settleKit(game) {
  const kit = game.look?.kit;
  if (kit?.status !== 'building') return false;
  const t = db.tasks.find((x) => x.id === kit.taskId);
  if (!t) { Object.assign(kit, { status: 'failed', error: 'Its ticket was deleted.' }); return true; }
  if (t.status !== 'done') return false;
  const line = (k) => String(t.summary || '').match(new RegExp(`^\\s*${k}:\\s*(.+)$`, 'im'))?.[1]?.trim() || null;
  Object.assign(kit, { status: 'ready', readyAt: Date.now(), open: line('KIT'), check: line('LOOKCHECK'), sbs: line('SIDEBYSIDE') });
  kit.page = (kit.open || '').match(/(?:^|\s|`)\/?((?:[\w.-]+\/)*[\w.-]+\.html?(?:\?[^\s`]*)?)/)?.[1] || null;
  post(game, `The look kit is ready${kit.open ? `: ${kit.open}` : ` (#${t.num})`}. Art rounds render in it from now on.`);
  return true;
}

// ---------------------------------------------------------------------------
// The critic: an art round's captures against the references and the bible

const CRITIC = {
  type: 'object', required: ['score', 'pass', 'checks', 'deltas', 'keep'],
  properties: {
    score: { type: 'integer', minimum: 0, maximum: 10, description: 'How close to the look in the references and the bible (10: indistinguishable in style).' },
    pass: { type: 'boolean', description: 'Good enough for the director to judge: on the look, with only taste calls left.' },
    checks: { type: 'array', items: { type: 'object', required: ['name', 'result', 'note'], properties: { name: { type: 'string' }, result: { enum: ['pass', 'fail', 'unclear'] }, note: { type: 'string' } } } },
    deltas: { type: 'array', maxItems: 8, items: { type: 'string' }, description: 'The biggest differences from the look, most important first, each concrete and fixable: what is wrong, what the reference does, the change to make (with hexes, numbers).' },
    keep: { type: 'array', maxItems: 5, items: { type: 'string' }, description: 'What already matches and must not change.' },
    refs: {
      type: 'array', maxItems: 14, description: 'One reading per reference you were given: how this round stands against that reference and the director\'s intention for it.',
      items: { type: 'object', required: ['title', 'matches', 'missing'], properties: {
        title: { type: 'string', description: 'The reference title exactly as listed.' },
        matches: { type: 'string', description: 'What this round already gets right against it.' },
        missing: { type: 'string', description: 'What is still missing against it, most important first. Empty if nothing.' },
        lessons: { type: 'array', maxItems: 2, items: { type: 'string' }, description: 'Only when this round taught something lasting about reaching this reference: a concrete rule a future artist must follow ("rust stays desaturated, #7a5a46, never orange"; "outlines 1 px at 320x180, not 2"). Leave empty when nothing new was learned. Never restate a lesson already listed.' },
      } },
    },
  },
};

export function capturesOf(task) {
  return db.artifacts.filter((a) => a.taskId === task.id && a.kind === 'image').slice(-12);
}
const artFile = (a) => path.join(paths.artifacts, a.gameId, a.id, a.entry);

export async function critique(game, subject, round, task) {
  const caps = capturesOf(task);
  must(caps.length, 'No captures to judge.');
  const acct = must(account(), 'No logged-in account has usage free right now.');
  const refs = usable(game).filter((r) => READABLE.test(r.file) && (!(subject.refs || []).length || subject.refs.includes(r.id) || ['look', 'palette', 'lighting', 'avoid'].includes(r.role)));
  const b = bibleOf(game);
  const { result } = await claude.runQuick({
    account: acct,
    cwd: path.join(paths.artifacts, game.id),
    args: ['--model', db.settings.lookModel || 'opus', '--tools', 'Read', '--permission-mode', 'dontAsk', '--allowedTools', 'Read', '--add-dir', path.join(paths.targets, game.id), '--add-dir', path.join(paths.artifacts, game.id), '--json-schema', JSON.stringify(CRITIC)],
    prompt: `You are a strict art director's eye. Judge whether these captures of "${subject.name}" (${subject.kind}, round ${round.n}) are on the look the references and the look bible define. Open every capture and every reference with Read and compare them side by side: palette, values, lighting, materials, shapes, pixel and outline treatment, camera, post. Judge the look, not whether the content is finished. Weigh each reference by the director's intention for it and what they like about it: that is what they want delivered, so say plainly where the round falls short of it. Check every lesson already learned: a round that breaks one fails it. Be concrete: name colours as hexes, sizes and ratios as numbers, and say what the reference does.

Captures (round ${round.n}):
${caps.map((a) => `- ${artFile(a)}`).join('\n')}

References:
${refs.map((r) => refLine(r)).join('\n')}
${b ? `\nThe look bible:\n${bibleText(b)}\n` : ''}${subject.brief ? `\nThe brief: ${clip(subject.brief, 1200)}\n` : ''}${task.summary ? `\nThe artist's report: ${clip(task.summary, 1500)}\n` : ''}`,
  });
  if (result) recordUsage({ account: acct, gameId: game.id, kind: 'look-critic', result });
  const out = must(result?.structured_output, clip(result?.result, 300) || 'No critique came back.');
  // Each reading and lesson goes back onto its target, so the next round starts from it.
  try { targets.learn(game.id, (out.refs || []).map((x) => ({ ...x, id: refs.find((r) => r.title === x.title)?.id })), { subject: subject.name, round: round.n, score: out.score }); } catch { /* a reading that names no target is just dropped */ }
  return out;
}

// Variants: "VARIANT A: cool purple shadows #3b3550" lines in the report, captures named -vA, -vB…
export function variantsOf(task) {
  const lines = [...String(task.summary || '').matchAll(/^\s*VARIANT\s+([A-D])\s*[:\-–]\s*(.+)$/gim)].map((m) => ({ key: m[1].toUpperCase(), text: clip(m[2], 300) }));
  const caps = capturesOf(task);
  return lines.map((v) => ({ ...v, images: caps.filter((a) => new RegExp(`[-_]v${v.key}(?![a-z])`, 'i').test(`${a.entry} ${a.title}`)).map((a) => a.id) }));
}

// The critic before the director: on (the default) or off.
export function settings(gameId, { critic } = {}) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  if (critic !== undefined) state(game).critic = !!critic;
  save(); changed();
  return publicLook(game);
}

export function publicLook(game) {
  const l = state(game);
  return {
    roles: ROLES,
    refs: references(game).map((r) => ({ id: r.id, title: r.title, file: r.file, kind: r.kind, gameId: r.gameId, role: r.role, take: r.take, readable: READABLE.test(r.file) })),
    versions: l.versions.slice().reverse().map((x) => ({ v: x.v, at: x.at, by: x.by, summary: x.summary })),
    bible: bibleOf(game), version: l.versions.at(-1)?.v || 0,
    drafts: l.drafts.filter((d) => d.status !== 'discarded').slice(0, 8).map((d) => ({ ...d, busy: busy.has(d.id) })),
    kit: l.kit, critic: l.critic !== false, maxCriticRounds: MAX_CRITIC_ROUNDS,
  };
}

export function init() {
  for (const g of db.games) {
    for (const d of g.look?.drafts || []) if (d.status === 'thinking') Object.assign(d, { status: 'error', error: 'Ballast restarted while writing it. Ask again.' });
    // The critic judges rounds finished from now on, not every old one.
    state(g).criticSince ??= Date.now();
    for (const s of g.subjects || []) for (const r of s.rounds || []) if (r.critique?.status === 'judging') r.critique = { status: 'error', error: 'Ballast restarted while judging it.', at: Date.now() };
  }
  setInterval(() => {
    let moved = false;
    for (const game of db.games) moved = settleKit(game) || moved;
    if (moved) { save(); changed(); }
  }, 30e3).unref();
}

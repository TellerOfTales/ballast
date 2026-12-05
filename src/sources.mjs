// Sources (advanced pipeline): files a person made for the game, for agents to use, build from or
// reference: textures, drawings, FBX and other models, sounds, music, images, scripts. Quality targets
// set a bar to meet; sources are the material itself. Each records who made it, and every ticket that
// uses one asks the agent to credit it in CREDITS.md, so the human hand in the game's art and audio is
// on record (work made with no human in the loop may not be protected by copyright).
// Cloud agents can't read this PC, so for cloud games the files go to a `ballast/sources` branch of
// the game's repo (never main), the same way quality targets do.
// Audio on every game, advanced or not: free sounds from the internet first (audioNote).
import fs from 'node:fs';
import path from 'node:path';
import { db, save, uid, paths, attachmentsDir } from './store.mjs';
import { changed } from './bus.mjs';
import * as git from './git.mjs';
import * as orch from './orchestrator.mjs';

db.sources ||= [];
export const SOURCES_BRANCH = 'ballast/sources';
const root = paths.sources;
const GITHUB_MAX = 95e6; // GitHub refuses files over 100 MB

const must = (v, msg, status = 400) => { if (!v) throw Object.assign(new Error(msg), { status }); return v; };
const inside = (p, dir) => { const r = path.relative(path.resolve(dir), path.resolve(p)); return !!r && !r.startsWith('..') && !path.isAbsolute(r); };
const words = (s) => String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
const one = (s) => String(s || '').replace(/\s*\n\s*/g, ' ').trim();

export const KINDS = {
  texture: 'Texture', drawing: 'Drawing or concept', model: '3D model', audio: 'Sound', music: 'Music',
  image: 'Image', video: 'Video', script: 'Script or text', other: 'Other file',
};
export const USES = {
  use: 'Use it as it is',
  build: 'Build from it',
  reference: 'Reference only',
};
const USE_TEXT = {
  use: "Put this file in the game as it is (convert the format only if the engine needs it). Don't redraw, regenerate or replace it.",
  build: 'Build from it: model, texture, animate or arrange from this file, keeping its design. The result must be recognisably this.',
  reference: "Reference only: take its qualities (shape, scale, palette, mood), but don't ship the file.",
};

export function kindOf(name) {
  const n = String(name || '').toLowerCase();
  if (/\.(fbx|obj|gltf|glb|blend|dae|3ds|stl|usd[az]?|bbmodel|vox)$/.test(n)) return 'model';
  if (/\.(mp3|ogg|wav|flac|aiff?|m4a)$/.test(n)) return /music|theme|song|track|loop|score|bgm/.test(n) ? 'music' : 'audio';
  if (/\.(mp4|webm|mov|mkv)$/.test(n)) return 'video';
  if (/\.(txt|md|fountain|pdf|docx?|rtf)$/.test(n)) return 'script';
  if (/\.(psd|kra|xcf|tga|exr|dds|tiff?)$/.test(n) || /(albedo|diffuse|basecolor|base_color|normal|rough|metal|_ao|height|tile)/.test(n)) return 'texture';
  if (/\.(png|jpe?g|webp|gif|bmp|svg)$/.test(n)) return /(sketch|drawing|concept|draw|lineart|turnaround)/.test(n) ? 'drawing' : 'image';
  return 'other';
}

export const fileOf = (s) => path.join(root, s.gameId, s.id, s.file);
export const branchName = (s) => `${s.id.slice(4)}-${s.file}`;
export const enabled = (game) => !!(game?.advanced?.on && game.advanced.sources !== false);

function clean(s, patch) {
  if (patch.title !== undefined) s.title = String(patch.title).trim().slice(0, 120) || s.title;
  if (patch.kind !== undefined && KINDS[patch.kind]) s.kind = patch.kind;
  if (patch.use !== undefined && USES[patch.use]) s.use = patch.use;
  for (const [k, n] of [['about', 4000], ['where', 400], ['scale', 200], ['madeBy', 120], ['tags', 300]]) if (patch[k] !== undefined) s[k] = String(patch[k] || '').trim().slice(0, n);
  if (patch.loop !== undefined) s.loop = !!patch.loop;
  if (patch.pairWith !== undefined) s.pairWith = patch.pairWith && db.sources.some((x) => x.id === patch.pairWith && x.gameId === s.gameId) ? patch.pairWith : null;
}

// The file was streamed to the game's attachments first (any size, with progress); it moves here.
export function add(gameId, body = {}) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  const from = must(body.upload?.path, 'Upload the file first.');
  must(inside(from, attachmentsDir(gameId)) && fs.existsSync(from), 'That upload is gone. Add the file again.');
  const file = path.basename(String(body.upload.name || from)).replace(/[^\w.\-]+/g, '_').slice(-80) || 'file';
  const s = {
    id: uid('src'), gameId, file, title: file.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' '),
    kind: kindOf(file), use: 'build', about: '', where: '', scale: '', loop: false, tags: '',
    madeBy: orch.directorName(), pairWith: null, size: fs.statSync(from).size, taskIds: [], createdAt: Date.now(),
  };
  if (s.kind === 'music') s.loop = true;
  if (['texture', 'audio', 'music'].includes(s.kind)) s.use = 'use';
  clean(s, body);
  fs.mkdirSync(path.dirname(fileOf(s)), { recursive: true });
  fs.renameSync(from, fileOf(s));
  db.sources.push(s);
  save(); changed();
  if (game.runner === 'cloud') scheduleShare(game);
  return s;
}

export function update(id, patch = {}) {
  const s = must(db.sources.find((x) => x.id === id), 'Unknown source');
  clean(s, patch);
  save(); changed();
  const game = orch.getGame(s.gameId);
  if (game?.runner === 'cloud') scheduleShare(game);
  return s;
}

export function remove(id) {
  const s = must(db.sources.find((x) => x.id === id), 'Unknown source');
  fs.rmSync(path.dirname(fileOf(s)), { recursive: true, force: true });
  db.sources = db.sources.filter((x) => x.id !== id);
  for (const x of db.sources) if (x.pairWith === id) x.pairWith = null;
  save(); changed();
  const game = orch.getGame(s.gameId);
  if (game?.runner === 'cloud') scheduleShare(game);
}

// Sources for a task: only ones whose words it shares (unlike targets, a whole department's files
// would be noise). Audio tickets lean to sounds and music, visual ones to the rest.
const AUDIO = new Set(['audio', 'music']);
export function forTask(task, game) {
  if (!enabled(game)) return [];
  const pool = db.sources.filter((s) => s.gameId === game.id);
  if (!pool.length) return [];
  const tw = new Set(words(`${task.title} ${task.detail || ''}`));
  const linked = pool.filter((s) => (s.taskIds || []).includes(task.id));
  const audioTask = task.discipline === 'audio' || /^\s*\[(audio|music|sfx|sound)/i.test(task.title || '');
  const scored = pool.map((s) => ({ s, score: [...words(s.title), ...words(s.where), ...words(s.tags)].filter((w) => tw.has(w)).length + (AUDIO.has(s.kind) === audioTask ? 0.5 : 0) }))
    .filter((x) => x.score >= 1).sort((a, b) => b.score - a.score).map((x) => x.s);
  return [...new Map([...linked, ...scored].map((s) => [s.id, s])).values()].slice(0, 8);
}

const mb = (n) => `${(n / 1e6).toFixed(n < 10e6 ? 1 : 0)} MB`;
export function describe(list, { local }) {
  return list.map((s) => {
    const pair = s.pairWith && db.sources.find((x) => x.id === s.pairWith);
    const where = local ? fileOf(s) : s.size > GITHUB_MAX ? '(too big for GitHub: ask the director to share it another way)' : branchName(s);
    return `- ${s.title} [${KINDS[s.kind]}, ${USES[s.use].toLowerCase()}, ${mb(s.size)}]: ${where}`
      + `\n    ${USE_TEXT[s.use]}`
      + (s.about ? `\n    About it: ${one(s.about)}` : '')
      + (s.where ? `\n    Where it goes: ${one(s.where)}` : '')
      + (s.scale ? `\n    Real-world scale: ${one(s.scale)}` : '')
      + (s.loop ? '\n    Must loop seamlessly.' : '')
      + (pair ? `\n    Goes with "${pair.title}" (${KINDS[pair.kind].toLowerCase()}): ${local ? fileOf(pair) : branchName(pair)}` : '')
      + (s.ai ? `\n    Made with an AI image model (${s.ai.model}), picked and directed by ${s.ai.directedBy}. Record it in CREDITS.md as AI-generated, directed by ${s.ai.directedBy}.` : `\n    Made by ${s.madeBy || 'the director'}: a person's work. Credit it in CREDITS.md (file, maker, how you used it).`);
  }).join('\n');
}

export function local(described) {
  return `SOURCE FILES from the director (made by people; open them before you start):
${described}
Say in board_done which source files you used and how.`;
}
export function cloud(described) {
  return `## Source files from the director
Files made by people, for this work. They're on the \`${SOURCES_BRANCH}\` branch (not main). Get them with:
\`git fetch origin ${SOURCES_BRANCH} && mkdir -p /tmp/ballast-sources && git archive FETCH_HEAD | tar -x -C /tmp/ballast-sources\`
Copy the ones you put in the game into the right folder of the repo on your branch.
${described}
Say in your report which source files you used and how.`;
}

// ---------------------------------------------------------------------------
// Audio on every game: free sounds first, the director's own audio before anything else, loops
// that don't click.

export const isAudio = (t) => !!t && (t.discipline === 'audio' || /^\s*\[(audio|music|sfx|sound)/i.test(t.title || ''));
export function audioNote(game, tasks) {
  const list = (Array.isArray(tasks) ? tasks : [tasks]).filter(isAudio);
  if (!list.length) return '';
  const own = enabled(game) ? db.sources.filter((s) => s.gameId === game.id && AUDIO.has(s.kind)) : [];
  return `\n\n[Audio, how this studio sources it:
1. ${own.length ? `The director's own audio comes first (${own.length} file${own.length > 1 ? 's' : ''} in Sources: ${own.slice(0, 6).map((s) => `"${s.title}"${s.where ? ` for ${one(s.where)}` : ''}`).join(', ')}). Use one wherever it fits.` : 'Use any audio the director gave you first.'}
2. Otherwise find free sounds on the internet before making your own: CC0 first (freesound.org filtered to CC0, Kenney.nl, OpenGameArt.org, Sonniss GDC bundles, Pixabay sounds), then CC-BY. Never NC, ND or unclear licences. Record every file in CREDITS.md: name, author, URL, licence.
3. Only synthesise or generate a sound when nothing free fits, and say so in your report.
4. Music, ambience and any looping sound must loop seamlessly: cut on zero crossings at a bar line, crossfade the tail into the head, or split into intro + loop; play the seam several times before you hand it in, and give the loop points in your report (LOOP: start-end).]`;
}

// ---------------------------------------------------------------------------
// 3D tools on advanced games: which modelling tools agents may use, and how to drive them without a
// screen (cloud sessions have none).

export const DEFAULT_TOOLS = 'Blender, Blockbench';
const TOOL_HOWTO = [
  [/blender/i, 'Blender: run it headless with a Python script (`blender -b -P script.py`, or `blender -b file.blend -P script.py`) to model, import FBX/OBJ/glTF, render captures and scale sheets, and export. If `blender` is not installed in this session, install it (Linux: `apt-get install -y blender`, or the official build from blender.org) and say so in your report, so the director can add it to the environment\'s setup.'],
  [/blockbench/i, 'Blockbench: its models (.bbmodel) are plain JSON (elements of cubes with from/to, rotation and per-face UVs, plus textures), so write or edit them directly; export to glTF or OBJ for the game with Blender or a small script.'],
];
export function toolsNote(game, tasks) {
  if (!game?.advanced?.on) return '';
  const visual = (Array.isArray(tasks) ? tasks : [tasks]).some((t) => t && (t.discipline === 'art' || /^\s*\[(art|model|3d|anim|vfx)/i.test(t.title || '')));
  if (!visual) return '';
  const tools = String(game.advanced.tools ?? DEFAULT_TOOLS).trim();
  if (!tools) return '';
  const how = TOOL_HOWTO.filter(([re]) => re.test(tools)).map(([, t]) => `- ${t}`);
  return `\n\n[3D tools the director wants used on this game: ${tools}. Use them for models, scale sheets and renders instead of hand-writing geometry in game code where they fit.${how.length ? `\n${how.join('\n')}` : ''}]`;
}

// ---------------------------------------------------------------------------
// A ticket per source: bring it into the game the way its kind and use call for.

export function makeTicket(gameId, id, { note = '', scaleWith = null } = {}) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  const s = must(db.sources.find((x) => x.id === id && x.gameId === gameId), 'Unknown source');
  const pair = db.sources.find((x) => x.id === (scaleWith || s.pairWith) && x.gameId === gameId) || null;
  const where = s.where ? ` for ${one(s.where)}` : '';
  const tag = AUDIO.has(s.kind) ? 'audio' : s.kind === 'script' ? 'gameplay' : 'art';
  const verb = s.use === 'reference' ? 'Use' : s.use === 'use' ? 'Put' : 'Build';
  const title = `[${tag}] ${verb === 'Put' ? `Put "${s.title}" into the game${where}` : verb === 'Build' ? `Build${where || ' it'} from "${s.title}"` : `Use "${s.title}" as the reference${where}`}`;
  const steps = [];
  if (s.kind === 'music' || (s.kind === 'audio' && s.loop)) steps.push('Make it loop seamlessly: find loop points on zero crossings at a bar line (or crossfade the tail into the head, or split it into intro + loop), and play the seam at least five times in the game before you hand it in. Give the loop points in your report as LOOP: start-end.');
  if (s.kind === 'music') steps.push(`Wire it to ${s.where ? one(s.where) : 'the moment it is for'}: start, stop and transitions (fade in and out, no hard cuts) where the game needs them.`);
  if (s.kind === 'texture') steps.push('Import it with the right colour space (sRGB for colour, linear for normal, roughness and other data maps), tiling, filtering and texel density. Keep its look: no re-painting.');
  if (s.kind === 'model' && /\.bbmodel$/i.test(s.file)) steps.push('It is a Blockbench model (.bbmodel, plain JSON): export it to glTF or OBJ for the game (Blender or a small script), keeping its UVs and textures.');
  if (s.kind === 'model') steps.push('Import the model at true scale (check units: a 1.8 m person stands 1.8 m tall), with its materials and textures. Fix only what the engine needs (axes, scale, pivots, collision), and keep its shape.');
  if (s.kind === 'drawing' && s.use === 'build') steps.push('Model it from the drawing, front and side matching the drawing\'s proportions.');
  if (['model', 'drawing'].includes(s.kind) || pair) steps.push(`Make a scale sheet: render ${s.kind === 'model' ? 'the model' : 'what you built'} in Blender run headless (\`blender -b -P script.py\`; install it if it's missing) or in the engine, with an orthographic camera, front and side, next to ${pair ? `"${pair.title}" (${pair.file})` : 'the drawing it comes from (or a 1.8 m human silhouette when there is none)'} at the same scale, with a 1 m grid behind. Capture it as an image and attach it.`);
  if (s.kind === 'script') steps.push('Read the whole text and build it as written: dialogue, beats and stage directions. Where the game can\'t do something it asks for, build the nearest thing and say what you changed.');
  steps.push(s.ai ? `Record it in CREDITS.md: the file, that an AI image model (${s.ai.model}) made it, picked and directed by ${s.ai.directedBy}, and how it is used in the game.` : 'Credit it in CREDITS.md: the file, who made it, and how it is used in the game.');
  steps.push(tag === 'audio' ? 'Publish the clip as it plays in the game (a short recording) so the director can hear it.' : 'Capture it in the game (screenshots, and a short clip if it moves) so the director can see it.');
  const detail = `${USE_TEXT[s.use]}

Source file: "${s.title}" (${KINDS[s.kind].toLowerCase()}, made by ${s.madeBy || 'the director'})${game.runner === 'cloud' ? ` on the ${SOURCES_BRANCH} branch as ${branchName(s)}` : `: ${fileOf(s)}`}
${s.about ? `About it: ${s.about}\n` : ''}${s.where ? `Where it goes: ${s.where}\n` : ''}${s.scale ? `Real-world scale: ${s.scale}\n` : ''}${pair ? `Goes with: "${pair.title}" (${KINDS[pair.kind].toLowerCase()})${game.runner === 'cloud' ? `, ${branchName(pair)}` : `: ${fileOf(pair)}`}\n` : ''}${note ? `\nThe director: ${note}\n` : ''}
${steps.map((x, i) => `${i + 1}. ${x}`).join('\n')}`;
  const t = orch.addTask(gameId, { title, detail, createdBy: orch.directorName() });
  s.taskIds = [...(s.taskIds || []), t.id].slice(-10);
  save(); changed();
  orch.feedPost(gameId, { kind: 'system', text: `Source "${s.title}" is on the board as #${t.num}.` });
  return t;
}

// ---------------------------------------------------------------------------
// Cloud sharing, like quality targets: one commit with the files and an index, on its own branch.

const shareTimers = new Map();
function scheduleShare(game) {
  clearTimeout(shareTimers.get(game.id));
  shareTimers.set(game.id, setTimeout(() => share(game.id).catch(() => {}), 4000));
}

export async function share(gameId) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  if (game.runner !== 'cloud' || !game.repoPath || !fs.existsSync(path.join(game.repoPath, '.git'))) return null;
  const list = db.sources.filter((s) => s.gameId === gameId && fs.existsSync(fileOf(s)));
  const fits = list.filter((s) => s.size <= GITHUB_MAX);
  const index = `# Source files for ${game.name}\n\nFiles made by people for this game. Each says how to use it. Credit every one you use in CREDITS.md.\n\n${list.map((s) => `- \`${s.size > GITHUB_MAX ? '(not here: over 100 MB)' : branchName(s)}\`: ${s.title} (${KINDS[s.kind]}, ${USES[s.use].toLowerCase()}, made by ${s.madeBy || 'the director'})${s.about ? `\n  ${one(s.about)}` : ''}${s.where ? `\n  Where: ${one(s.where)}` : ''}${s.scale ? `\n  Scale: ${one(s.scale)}` : ''}${s.loop ? '\n  Must loop seamlessly.' : ''}`).join('\n')}\n`;
  const indexFile = path.join(root, gameId, 'README.md');
  fs.mkdirSync(path.dirname(indexFile), { recursive: true });
  fs.writeFileSync(indexFile, index);
  try {
    await git.publishFlatBranch(game.repoPath, SOURCES_BRANCH, [{ name: 'README.md', path: indexFile }, ...fits.map((s) => ({ name: branchName(s), path: fileOf(s) }))], `Ballast source files (${fits.length})`);
    game.sourcesShared = { at: Date.now(), count: fits.length, skipped: list.length - fits.length, error: null };
    orch.feedPost(gameId, { kind: 'system', text: `Shared ${fits.length} source file(s) with the cloud agents on branch ${SOURCES_BRANCH}.${list.length > fits.length ? ` ${list.length - fits.length} over 100 MB stayed on this PC.` : ''}` });
  } catch (err) {
    game.sourcesShared = { at: Date.now(), count: fits.length, error: err.message.slice(0, 300) };
    orch.feedPost(gameId, { kind: 'error', text: `Couldn't share source files with the cloud agents (${SOURCES_BRANCH}): ${err.message.slice(0, 200)}` });
  }
  save(); changed();
  return game.sourcesShared;
}

// Image studio (advanced pipeline): concept art, references, textures and sprites made with an image
// model, in a tight loop: generate a few, pick one to iterate on with a note, repeat, then keep the one
// you want, as a quality target (a reference for agents) or a source file (a sprite or texture that goes
// into the game as it is). Nothing else is kept: a board holds its last few rounds as scratch, and
// closing it deletes them.
// Three ways to make images:
//   codex  - OpenAI's Codex CLI signed in with a ChatGPT account. Its $imagegen tool (gpt-image-2)
//            draws on the plan's Codex limits. Ballast runs `codex exec` and collects the files.
//   openai - the OpenAI Images API with an API key (billed per image).
//   comfy  - a ComfyUI server (Stable Diffusion and friends) with a workflow exported in API format,
//            with {{prompt}}, {{negative}}, {{seed}}, {{width}}, {{height}} and optionally {{image}}.
// Kept images record that an AI model made them and who directed it: work made with no human in the
// loop may not be protected by copyright, so the record says where the human hand was.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { db, save, uid, HOME, paths, attachmentsDir } from './store.mjs';
import { changed } from './bus.mjs';
import * as orch from './orchestrator.mjs';
import * as targets from './targets.mjs';
import * as sources from './sources.mjs';
import * as lookdev from './lookdev.mjs';

export const ROOT = paths.concepts;
const WORKFLOW = path.join(HOME, 'imagegen', 'comfy-workflow.json');
export const PROVIDERS = { codex: 'ChatGPT account (Codex)', openai: 'OpenAI API key', comfy: 'ComfyUI (Stable Diffusion)' };
export const KINDS = {
  concept: 'Concept art', reference: 'Reference', texture: 'Texture (tileable)', sprite: 'Sprite (transparent background)',
};
const KEEP_ROUNDS = 4; // scratch rounds kept per board; older unpicked images are deleted
const must = (v, msg, status = 400) => { if (!v) throw Object.assign(new Error(msg), { status }); return v; };
const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n)}…` : s; };
const busy = new Set();

export const settings = () => ({ provider: 'codex', openaiModel: 'gpt-image-2', openaiBase: 'https://api.openai.com/v1', comfyUrl: 'http://127.0.0.1:8188', codexPath: '', quality: 'medium', ...(db.settings.imagegen || {}) });
export const enabled = (game) => !!(game?.advanced?.on && game.advanced.concepts !== false);
const boards = (game) => (game.concepts ||= []);
const dirOf = (game, b, r) => path.join(ROOT, game.id, b.id, r ? `r${r.n}` : '');
export const fileOf = (game, b, r, img) => path.join(dirOf(game, b, r), img.file);

// ---------------------------------------------------------------------------
// Settings (studio-wide). The API key lives in secrets and never goes to the page.

export function status() {
  const s = settings();
  let codex = null;
  try { codex = codexBin(); } catch { /* not installed */ }
  return {
    ...s, providers: PROVIDERS, kinds: KINDS,
    hasKey: !!db.secrets.openaiKey,
    codex: codex ? { found: true, signedIn: fs.existsSync(path.join(os.homedir(), '.codex', 'auth.json')) } : { found: false },
    workflow: fs.existsSync(WORKFLOW) ? { placeholders: ['prompt', 'negative', 'seed', 'width', 'height', 'image'].filter((k) => fs.readFileSync(WORKFLOW, 'utf8').includes(`{{${k}}}`)) } : null,
  };
}

export function configure(body = {}) {
  const s = { ...settings() };
  if (body.provider !== undefined && PROVIDERS[body.provider]) s.provider = body.provider;
  for (const k of ['openaiModel', 'openaiBase', 'comfyUrl', 'codexPath']) if (body[k] !== undefined) s[k] = String(body[k] || '').trim();
  if (body.quality !== undefined && ['low', 'medium', 'high', 'auto'].includes(body.quality)) s.quality = body.quality;
  db.settings.imagegen = s;
  if (body.openaiKey !== undefined) {
    const k = String(body.openaiKey || '').trim();
    if (k) db.secrets.openaiKey = k; else if (body.clearKey) delete db.secrets.openaiKey;
  }
  if (body.workflow !== undefined) {
    const text = String(body.workflow || '').trim();
    if (!text) fs.rmSync(WORKFLOW, { force: true });
    else {
      let parsed;
      try { parsed = JSON.parse(text); } catch { must(false, 'That workflow is not valid JSON. In ComfyUI use Workflow → Export (API).'); }
      must(parsed && typeof parsed === 'object' && Object.values(parsed).some((n) => n?.class_type), 'That is not an API-format workflow (nodes with class_type). In ComfyUI use Workflow → Export (API).');
      must(text.includes('{{prompt}}'), 'Put {{prompt}} where the positive prompt text goes (and optionally {{negative}}, {{seed}}, {{width}}, {{height}}, {{image}}).');
      fs.mkdirSync(path.dirname(WORKFLOW), { recursive: true });
      fs.writeFileSync(WORKFLOW, text);
    }
  }
  save(); changed();
  return status();
}

// ---------------------------------------------------------------------------
// Boards

function clean(b, p) {
  if (p.title !== undefined) b.title = String(p.title || '').trim().slice(0, 120) || b.title;
  if (p.kind !== undefined && KINDS[p.kind]) b.kind = p.kind;
  if (p.brief !== undefined) b.brief = String(p.brief || '').trim().slice(0, 4000);
  if (p.useLook !== undefined) b.useLook = !!p.useLook;
  if (p.n !== undefined) b.n = Math.min(4, Math.max(1, Number(p.n) || 3));
  if (p.size !== undefined) b.size = /^\d{2,4}x\d{2,4}$/.test(String(p.size)) ? String(p.size) : 'auto';
  if (p.provider !== undefined) b.provider = PROVIDERS[p.provider] ? p.provider : null;
}

export function create(gameId, body = {}) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  must(String(body.brief || '').trim(), 'Say what you want to see.');
  const b = { id: uid('cb'), title: '', kind: 'concept', brief: '', useLook: true, n: 3, size: 'auto', provider: null, rounds: [], kept: [], createdAt: Date.now() };
  clean(b, body);
  if (!b.title) b.title = clip(b.brief, 50);
  boards(game).unshift(b);
  save(); changed();
  if (body.go !== false) round(gameId, b.id, {});
  return b;
}

export function update(gameId, boardId, patch = {}) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  const b = must(boards(game).find((x) => x.id === boardId), 'Unknown board');
  clean(b, patch);
  save(); changed();
  return b;
}

// Done with a board: its scratch images go; what was kept lives on as targets and sources.
export function close(gameId, boardId) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  const b = must(boards(game).find((x) => x.id === boardId), 'Unknown board');
  must(!busy.has(b.id), 'Wait for this round to finish.');
  fs.rmSync(dirOf(game, b), { recursive: true, force: true });
  game.concepts = boards(game).filter((x) => x.id !== boardId);
  save(); changed();
}

// The prompt for a round: the brief, shaped by the kind, the look, and the note on the image picked.
export function promptFor(game, b, { note = '', from = null } = {}) {
  const bible = b.useLook ? lookdev.bibleOf(game) : null;
  const shape = {
    concept: `Concept art for the video game "${game.name}"`,
    reference: `A reference image for the art team of the video game "${game.name}"`,
    texture: 'A seamless, tileable texture: the left and right edges and the top and bottom edges wrap with no visible seam. Seen straight on, lit flat and evenly, no perspective, no cast shadows, no objects cut off at the edges',
    sprite: `A single game sprite for "${game.name}", alone on a transparent background, centred, the whole subject in frame, clean readable edges and silhouette at small sizes, no ground shadow, no text`,
  }[b.kind];
  return [
    `${shape}: ${b.brief}`,
    bible ? `Art direction: ${clip(bible.summary, 500)} Palette: ${bible.palette.slice(0, 12).map((p) => `${p.hex} (${p.name})`).join(', ')}. ${clip(bible.donts?.length ? `Avoid: ${bible.donts.slice(0, 5).join('; ')}.` : '', 400)}` : '',
    from ? 'Start from the attached image: keep everything about it that the notes below do not change.' : '',
    note ? `Changes: ${note}` : '',
  ].filter(Boolean).join('\n\n');
}

// One round: n images from the brief, or variations of a picked image with a note.
export function round(gameId, boardId, { note = '', from = null } = {}) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  const b = must(boards(game).find((x) => x.id === boardId), 'Unknown board');
  must(!busy.has(b.id), 'A round is already being made.');
  const provider = b.provider || settings().provider;
  const src = from ? must(b.rounds.flatMap((r) => r.images.map((img) => ({ r, img }))).find((x) => x.img.id === from), 'That image is gone.') : null;
  const r = { n: (b.rounds.at(-1)?.n || 0) + 1, note: String(note || '').trim().slice(0, 2000), from, provider, status: 'making', images: [], at: Date.now() };
  r.prompt = promptFor(game, b, { note: r.note, from: src });
  b.rounds.push(r);
  busy.add(b.id);
  save(); changed();
  const dir = dirOf(game, b, r);
  fs.mkdirSync(dir, { recursive: true });
  const fromFile = src ? fileOf(game, b, src.r, src.img) : null;
  const run = { codex: viaCodex, openai: viaOpenAI, comfy: viaComfy }[provider];
  (async () => {
    const files = await run({ prompt: r.prompt, n: b.n, size: b.size, sprite: b.kind === 'sprite', from: fromFile, dir });
    must(files.length, 'No images came back.');
    r.images = files.map((f) => ({ id: uid('im'), file: path.basename(f) }));
    r.status = 'done';
    r.model = provider === 'openai' ? settings().openaiModel : provider === 'codex' ? 'gpt-image-2' : 'ComfyUI workflow';
    prune(game, b);
  })().catch((err) => { Object.assign(r, { status: 'error', error: clip(err.message, 400) }); })
    .finally(() => { busy.delete(b.id); save(); changed(); });
  return r;
}

// Scratch stays small: images from the last few rounds, plus any image a later round started from.
function prune(game, b) {
  const recent = new Set(b.rounds.slice(-KEEP_ROUNDS).map((r) => r.n));
  const needed = new Set(b.rounds.map((r) => r.from).filter(Boolean));
  for (const r of b.rounds) {
    if (recent.has(r.n)) continue;
    const keep = r.images.filter((img) => needed.has(img.id));
    for (const img of r.images) if (!needed.has(img.id)) fs.rmSync(fileOf(game, b, r, img), { force: true });
    r.images = keep;
    r.pruned = true;
  }
}

// Keeping an image: a quality target (a reference agents match) or a source file (goes into the game).
export async function keep(gameId, boardId, imageId, body = {}) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  const b = must(boards(game).find((x) => x.id === boardId), 'Unknown board');
  const hit = must(b.rounds.flatMap((r) => r.images.map((img) => ({ r, img }))).find((x) => x.img.id === imageId), 'That image is gone.');
  const file = fileOf(game, b, hit.r, hit.img);
  must(fs.existsSync(file), 'That image is gone.');
  const director = orch.directorName();
  const ai = { model: hit.r.model || hit.r.provider, provider: hit.r.provider, prompt: clip(hit.r.prompt, 1500), directedBy: director, board: b.title, round: hit.r.n, at: Date.now() };
  const title = String(body.title || b.title).trim().slice(0, 120);
  const name = `${title.replace(/[^\w-]+/g, '_').slice(0, 50) || 'image'}${path.extname(file) || '.png'}`;
  let made;
  if ((body.as || 'target') === 'target') {
    made = targets.add(gameId, { discipline: body.discipline || 'art', title, intent: body.intent ?? b.brief, likes: body.likes || '', notes: body.notes || '', tags: body.tags || '', name, data: fs.readFileSync(file).toString('base64') });
    made.ai = ai;
    b.kept.push({ imageId, as: 'target', id: made.id, at: Date.now() });
  } else {
    const dir = attachmentsDir(gameId);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `${Date.now().toString(36)}-${name}`);
    fs.copyFileSync(file, tmp);
    made = sources.add(gameId, {
      upload: { path: tmp, name }, title, kind: b.kind === 'texture' ? 'texture' : 'image', use: body.use || 'use',
      about: body.about ?? b.brief, where: body.where || '', scale: body.scale || '', tags: body.tags || '',
      madeBy: `${ai.model} image, directed by ${director}`,
    });
    made.ai = ai;
    b.kept.push({ imageId, as: 'source', id: made.id, at: Date.now() });
  }
  hit.img.kept = true;
  save(); changed();
  orch.feedPost(gameId, { kind: 'system', from: 'Image studio', text: `Kept "${title}" from ${b.title} as a ${body.as === 'source' ? 'source file' : 'quality target'}.` });
  return made;
}

// ---------------------------------------------------------------------------
// Codex CLI, signed in with ChatGPT.

function codexBin() {
  const set = settings().codexPath;
  if (set) { must(fs.existsSync(set), `Codex isn't at ${set}.`); return set; }
  const found = process.platform === 'win32'
    ? execFileSync('where.exe', ['codex'], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/).find((l) => /\.exe$/i.test(l.trim()))
    : execFileSync('which', ['codex'], { encoding: 'utf8' }).split('\n')[0];
  return must(found?.trim(), 'Codex CLI is not installed. Install it from OpenAI and sign in with your ChatGPT account.');
}
const IMG = /\.(png|jpe?g|webp|gif)$/i;
function newImages(dir, since, depth = 0, out = []) {
  if (depth > 5 || out.length > 40) return out;
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!/^(node_modules|\.git|sessions|sqlite|vendor_imports|packages|plugins)$/.test(e.name)) newImages(p, since, depth + 1, out); }
    else if (IMG.test(e.name)) { try { if (fs.statSync(p).mtimeMs >= since) out.push(p); } catch { /* gone */ } }
  }
  return out;
}

async function viaCodex({ prompt, n, from, dir }) {
  const bin = codexBin();
  const start = Date.now() - 2000;
  const names = Array.from({ length: n }, (_, i) => `image-${i + 1}.png`);
  const ask = `$imagegen Generate ${n} separate image${n > 1 ? 's' : ''} for this brief${n > 1 ? ', each a different take on it' : ''}${from ? ', starting from the attached image' : ''}. Save ${n > 1 ? 'them' : 'it'} in the current directory as ${names.join(', ')}. Do nothing else: no code, no other files.\n\nBrief:\n${prompt}`;
  const args = ['exec', '--skip-git-repo-check', '--ephemeral', '--sandbox', 'workspace-write', '-C', dir, ...(from ? ['-i', from] : []), ask];
  // Its ChatGPT sign-in, not an API key, so it draws on the plan.
  const env = { ...process.env };
  delete env.OPENAI_API_KEY;
  delete env.CODEX_API_KEY;
  const script = /\.(m?js)$/i.test(bin);
  await new Promise((resolve, reject) => {
    const child = spawn(script ? process.execPath : bin, script ? [bin, ...args] : args, { cwd: dir, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let tail = '';
    const keepTail = (d) => { tail = (tail + d).slice(-2000); };
    child.stdout.on('data', keepTail);
    child.stderr.on('data', keepTail);
    const timer = setTimeout(() => { child.kill(); reject(new Error('Codex took over 10 minutes.')); }, 10 * 60e3);
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`Codex stopped (exit ${code}): ${clip(tail.replace(/\x1b\[[0-9;]*m/g, ''), 300)}`));
    });
  });
  // Where Codex saves isn't documented: take what it wrote here, else new images under ~/.codex.
  let files = newImages(dir, start);
  if (!files.length) {
    files = newImages(path.join(os.homedir(), '.codex'), start).slice(0, n).map((f, i) => {
      const to = path.join(dir, `image-${i + 1}${path.extname(f)}`);
      fs.copyFileSync(f, to);
      return to;
    });
  }
  return files.slice(0, n);
}

// ---------------------------------------------------------------------------
// OpenAI Images API (an API key; billed per image).

async function viaOpenAI({ prompt, n, size, sprite, from, dir }) {
  const s = settings();
  const key = must(db.secrets.openaiKey, 'Add an OpenAI API key in Studio settings → Image studio.');
  const base = s.openaiBase.replace(/\/$/, '');
  const common = { model: s.openaiModel || 'gpt-image-2', prompt, n, size: size || 'auto', quality: s.quality || 'medium', output_format: 'png' };
  let res;
  if (from) {
    const form = new FormData();
    for (const [k, v] of Object.entries(common)) form.append(k, String(v));
    if (sprite) form.append('background', 'transparent');
    form.append('image[]', new Blob([fs.readFileSync(from)], { type: 'image/png' }), path.basename(from));
    res = await fetch(`${base}/images/edits`, { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: form });
  } else {
    res = await fetch(`${base}/images/generations`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ ...common, ...(sprite ? { background: 'transparent' } : {}) }) });
  }
  const j = await res.json().catch(() => ({}));
  must(res.ok, `OpenAI: ${j.error?.message || res.status}`);
  return (j.data || []).filter((d) => d.b64_json).map((d, i) => {
    const f = path.join(dir, `image-${i + 1}.png`);
    fs.writeFileSync(f, Buffer.from(d.b64_json, 'base64'));
    return f;
  });
}

// ---------------------------------------------------------------------------
// ComfyUI: the director's own workflow, with placeholders filled in.

async function viaComfy({ prompt, n, size, from, dir }) {
  const s = settings();
  const base = s.comfyUrl.replace(/\/$/, '');
  must(fs.existsSync(WORKFLOW), 'Add a ComfyUI workflow in Studio settings → Image studio (Workflow → Export (API) in ComfyUI).');
  const text = fs.readFileSync(WORKFLOW, 'utf8');
  const [w, h] = /^\d+x\d+$/.test(size || '') ? size.split('x').map(Number) : [1024, 1024];
  let image = null;
  if (from && text.includes('{{image}}')) {
    const form = new FormData();
    form.append('image', new Blob([fs.readFileSync(from)], { type: 'image/png' }), `ballast-${Date.now()}.png`);
    form.append('overwrite', 'true');
    const up = await fetch(`${base}/upload/image`, { method: 'POST', body: form });
    must(up.ok, `ComfyUI wouldn't take the image (${up.status}).`);
    image = (await up.json()).name;
  }
  const str = (v) => JSON.stringify(String(v)).slice(1, -1);
  const files = [];
  for (let i = 0; i < n; i++) {
    const filled = text
      .replaceAll('"{{seed}}"', String(Math.floor(Math.random() * 2 ** 31)))
      .replaceAll('"{{width}}"', String(w)).replaceAll('"{{height}}"', String(h))
      .replaceAll('{{prompt}}', str(prompt)).replaceAll('{{negative}}', str('text, watermark, signature, blurry, deformed'))
      .replaceAll('{{image}}', str(image || ''));
    const q = await fetch(`${base}/prompt`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: JSON.parse(filled), client_id: 'ballast' }) }).catch(() => null);
    must(q, `ComfyUI isn't answering at ${base}. Start it, or fix the address in Studio settings.`);
    const qj = await q.json().catch(() => ({}));
    must(q.ok && qj.prompt_id, `ComfyUI refused the workflow: ${clip(JSON.stringify(qj.error || qj.node_errors || qj), 300)}`);
    const until = Date.now() + 10 * 60e3;
    let outputs = null;
    while (Date.now() < until && !outputs) {
      await new Promise((r) => setTimeout(r, 1500));
      const hj = await (await fetch(`${base}/history/${qj.prompt_id}`)).json().catch(() => ({}));
      const item = hj[qj.prompt_id];
      if (item?.status?.status_str === 'error') must(false, 'ComfyUI hit an error running the workflow.');
      if (item?.outputs && Object.keys(item.outputs).length) outputs = item.outputs;
    }
    must(outputs, 'ComfyUI took over 10 minutes.');
    for (const out of Object.values(outputs)) for (const img of out.images || []) {
      if (img.type === 'temp') continue;
      const r = await fetch(`${base}/view?${new URLSearchParams({ filename: img.filename, subfolder: img.subfolder || '', type: img.type || 'output' })}`);
      if (!r.ok) continue;
      const f = path.join(dir, `image-${files.length + 1}${path.extname(img.filename) || '.png'}`);
      fs.writeFileSync(f, Buffer.from(await r.arrayBuffer()));
      files.push(f);
    }
  }
  return files;
}

export function init() {
  for (const g of db.games) for (const b of g.concepts || []) for (const r of b.rounds || []) if (r.status === 'making') Object.assign(r, { status: 'error', error: 'Ballast restarted while this round was being made.' });
}

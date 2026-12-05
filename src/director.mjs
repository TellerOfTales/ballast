// The Direct tab: the director's agentic editor. Ballast runs a web game's own dev server from a
// worktree of its repo (branch ballast/direct) with a bridge injected (public/director-bridge.js), and
// frames the running game: the real scene with its real lighting and textures, a free camera and a
// top-down view, picking, moment pins and system markers, live tunables and watches.
//
// The director works it by talking to agents: each moment or system can have its own agent, a Claude
// Code session working in that worktree. Every file it saves hot-reloads the game in front of the
// director, so a note ("let the light flicker, then go out") is seen a few seconds later. Every turn's
// tokens and cost are recorded. The pass is then kept (committed on ballast/direct), discarded, or sent
// to the game (pushed as a branch with a ticket to merge it).
//
// Systems are lenses on the game the way a designer parses it (thirst and water, the creature's
// pressure, the torch's battery): the tunable constants that drive it (exported UPPER_CASE objects,
// read and set live in the running game, written back to source on Keep), the things in the scene that
// belong to it (a name pattern, shown on the map), and watches (values sampled from the running game,
// e.g. how fast thirst drains). Notes given in a lens go to that system's agent, about that system only.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { db, save, uid, paths } from './store.mjs';
import { bus, changed } from './bus.mjs';
import * as git from './git.mjs';
import * as claude from './claude.mjs';
import * as orch from './orchestrator.mjs';
import * as moments from './moments.mjs';
import * as policy from './policy.mjs';
import { pickAccount } from './ask.mjs';
import { recordUsage } from './usage.mjs';

export const BRANCH = 'ballast/direct';
const BRIDGE_SRC = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'public', 'director-bridge.js');
const CONFIG = '.ballast-direct.vite.config.mjs';
const BRIDGE_DIR = '.ballast-direct';
const must = (v, msg, status = 400) => { if (!v) throw Object.assign(new Error(msg), { status }); return v; };
const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n)}…` : s; };
const stages = new Map(); // gameId -> { proc, log: [] }
const running = new Map(); // session id -> child process

export const enabled = (game) => !!(game?.advanced?.on && game.advanced.direct !== false);
const D = (game) => (game.direct ||= { page: '', systems: [], sessions: [], stage: { state: 'off' } });
const projectDir = (game) => (game.subdir ? path.join(game.repoPath, game.subdir) : game.repoPath);
const worktree = (game) => path.join(git.worktreeRoot(game.repoPath), '_direct');
const wtProject = (game) => (game.subdir ? path.join(worktree(game), game.subdir) : worktree(game));
const getGame = (id) => must(orch.getGame(id), 'Unknown game', 404);
const filesDir = (gameId, sid) => path.join(paths.direct, gameId, sid);

// ---------------------------------------------------------------------------------------------------
// The stage: the game's dev server, from the worktree.

function viteOf(dir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    return !!({ ...pkg.dependencies, ...pkg.devDependencies }.vite);
  } catch { return false; }
}

export function support(game) {
  if (!game.repoPath || !fs.existsSync(projectDir(game))) return { ok: false, why: "Ballast doesn't have this game's files on this PC yet." };
  if (!viteOf(projectDir(game))) return { ok: false, why: 'The Direct tab runs web games served by Vite for now (a package.json with vite). Godot and Unity games need a debug add-on that speaks the same bridge: later.' };
  if (!fs.existsSync(path.join(projectDir(game), 'node_modules', 'vite'))) return { ok: false, why: `The game's packages aren't installed on this PC. Run npm install in ${projectDir(game)} once, then start again.` };
  return { ok: true };
}

// The pages a director can open: HTML files at the project's top and one folder down.
export function pages(game) {
  const dir = wtReady(game) ? wtProject(game) : projectDir(game);
  const out = [];
  const add = (rel) => out.push(`/${rel.replace(/\\/g, '/')}`);
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isFile() && e.name.endsWith('.html')) add(e.name);
      else if (e.isDirectory() && !/^(node_modules|dist|build|\..*|tests?|tools)$/.test(e.name)) {
        for (const f of fs.readdirSync(path.join(dir, e.name))) if (f.endsWith('.html')) add(`${e.name}/${f}`);
      }
    }
  } catch { /* no folder yet */ }
  return out.sort((a, b) => (a === '/index.html' ? -1 : b === '/index.html' ? 1 : a.localeCompare(b))).slice(0, 60);
}

const wtReady = (game) => fs.existsSync(path.join(worktree(game), '.git'));

async function prepare(game) {
  const repo = game.repoPath, wt = worktree(game);
  const base = game.runner === 'cloud' ? game.baseBranch || 'main' : await git.currentBranch(repo).catch(() => 'HEAD');
  // Windows: the worktree's paths are longer than the clone's, and some repos have very long file names.
  if (process.platform === 'win32') await git.git(repo, ['config', 'core.longpaths', 'true']).catch(() => {});
  await git.ensureWorktree(repo, wt, BRANCH, base);
  const proj = wtProject(game);
  // The game's installed packages, shared through a junction (nothing is downloaded).
  const nm = path.join(proj, 'node_modules');
  if (!fs.existsSync(nm)) fs.symlinkSync(path.join(projectDir(game), 'node_modules'), nm, 'junction');
  // Ballast's files in the worktree are never the game's: excluded from git.
  const common = path.resolve(proj, await git.git(proj, ['rev-parse', '--git-common-dir']));
  const ex = path.join(common, 'info', 'exclude');
  fs.mkdirSync(path.dirname(ex), { recursive: true });
  const have = fs.existsSync(ex) ? fs.readFileSync(ex, 'utf8') : '';
  const want = ['node_modules', CONFIG, `${BRIDGE_DIR}/`].filter((l) => !have.split(/\r?\n/).includes(l));
  if (want.length) fs.appendFileSync(ex, `${have && !have.endsWith('\n') ? '\n' : ''}# Ballast's Direct tab\n${want.join('\n')}\n`);
  fs.mkdirSync(path.join(proj, BRIDGE_DIR), { recursive: true });
  fs.copyFileSync(BRIDGE_SRC, path.join(proj, BRIDGE_DIR, 'director-bridge.js'));
  return proj;
}

const HEAD_JS = "window.__THREE_DEVTOOLS__=window.__THREE_DEVTOOLS__||new EventTarget();window.__ballastSeen=[];window.__THREE_DEVTOOLS__.addEventListener('observe',function(e){window.__ballastSeen.push(e.detail)});";

function configText(port) {
  return `// Written by Ballast for its Direct tab (the director's editor). Not part of the game: it is listed in
// .git/info/exclude and only Ballast's dev server for this folder uses it. It loads the game's own Vite
// config and adds one thing: the director bridge, injected into the game's pages.
import { loadConfigFromFile, mergeConfig } from 'vite';
const loaded = await loadConfigFromFile({ command: 'serve', mode: 'development' }, undefined, process.cwd()).catch(() => null);
export default mergeConfig(loaded?.config || {}, {
  clearScreen: false,
  cacheDir: '${BRIDGE_DIR}/vite-cache',   // its own pre-bundle cache, not the game's shared node_modules/.vite
  server: { host: '127.0.0.1', port: ${port}, strictPort: true, open: false },
  plugins: [{
    name: 'ballast-director-bridge',
    transformIndexHtml: { order: 'pre', handler: () => [
      { tag: 'script', children: ${JSON.stringify(HEAD_JS)}, injectTo: 'head-prepend' },
      { tag: 'script', attrs: { type: 'module', src: '/${BRIDGE_DIR}/director-bridge.js' }, injectTo: 'head-prepend' },
    ] },
  }],
});
`;
}

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

function setStage(game, patch) {
  D(game).stage = { ...D(game).stage, ...patch };
  save(); changed();
}
const logLine = (game, line) => {
  const st = stages.get(game.id);
  if (!st) return;
  for (const l of String(line).replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)) if (l.trim()) st.log.push(l.slice(0, 300));
  if (st.log.length > 80) st.log.splice(0, st.log.length - 80);
};

// One start at a time per game: a second click while it starts waits for the first.
const starting = new Map();
export function start(gameId) {
  if (!starting.has(gameId)) starting.set(gameId, startOnce(gameId).finally(() => starting.delete(gameId)));
  return starting.get(gameId);
}

async function startOnce(gameId) {
  const game = getGame(gameId);
  must(enabled(game), 'Turn on the Direct tab in Settings → Advanced pipeline first.');
  const sup = support(game);
  must(sup.ok, sup.why);
  const cur = stages.get(game.id);
  if (cur?.proc && cur.proc.exitCode === null) return status(gameId);
  setStage(game, { state: 'starting', why: '', since: Date.now() });
  try {
    const proj = await prepare(game);
    const port = await freePort();
    fs.writeFileSync(path.join(proj, CONFIG), configText(port));
    const vite = path.join(proj, 'node_modules', 'vite', 'bin', 'vite.js');
    const proc = spawn(process.execPath, [vite, '--config', CONFIG], { cwd: proj, env: { ...process.env, BROWSER: 'none', FORCE_COLOR: '0' }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const st = { proc, log: [] };
    stages.set(game.id, st);
    setStage(game, { port, pid: proc.pid, url: `http://localhost:${port}` });
    proc.stdout.on('data', (d) => logLine(game, d));
    proc.stderr.on('data', (d) => logLine(game, d));
    proc.on('exit', (code) => {
      if (stages.get(game.id)?.proc !== proc) return;
      stages.delete(game.id);
      const tail = st.log.slice(-6).join(' · ');
      setStage(game, st.stopping ? { state: 'off', pid: null, why: '' } : { state: 'error', pid: null, why: `The dev server stopped (code ${code}). ${tail}`.slice(0, 600) });
    });
    // Ready when it answers.
    for (let i = 0; i < 120; i++) {
      await new Promise((r) => setTimeout(r, 500));
      if (proc.exitCode !== null) throw new Error(`The dev server didn't start: ${st.log.slice(-6).join(' · ')}`);
      const ok = await fetch(`http://127.0.0.1:${port}/${BRIDGE_DIR}/director-bridge.js`).then((r) => r.ok, () => false);
      if (ok) { setStage(game, { state: 'running', startedAt: Date.now(), branch: BRANCH }); return status(gameId); }
    }
    throw new Error('The dev server took over a minute to answer.');
  } catch (err) {
    const st = stages.get(game.id);
    if (st?.proc) claude.killTree(st.proc);
    stages.delete(game.id);
    setStage(game, { state: 'error', why: err.message.slice(0, 600), pid: null });
    throw Object.assign(err, { status: 400 });
  }
}

export function stop(gameId) {
  const game = getGame(gameId);
  const st = stages.get(game.id);
  if (st?.proc && st.proc.exitCode === null) { st.stopping = true; setStage(game, { state: 'stopping' }); claude.killTree(st.proc); }
  else setStage(game, { state: 'off', pid: null });
  return status(gameId);
}

export async function status(gameId) {
  const game = getGame(gameId);
  const d = D(game);
  const { error: _old, ...stage } = d.stage;
  return { ...stage, log: stages.get(game.id)?.log.slice(-30) || [], pages: pages(game), support: support(game), changes: await changes(game).catch(() => []), unsent: await unsent(game).catch(() => []), worktree: wtReady(game) ? worktree(game) : null };
}

export function setPage(gameId, { page }) {
  const game = getGame(gameId);
  D(game).page = String(page || '').trim().slice(0, 400);
  save(); changed();
  return { page: D(game).page };
}

// ---------------------------------------------------------------------------------------------------
// Tunables: exported UPPER_CASE constant objects with numbers in them, found in the game's source.

const SKIP_DIRS = /^(node_modules|dist|build|\.git|\.ballast-direct|tests?|tools|docs|public|coverage)$/;
function* sourceFiles(dir, rel = '') {
  let entries = [];
  try { entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) { if (!SKIP_DIRS.test(e.name) && !e.name.startsWith('.')) yield* sourceFiles(dir, r); }
    else if (/\.(m?js|ts)$/.test(e.name) && !/\.(test|spec|d)\./.test(e.name)) yield r;
  }
}

// The text of a { ... } block starting at `open` (the brace), skipping strings and comments.
function blockEnd(src, open) {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); if (i < 0) return -1; continue; }
    if (c === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i + 2) + 1; if (i <= 0) return -1; continue; }
    if (c === '"' || c === "'" || c === '`') { const q = c; for (i++; i < src.length && src[i] !== q; i++) if (src[i] === '\\') i++; continue; }
    if (c === '{' || c === '[' || c === '(') depth++;
    else if (c === '}' || c === ']' || c === ')') { depth--; if (depth === 0) return i; }
  }
  return -1;
}

// Keys at each depth inside a block: [{ path: 'a.b', start, end (of the value), text, comment }].
function keysOf(src, open, close) {
  const out = [];
  const stack = [];
  let i = open + 1;
  const ident = /^([A-Za-z_$][\w$]*|'[^']*'|"[^"]*")\s*:/;
  while (i < close) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); if (i < 0) break; continue; }
    if (c === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i + 2) + 2; continue; }
    if (/\s|,/.test(c)) { i++; continue; }
    if (c === '}') { stack.pop(); i++; continue; }
    const m = src.slice(i, i + 80).match(ident);
    if (!m) { i++; continue; }
    const key = m[1].replace(/^['"]|['"]$/g, '');
    let j = i + m[0].length;
    while (/[ \t]/.test(src[j])) j++;
    if (src[j] === '{') { stack.push(key); i = j + 1; continue; }
    // The value: up to a comma or closing brace at this level, or the end of the line.
    let k = j, depth = 0;
    for (; k < close; k++) {
      const ch = src[k];
      if (ch === '"' || ch === "'" || ch === '`') { const q = ch; for (k++; k < close && src[k] !== q; k++) if (src[k] === '\\') k++; continue; }
      if (ch === '(' || ch === '[' || ch === '{') depth++;
      else if (ch === ')' || ch === ']' || ch === '}') { if (depth === 0) break; depth--; }
      else if (depth === 0 && (ch === ',' || ch === '\n' || (ch === '/' && src[k + 1] === '/'))) break;
    }
    let end = k;
    while (end > j && /\s/.test(src[end - 1])) end--;
    const lineEnd = src.indexOf('\n', k);
    const rest = src.slice(k, lineEnd < 0 ? close : lineEnd);
    const comment = (rest.match(/\/\/\s*(.*)$/) || [])[1] || '';
    out.push({ path: [...stack, key].join('.'), start: j, end, text: src.slice(j, end), comment: comment.trim() });
    i = k;
  }
  return out;
}

const NUMERIC = /^-?[\d.]+(e-?\d+)?$|^[\d.\s+\-*/()]+$|^(true|false)$/;
export function scanTunables(gameId) {
  const game = getGame(gameId);
  const dir = wtReady(game) ? wtProject(game) : projectDir(game);
  const out = [];
  for (const rel of sourceFiles(dir)) {
    let src;
    try { const st = fs.statSync(path.join(dir, rel)); if (st.size > 400e3) continue; src = fs.readFileSync(path.join(dir, rel), 'utf8'); } catch { continue; }
    if (!/^export const [A-Z]/m.test(src)) continue;
    const fileDoc = clip((src.match(/^(?:\s*\/\/.*\n){1,8}/) || [''])[0].replace(/^\s*\/\/\s?/gm, ''), 400);
    const re = /^export const ([A-Z][A-Z0-9_]{1,40})\s*=\s*\{/gm;
    let m;
    while ((m = re.exec(src))) {
      const open = m.index + m[0].length - 1, close = blockEnd(src, open);
      if (close < 0) continue;
      const keys = keysOf(src, open, close).filter((k) => NUMERIC.test(k.text.trim()));
      if (!keys.length) continue;
      const before = src.slice(0, m.index).split('\n');
      const doc = [];
      for (let l = before.length - 2; l >= 0 && doc.length < 4 && /^\s*\/\//.test(before[l]); l--) doc.unshift(before[l].replace(/^\s*\/\/\s?/, ''));
      out.push({ file: rel, url: `/${rel}`, name: m[1], line: src.slice(0, m.index).split('\n').length, doc: clip(doc.join(' '), 300), fileDoc, keys: keys.slice(0, 60).map((k) => ({ k: k.path, v: k.text.trim().slice(0, 40), c: clip(k.comment, 140) })) });
      if (out.length >= 600) return out;
    }
  }
  return out;
}

// Writes a value back into the source (the worktree's copy): the value of `name.key` in `file`.
export function keepTunable(gameId, { file, name, key, value }) {
  const game = getGame(gameId);
  must(wtReady(game), 'Start the game in the Direct tab first.');
  const full = path.resolve(wtProject(game), String(file || ''));
  must(full.startsWith(path.resolve(wtProject(game)) + path.sep), 'That file is outside the game.');
  must(fs.existsSync(full), 'No such file.');
  must(typeof value === 'number' ? Number.isFinite(value) : typeof value === 'boolean', 'Only numbers and true/false can be written back.');
  const src = fs.readFileSync(full, 'utf8');
  const m = new RegExp(`^export const ${String(name).replace(/[^A-Z0-9_]/gi, '')}\\s*=\\s*\\{`, 'm').exec(src);
  must(m, `${name} isn't in ${file}.`);
  const open = m.index + m[0].length - 1, close = blockEnd(src, open);
  const k = keysOf(src, open, close).find((x) => x.path === key);
  must(k, `${name}.${key} isn't in ${file}.`);
  const text = typeof value === 'number' ? String(Math.round(value * 1e6) / 1e6) : String(value);
  fs.writeFileSync(full, src.slice(0, k.start) + text + src.slice(k.end));
  return { ok: true, file, name, key, was: k.text, now: text };
}

// ---------------------------------------------------------------------------------------------------
// Systems: lenses on one system of the game.

const COLORS = ['#33ddff', '#ffcc33', '#7dff8a', '#ff8a5c', '#c08bff', '#ff5fa2'];
function cleanSystem(s, p) {
  if (p.name !== undefined) s.name = clip(p.name, 80) || s.name;
  if (p.notes !== undefined) s.notes = String(p.notes || '').trim().slice(0, 4000);
  if (p.pattern !== undefined) { const v = String(p.pattern || '').trim().slice(0, 200); try { if (v) new RegExp(v, 'i'); s.pattern = v; } catch { throw Object.assign(new Error('That name pattern is not a valid regular expression.'), { status: 400 }); } }
  if (p.color !== undefined && /^#[0-9a-f]{6}$/i.test(p.color)) s.color = p.color;
  if (p.mods !== undefined) s.mods = (Array.isArray(p.mods) ? p.mods : []).filter((x) => x?.file && x?.name).slice(0, 12).map((x) => ({ file: String(x.file).replace(/\\/g, '/').replace(/^\//, ''), name: String(x.name).replace(/[^A-Z0-9_]/gi, '') }));
  if (p.watch !== undefined) s.watch = (Array.isArray(p.watch) ? p.watch : []).filter((w) => w?.expr).slice(0, 12).map((w) => ({ id: w.id || uid('w'), label: clip(w.label || w.expr, 60), expr: String(w.expr).slice(0, 300), unit: clip(w.unit || '', 12), min: Number.isFinite(+w.min) ? +w.min : null, max: Number.isFinite(+w.max) ? +w.max : null }));
}

export function addSystem(gameId, body = {}) {
  const game = getGame(gameId);
  const d = D(game);
  must(String(body.name || '').trim(), 'Name the system (e.g. Thirst and water).');
  const s = { id: uid('sy'), name: '', notes: '', pattern: '', color: COLORS[d.systems.length % COLORS.length], mods: [], watch: [], createdAt: Date.now() };
  if (body.suggest !== false && body.pattern === undefined && body.mods === undefined) Object.assign(body, suggest(game, body.words || body.name));
  cleanSystem(s, body);
  d.systems.push(s);
  save(); changed();
  return s;
}

export function updateSystem(gameId, id, patch = {}) {
  const game = getGame(gameId);
  const s = must(D(game).systems.find((x) => x.id === id), 'Unknown system', 404);
  cleanSystem(s, patch);
  save(); changed();
  return s;
}

export function removeSystem(gameId, id) {
  const game = getGame(gameId);
  D(game).systems = D(game).systems.filter((x) => x.id !== id);
  save(); changed();
}

// A first guess at a lens from a few words: the tunable objects that talk about them, and a name pattern.
const STOP = new Set(['and', 'the', 'system', 'systems', 'with', 'for', 'of']);
const ALIASES = { thirst: ['hydration', 'water', 'drink', 'bottle'], water: ['hydration', 'bottle', 'drink', 'tap'], hunger: ['nutrition', 'food'], food: ['nutrition', 'food'], light: ['lamp', 'torch', 'flashlight', 'light'], torch: ['flashlight', 'battery', 'torch'], creature: ['creature', 'monster'], fear: ['fear', 'dread', 'tension'], cold: ['thermo', 'cold', 'warm'] };
export function suggest(game, words) {
  const ws = String(words || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP.has(w));
  // The director's own words count most, then each word's first alias, then the others.
  const weight = new Map();
  for (const w of ws) { weight.set(w, 3); (ALIASES[w] || []).forEach((a, i) => weight.set(a, Math.max(weight.get(a) || 0, i === 0 ? 2 : 1))); }
  const all = [...weight.keys()];
  if (!all.length) return {};
  let tun = [];
  try { tun = scanTunables(game.id); } catch { /* none */ }
  const score = (t) => all.reduce((n, w) => n + weight.get(w) * ((t.name.toLowerCase().includes(w) ? 4 : 0) + (t.file.toLowerCase().includes(w) ? 3 : 0) + (t.doc.toLowerCase().includes(w) ? 1 : 0) + ((t.fileDoc || '').toLowerCase().includes(w) ? 1 : 0)), 0);
  const mods = tun.map((t) => ({ t, s: score(t) })).filter((x) => x.s >= 6).sort((a, b) => b.s - a.s).slice(0, 4).map((x) => ({ file: x.t.file, name: x.t.name }));
  return { mods, pattern: all.filter((w) => w.length > 3).slice(0, 6).join('|') };
}

// ---------------------------------------------------------------------------------------------------
// Agents: one per moment, system or the scene; each a Claude Code session in the worktree.

const subjectOf = (game, s) => {
  if (s.kind === 'moment') return (game.moments || []).find((m) => m.id === s.refId);
  if (s.kind === 'system') return D(game).systems.find((x) => x.id === s.refId);
  return null;
};

export function openSession(gameId, { kind = 'scene', refId = null, model = '' } = {}) {
  const game = getGame(gameId);
  must(['moment', 'system', 'scene'].includes(kind), 'Unknown kind');
  const d = D(game);
  const have = d.sessions.find((s) => s.kind === kind && (s.refId || null) === (refId || null) && !s.closed);
  if (have) return have;
  const subj = kind === 'scene' ? { title: 'The scene' } : must(subjectOf(game, { kind, refId }), `Unknown ${kind}`, 404);
  const s = { id: uid('ds'), kind, refId, title: clip(kind === 'moment' ? `M${subj.num} ${subj.title}` : subj.name || subj.title, 80), model: model || db.settings.directModel || 'sonnet', status: 'idle', turns: [], tokens: 0, cost: 0, createdAt: Date.now() };
  d.sessions.push(s);
  save(); changed();
  return s;
}

export function closeSession(gameId, sid) {
  const game = getGame(gameId);
  const s = must(D(game).sessions.find((x) => x.id === sid), 'Unknown agent', 404);
  stopSession(gameId, sid);
  s.closed = Date.now();
  save(); changed();
}

export function stopSession(gameId, sid) {
  const child = running.get(sid);
  if (child) { claude.killTree(child); running.delete(sid); }
  const game = getGame(gameId);
  const s = D(game).sessions.find((x) => x.id === sid);
  if (s?.status === 'working') { s.status = 'idle'; const t = s.turns.at(-1); if (t && !t.done) { t.done = Date.now(); t.error = 'Stopped by the director.'; } save(); changed(); }
}

function where(pick, camera) {
  const v = (p) => (p ? `(${p.x}, ${p.y}, ${p.z})` : '');
  const lines = [];
  if (pick?.name) lines.push(`Selected in the scene: "${pick.name}" (${pick.type || 'object'})${pick.path?.length ? `, under ${pick.path.map((p) => p.name).join(' › ')}` : ''}; position ${v(pick.pos)}${pick.size ? `, size ${v(pick.size)}` : ''}${pick.point ? `; clicked at ${v(pick.point)}` : ''}${pick.mesh ? `; mesh ${pick.mesh}` : ''}.`);
  if (camera?.mode) lines.push(`Camera: ${camera.mode === 'play' ? "the game's own" : camera.mode === 'top' ? 'top-down view' : 'free camera'} at ${v(camera.pos)}${camera.player ? `; the player is at ${v(camera.player)}` : ''}.`);
  return lines.join('\n');
}

function systemPrompt(game, s) {
  const subj = subjectOf(game, s);
  const d = D(game);
  const kindLine = s.kind === 'moment' ? 'one moment' : s.kind === 'system' ? 'one system' : 'the scene in front of them';
  let about = '';
  if (s.kind === 'moment' && subj) {
    about = `\n## The moment\n${moments.describe(subj, { full: true })}${subj.start ? `\nIts start point: ${subj.start} (added to the page's address).` : '\nIt has no start point yet. If the game has no way to start a few seconds before this moment, add one (a URL query such as ?at=<name> that drops the player there in the right state) and give it in a ballast-moment block.'}${subj.pos ? `\nWhere it is in the level: (${subj.pos.x}, ${subj.pos.y}, ${subj.pos.z}).` : ''}\n`;
  } else if (s.kind === 'system' && subj) {
    about = `\n## The system: ${subj.name}\n${subj.notes ? `${subj.notes}\n` : ''}Tunables: ${subj.mods.map((m) => `${m.name} (${m.file})`).join(', ') || 'none chosen yet'}.\nIn the scene: things whose name matches /${subj.pattern || '(none yet)'}/i.\nWatched in the running game: ${subj.watch.map((w) => `${w.label} = ${w.expr}`).join('; ') || 'nothing yet'}.\nThe director thinks about this system the way a designer does: how it pressures the player, how that pressure is paced across levels (generous early, tighter later), and where its resources sit in each level. Answer in those terms when it helps, with numbers (rates, time to empty, distances between resources).\n`;
  }
  return `# Ballast · Direct: live directing
You are working on ${kindLine} of ${game.name} live with ${orch.directorName()}, the game's director, in Ballast's Direct tab. They are watching the running game. It runs from this folder (a worktree on branch ${BRANCH}) on a Vite dev server: every file you save reloads the game in front of them within a few seconds.

Work in small, fast steps:
- Answer each note with the smallest change that does what it asks. No refactors, no builds, no full test runs; a quick targeted check is fine.
- Stay on ${s.kind === 'scene' ? 'what they point at' : `this ${s.kind}`}. Don't change unrelated parts of the game.
- Put the numbers they might tune (timings, intensities, rates, counts, distances) in a named exported constant object (UPPER_CASE) near the top of the module, one short comment per value. Ballast shows those as live sliders and writes values back when they keep them.
- Don't commit, push or switch branches. Ballast keeps or discards the pass when the director says so.
- Reply in two or three short sentences: what you changed and what to look for. If they need to replay from a point to see it, say how.
- Notes come with what they had selected, where the camera was, and the frame they were looking at (a .jpg; open it with Read when the note is about what's on screen).
${about}
## Blocks Ballast reads (optional, at the end of a reply; Ballast removes them before showing it)
\`\`\`ballast-moment
{"start": "?play&at=reveal", "pos": {"x": 0, "y": 0, "z": 0}}
\`\`\`
sets this moment's start point (added to the page's address to start a few seconds before it) and where it is.
\`\`\`ballast-lens
{"pattern": "water|bottle", "watch": [{"label": "Hydration", "expr": "window.__l01.hydration.value", "unit": "%", "min": 0, "max": 100}], "tunables": [{"file": "src/survival/hydration.js", "name": "HYDRATION"}]}
\`\`\`
sets up this system's lens: the name pattern for its things in the scene, values to watch in the running game (JavaScript expressions read in the page every half second), and its tunable objects.
${d.page ? `\nThe page the director has open: ${d.page}` : ''}`;
}

function applyBlocks(game, s, text) {
  const out = [];
  const re = /```ballast-(moment|lens)\s*\n([\s\S]*?)```/g;
  let m;
  while ((m = re.exec(text))) {
    let j;
    try { j = JSON.parse(m[2]); } catch { out.push(`(A ballast-${m[1]} block couldn't be read.)`); continue; }
    if (m[1] === 'moment' && s.kind === 'moment') {
      const patch = {};
      if (j.start !== undefined) patch.start = j.start;
      if (j.pos) patch.pos = j.pos;
      try { moments.update(game.id, s.refId, patch); out.push(`Moment updated: ${Object.keys(patch).join(', ')}.`); } catch (err) { out.push(err.message); }
    } else if (m[1] === 'lens' && s.kind === 'system') {
      const patch = {};
      if (j.pattern !== undefined) patch.pattern = j.pattern;
      if (Array.isArray(j.watch)) patch.watch = j.watch;
      if (Array.isArray(j.tunables)) patch.mods = j.tunables;
      try { updateSystem(game.id, s.refId, patch); out.push(`Lens updated: ${Object.keys(patch).map((k) => (k === 'mods' ? 'tunables' : k)).join(', ')}.`); } catch (err) { out.push(err.message); }
    }
  }
  return { text: text.replace(re, '').trim(), applied: out };
}

export async function note(gameId, sid, { text = '', pick = null, camera = null, frame = null, errors = [] } = {}) {
  const game = getGame(gameId);
  const d = D(game);
  const s = must(d.sessions.find((x) => x.id === sid && !x.closed), 'Unknown agent', 404);
  must(String(text).trim(), 'Write (or say) a note first.');
  must(s.status !== 'working', `${s.title}'s agent is still on the last note. Wait for it, or stop it.`);
  must(wtReady(game), 'Start the game in the Direct tab first: the agent works in its folder.');
  const acct = must(s.accountId && db.accounts.find((a) => a.id === s.accountId && a.loggedIn && !(a.limitedUntil > Date.now())) || pickAccount(), 'No logged-in account has usage free right now.');
  s.accountId = acct.id; s.account = acct.name;
  const t = { id: uid('dt'), note: String(text).trim().slice(0, 8000), at: Date.now(), pick: pick ? { name: pick.name, uuid: pick.uuid, pos: pick.pos, point: pick.point } : null, camera: camera ? { mode: camera.mode, pos: camera.pos, yaw: camera.yaw, pitch: camera.pitch, top: camera.top } : null, files: [], tools: 0 };
  const dir = filesDir(game.id, s.id);
  fs.mkdirSync(dir, { recursive: true });
  const m = /^data:image\/(jpeg|png);base64,(.+)$/.exec(String(frame || ''));
  if (m) { t.frame = `${t.id}.${m[1] === 'png' ? 'png' : 'jpg'}`; fs.writeFileSync(path.join(dir, t.frame), Buffer.from(m[2], 'base64')); }
  s.turns.push(t);
  s.status = 'working';
  save(); changed();
  const sys = path.join(dir, 'system.md');
  fs.writeFileSync(sys, systemPrompt(game, s));
  const errs = (Array.isArray(errors) ? errors : []).slice(-5).map((e) => `- ${clip(e, 300)}`).join('\n');
  const prompt = `${t.note}\n\n${where(pick, camera)}${t.frame ? `\nThe frame they were looking at: ${path.join(dir, t.frame)}` : ''}${errs ? `\nErrors the game reported recently:\n${errs}` : ''}`;
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--permission-mode', game.permissionMode || 'bypassPermissions', '--append-system-prompt-file', sys, '--add-dir', dir, '--model', s.model];
  if (s.sessionId) args.push('--resume', s.sessionId);
  else { s.sessionId = crypto.randomUUID(); args.push('--session-id', s.sessionId, '--name', `Ballast · ${game.name} · Direct · ${s.title}`); }
  let live = '', lastEmit = 0;
  const emit = (force = false) => {
    if (!force && Date.now() - lastEmit < 200) return;
    lastEmit = Date.now();
    bus.emit('event', { type: 'direct', gameId: game.id, sid: s.id, turnId: t.id, text: live.slice(-4000), files: t.files });
  };
  let result = null;
  const { child, done } = claude.runTurn({
    args, cwd: wtProject(game), env: claude.accountEnv(acct), prompt,
    onMessage: (msg) => {
      if (msg.type === 'result') result = msg;
      else if (msg.type === 'stream_event' && !msg.parent_tool_use_id && msg.event?.type === 'content_block_delta' && msg.event.delta?.type === 'text_delta') { live += msg.event.delta.text; emit(); }
      else if (msg.type === 'stream_event' && msg.event?.type === 'message_start' && live) live += '\n\n';
      else if (msg.type === 'assistant' && !msg.parent_tool_use_id) {
        for (const c of msg.message?.content || []) {
          if (c.type !== 'tool_use') continue;
          t.tools++;
          const f = c.input?.file_path || c.input?.path;
          if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(c.name) && f) { const rel = path.relative(wtProject(game), f).replace(/\\/g, '/'); if (!t.files.includes(rel)) t.files.push(rel); }
          emit(true);
        }
      } else if (msg.type === 'rate_limit_event') orch.updateUsage(acct, msg.rate_limit_info || {});
    },
  });
  running.set(s.id, child);
  done.then((res) => {
    running.delete(s.id);
    if (t.done) return; // stopped
    t.done = Date.now();
    if (result) {
      recordUsage({ account: acct, gameId: game.id, agentId: `direct:${s.id}`, kind: 'direct', result });
      const u = Object.values(result.modelUsage || {});
      t.tokens = u.reduce((n, x) => n + (x.inputTokens || 0) + (x.outputTokens || 0) + (x.cacheReadInputTokens || 0) + (x.cacheCreationInputTokens || 0), 0);
      t.cost = result.total_cost_usd || 0;
      s.tokens += t.tokens; s.cost += t.cost;
    }
    const raw = (result?.result || live).trim();
    if (!raw || result?.is_error) t.error = clip(result?.result || res.stderr || `claude exited with ${res.code}`, 400);
    const { text: reply, applied } = applyBlocks(game, s, raw);
    t.reply = reply.slice(0, 6000);
    if (applied.length) t.applied = applied;
    if (!result && /No conversation found|session.*not found/i.test(res.stderr || '')) s.sessionId = null; // start afresh next time
    s.status = t.error ? 'error' : 'idle';
    save(); changed();
    emit(true);
  });
  return { sid: s.id, turnId: t.id };
}

// ---------------------------------------------------------------------------------------------------
// The pass: what changed in the worktree, kept, discarded or sent to the game.

async function changes(game) {
  if (!wtReady(game)) return [];
  const out = await git.git(worktree(game), ['status', '--porcelain']);
  // "XY path" lines; git() trims the output, so the first line may have lost its leading space.
  return out.split('\n').filter((l) => l.trim()).map((l) => { const m = l.match(/^([ MADRCU?!]{1,2})\s(.*)$/); return { code: (m?.[1] || '').trim(), file: m ? m[2] : l.trim() }; }).slice(0, 200);
}

export async function keep(gameId, { message = '' } = {}) {
  const game = getGame(gameId);
  const ch = await changes(game);
  must(ch.length, 'Nothing has changed since the last keep.');
  const notes = D(game).sessions.flatMap((s) => s.turns.filter((t) => !t.kept && t.done && !t.error).map((t) => `- ${s.title}: ${clip(t.note, 120)}`));
  const msg = `${clip(message, 72) || 'Direct: the director\'s live pass'}\n\n${notes.slice(0, 30).join('\n')}\n\nMade live in Ballast's Direct tab.`;
  const wt = worktree(game);
  await git.git(wt, ['add', '-A']);
  await git.git(wt, ['commit', '-q', '-m', msg]);
  for (const s of D(game).sessions) for (const t of s.turns) if (t.done) t.kept = true;
  D(game).keptAt = Date.now();
  save(); changed();
  return { ok: true, files: ch.length, commit: await git.head(wt) };
}

export async function discard(gameId) {
  const game = getGame(gameId);
  must(wtReady(game), 'Nothing to discard.');
  const wt = worktree(game);
  await git.git(wt, ['checkout', '--', '.']);
  await git.git(wt, ['clean', '-fd', '-e', 'node_modules', '-e', CONFIG, '-e', BRIDGE_DIR]); // ignored files (and Ballast's) stay
  return { ok: true };
}

// Kept passes not yet in the game: commits on ballast/direct that the base branch doesn't have.
async function baseRef(game) {
  if (game.runner === 'cloud') return `origin/${game.baseBranch || 'main'}`;
  return git.currentBranch(game.repoPath);
}
export async function unsent(game) {
  if (!wtReady(game)) return [];
  const base = await baseRef(game);
  const out = await git.git(worktree(game), ['log', '--oneline', `${base}..HEAD`]).catch(() => '');
  return out.split('\n').filter(Boolean).slice(0, 50);
}

export async function send(gameId) {
  const game = getGame(gameId);
  must(!(await changes(game)).length, 'Keep or discard the changes in front of you first.');
  const commits = await unsent(game);
  must(commits.length, 'There is no kept pass to send.');
  const wt = worktree(game);
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
  let branch = BRANCH;
  if (game.runner === 'cloud') {
    branch = `ballast/direct-${stamp}`;
    await git.git(wt, ['push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`]);
  }
  const base = game.runner === 'cloud' ? game.baseBranch || 'main' : await git.currentBranch(game.repoPath);
  const task = orch.addTask(game.id, {
    title: `[direct] Merge the director's live pass (${commits.length} commit${commits.length === 1 ? '' : 's'})`,
    detail: `${orch.directorName()} directed these changes live in Ballast's Direct tab, watching the running game. Merge branch \`${branch}\` into \`${base}\` as it is: these are the director's decisions, so keep their values and timings. Resolve any conflicts in favour of this branch unless that would break something, and say so in your report if it does.\n\nCommits:\n${commits.map((c) => `- ${c}`).join('\n')}`,
  });
  D(game).sentAt = Date.now();
  save(); changed();
  return { ok: true, branch, task: task.num };
}

// Brings the base branch's latest work into ballast/direct (only when nothing is uncommitted).
export async function refresh(gameId) {
  const game = getGame(gameId);
  must(wtReady(game), 'Start the game in the Direct tab first.');
  must(!(await changes(game)).length, 'Keep or discard the changes in front of you first.');
  const wt = worktree(game);
  if (game.runner === 'cloud') await git.git(game.repoPath, ['fetch', '--no-tags', '--quiet', 'origin', game.baseBranch || 'main']);
  const base = await baseRef(game);
  try { await git.git(wt, ['merge', '--no-edit', '-q', base]); }
  catch (err) { await git.git(wt, ['merge', '--abort']).catch(() => {}); throw Object.assign(new Error(`The latest ${base} doesn't merge cleanly with the kept pass: send the pass to the game first. (${clip(err.message, 200)})`), { status: 409 }); }
  return { ok: true, head: await git.head(wt) };
}

// ---------------------------------------------------------------------------------------------------
// Spend: what directing has cost, today and in all, and how many agents are working right now.

export function spend(gameId) {
  const d = D(getGame(gameId));
  const day = new Date(); day.setHours(0, 0, 0, 0);
  const today = { tokens: 0, cost: 0, notes: 0 };
  for (const s of d.sessions) for (const t of s.turns) if (t.at >= day.getTime()) { today.tokens += t.tokens || 0; today.cost += t.cost || 0; today.notes++; }
  const working = db.games.reduce((n, g) => n + (g.direct?.sessions || []).filter((s) => s.status === 'working').length, 0);
  const agents = db.agents.filter((a) => a.status === 'running').length;
  return { today, total: { tokens: d.sessions.reduce((n, s) => n + s.tokens, 0), cost: d.sessions.reduce((n, s) => n + s.cost, 0) }, directWorking: working, agentsWorking: agents,
    accounts: db.accounts.filter((a) => a.loggedIn).map((a) => ({ name: a.name, weekly: Math.round(policy.pct(a, 'weekly')), session: Math.round(policy.pct(a, 'session')) })) };
}

export function frameFile(gameId, sid, file) {
  const dir = filesDir(gameId, sid);
  const full = path.resolve(dir, String(file || ''));
  must(full.startsWith(path.resolve(dir) + path.sep) && fs.existsSync(full), 'Not found', 404);
  return full;
}

// ---------------------------------------------------------------------------------------------------

export async function init() {
  for (const game of db.games) {
    if (!game.direct) continue;
    const st = game.direct.stage || {};
    // A dev server left over from before a restart: stop it if it's still ours.
    if (st.pid && st.port) {
      const ours = await fetch(`http://127.0.0.1:${st.port}/${BRIDGE_DIR}/director-bridge.js`).then((r) => r.ok, () => false);
      if (ours) { try { process.kill(st.pid); } catch { /* gone */ } }
    }
    game.direct.stage = { state: 'off' };
    for (const s of game.direct.sessions || []) if (s.status === 'working') { s.status = 'idle'; const t = s.turns.at(-1); if (t && !t.done) { t.done = Date.now(); t.error = 'Ballast restarted during this note.'; } }
  }
  save();
  const bye = () => { for (const [, st] of stages) claude.killTree(st.proc); for (const [, c] of running) claude.killTree(c); };
  process.on('exit', bye);
}

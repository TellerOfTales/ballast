// Disk space on this PC. Archiving a game stops its agents but kept every file; removing one left
// its folders behind. This measures what each archived game and each leftover folder takes, and
// frees it on request:
//   clone  - Ballast's own copy of a cloud game's GitHub repo. Downloaded again on restore. Never
//            touched when it holds commits that aren't on GitHub, when a game still in use shares
//            it, or when it isn't inside Ballast's clones folder (a local game's repo is yours).
//   builds - build outputs (the logs and the build history stay).
//   media  - agents' captures, your attachments and quality-target images. Opt-in: some are the
//            only copy.
// Leftovers are folders under Ballast's data for games that no longer exist.
import fs from 'node:fs';
import path from 'node:path';
import { db, save, paths, HOME } from './store.mjs';
import { changed } from './bus.mjs';
import * as git from './git.mjs';
import * as orch from './orchestrator.mjs';

const inside = (p, dir) => { const r = path.relative(path.resolve(dir), path.resolve(p)); return !!r && !r.startsWith('..') && !path.isAbsolute(r); };
const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

// Folder size, walked asynchronously and cached for a few minutes (big clones take a while).
const cache = new Map(); // path -> { bytes, at }
async function bytesIn(p) {
  const hit = cache.get(p);
  if (hit && Date.now() - hit.at < 10 * 60e3) return hit.bytes;
  // One folder at a time, files stat'ed in small batches: a fully parallel walk of a big repo runs
  // out of file handles and silently undercounts.
  let total = 0;
  const dirs = [p];
  try {
    if (!(await fs.promises.lstat(p)).isDirectory()) { total = (await fs.promises.stat(p)).size; dirs.length = 0; }
  } catch { dirs.length = 0; }
  while (dirs.length) {
    const d = dirs.pop();
    let ents;
    try { ents = await fs.promises.readdir(d, { withFileTypes: true }); } catch { continue; }
    const files = [];
    for (const e of ents) {
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) dirs.push(path.join(d, e.name));
      else files.push(path.join(d, e.name));
    }
    for (let i = 0; i < files.length; i += 32) {
      const sizes = await Promise.all(files.slice(i, i + 32).map((f) => fs.promises.stat(f).then((s) => s.size, () => 0)));
      for (const s of sizes) total += s;
    }
  }
  cache.set(p, { bytes: total, at: Date.now() });
  return total;
}
const forget = (p) => { for (const k of cache.keys()) if (same(k, p) || inside(k, p)) cache.delete(k); };

// The clone Ballast may delete for this game, or why not.
async function cloneOf(game) {
  const dir = game.repoPath;
  if (!dir || !fs.existsSync(dir)) return { dir: null };
  if (game.runner !== 'cloud' || !inside(dir, paths.clones)) return { dir, keep: 'It is your own repo folder, not a copy Ballast downloaded.' };
  const root = path.join(paths.clones, path.relative(paths.clones, dir).split(path.sep)[0]);
  const users = db.games.filter((g) => g.id !== game.id && g.repoPath && (same(g.repoPath, root) || inside(g.repoPath, root)));
  const live = users.filter((g) => g.status !== 'archived');
  if (live.length) return { dir: root, keep: `${live.map((g) => g.name).join(', ')} still uses it.` };
  if (fs.existsSync(path.join(root, '.git'))) {
    const unpushed = await git.git(root, ['log', '--branches', '--not', '--remotes', '--format=%h %s', '-n', '5']).catch(() => '');
    if (unpushed.trim()) return { dir: root, keep: `It has commits that aren't on GitHub:\n${unpushed.trim()}` };
  }
  return { dir: root, sharedWith: users };
}

const mediaDirs = (gameId) => [path.join(paths.artifacts, gameId), path.join(paths.games, gameId, 'attachments'), path.join(paths.targets, gameId), path.join(paths.sources, gameId), path.join(paths.concepts, gameId)];
// Only outputs inside Ballast's own builds folder (a record could point anywhere).
const ownOutput = (b) => b.outDir && inside(b.outDir, paths.builds) && fs.existsSync(b.outDir);
const buildOutputs = (gameId) => db.builds.filter((b) => b.gameId === gameId && ownOutput(b)).map((b) => b.outDir);

async function partsOf(game) {
  const c = await cloneOf(game);
  const outs = buildOutputs(game.id);
  let builds = 0;
  for (const o of outs) builds += await bytesIn(o);
  let media = 0;
  for (const d of mediaDirs(game.id)) media += await bytesIn(d);
  return {
    clone: { bytes: c.dir ? await bytesIn(c.dir) : 0, keep: c.keep || null, gone: !c.dir, github: game.github || null },
    builds: { bytes: builds, count: outs.length },
    media: { bytes: media },
  };
}

// Folders under Ballast's data that no game owns any more.
async function leftovers() {
  const out = [];
  const ids = new Set(db.games.map((g) => g.id));
  for (const d of fs.existsSync(paths.clones) ? fs.readdirSync(paths.clones) : []) {
    const p = path.join(paths.clones, d);
    if (db.games.some((g) => g.repoPath && (same(g.repoPath, p) || inside(g.repoPath, p)))) continue;
    const unpushed = fs.existsSync(path.join(p, '.git')) ? (await git.git(p, ['log', '--branches', '--not', '--remotes', '--format=%h', '-n', '1']).catch(() => '')).trim() : '';
    out.push({ path: p, label: `Repo copy "${d}"`, bytes: await bytesIn(p), keep: unpushed ? 'It has commits that aren\'t on GitHub.' : null });
  }
  for (const [base, what] of [[paths.builds, 'Builds'], [paths.games, 'Feed and files'], [paths.artifacts, 'Captures'], [paths.targets, 'Quality targets'], [paths.sources, 'Source files'], [paths.concepts, 'Image studio rounds'], [paths.assets, 'Asset index']]) {
    for (const d of fs.existsSync(base) ? fs.readdirSync(base) : []) {
      // Some are folders (game_x), some files (game_x.json): compare the id part only.
      const id = (d.match(/^game_[a-z0-9]+/i) || [])[0];
      if (!id || ids.has(id)) continue;
      out.push({ path: path.join(base, d), label: `${what} of a removed game (${d})`, bytes: await bytesIn(path.join(base, d)) });
    }
  }
  return out.filter((x) => x.bytes > 0);
}

export async function report() {
  const games = [];
  for (const g of db.games.filter((x) => x.status === 'archived')) games.push({ id: g.id, name: g.name, freed: g.storage || null, parts: await partsOf(g) });
  return { home: HOME, games, leftovers: await leftovers(), whisper: await bytesIn(path.join(HOME, 'whisper')) };
}

// Last line of defence: nothing outside Ballast's data folder is ever deleted.
const rm = async (p) => {
  if (!inside(p, HOME)) throw new Error(`Refusing to delete ${p}: it is outside Ballast's data folder.`);
  forget(p);
  await fs.promises.rm(p, { recursive: true, force: true, maxRetries: 3 });
};

// Frees an archived game's clone and build outputs (and its media when asked).
export async function free(gameId, { clone = true, builds = true, media = false } = {}) {
  const game = orch.getGame(gameId);
  if (!game) throw Object.assign(new Error('Unknown game'), { status: 400 });
  if (game.status !== 'archived') throw Object.assign(new Error('Archive the game first: only archived games are cleared.'), { status: 400 });
  const done = [];
  const kept = [];
  let bytes = 0;
  if (clone) {
    const c = await cloneOf(game);
    if (c.dir && c.keep) kept.push(`The repo copy: ${c.keep}`);
    else if (c.dir) {
      bytes += await bytesIn(c.dir);
      await rm(c.dir);
      for (const g of [game, ...(c.sharedWith || [])]) g.storage = { ...g.storage, cloneRemoved: true, at: Date.now() };
      done.push('the repo copy (downloaded again from GitHub when you restore)');
    }
  }
  if (builds) {
    const list = db.builds.filter((b) => b.gameId === game.id && ownOutput(b));
    for (const b of list) {
      bytes += await bytesIn(b.outDir);
      await rm(b.outDir);
      Object.assign(b, { outDir: null, files: [], playable: null, filesRemoved: true });
    }
    if (list.length) done.push(`${list.length} build output${list.length > 1 ? 's' : ''} (their logs and history stay)`);
  }
  if (media) {
    let n = 0;
    for (const d of mediaDirs(game.id)) if (fs.existsSync(d)) { n += await bytesIn(d); await rm(d); }
    if (n) {
      bytes += n;
      db.artifacts = db.artifacts.filter((a) => a.gameId !== game.id);
      if (db.targets) db.targets = db.targets.filter((t) => t.gameId !== game.id);
      if (db.sources) db.sources = db.sources.filter((s) => s.gameId !== game.id);
      game.concepts = [];
      game.storage = { ...game.storage, mediaRemoved: true, at: Date.now() };
      done.push('captures, attachments, quality targets and source files');
    }
  }
  game.storage = { ...game.storage, freedBytes: (game.storage?.freedBytes || 0) + bytes };
  if (done.length || kept.length) orch.feedPost(game.id, { kind: 'system', text: `${done.length ? `Freed ${(bytes / 1e9).toFixed(2)} GB on this PC: ${done.join('; ')}.` : 'Nothing was freed.'}${kept.length ? `\nKept: ${kept.join(' ')}` : ''}` });
  save();
  changed();
  return { bytes, done, kept };
}

// Deletes leftover folders (exact paths from report(), re-checked here).
export async function removeLeftovers(list) {
  const current = await leftovers();
  let bytes = 0;
  const removed = [];
  for (const p of Array.isArray(list) ? list : []) {
    const x = current.find((c) => same(c.path, p));
    if (!x || x.keep) continue;
    bytes += x.bytes;
    await rm(x.path);
    removed.push(x.label);
  }
  return { bytes, removed };
}

// Restoring a game whose repo copy was freed downloads it again.
export async function ensureClone(game) {
  if (game.runner !== 'cloud' || !game.github || (game.repoPath && fs.existsSync(path.join(game.repoPath, '.git')))) return false;
  const remote = await import('./remote.mjs');
  orch.feedPost(game.id, { kind: 'system', text: `Downloading ${game.github} again (its copy was freed while the game was archived)…` });
  try {
    await remote.prepareClone(game, game.github);
    if (game.storage) delete game.storage.cloneRemoved;
    orch.feedPost(game.id, { kind: 'system', text: 'The repo is back. Agents can pick up work again.' });
  } catch (err) {
    orch.feedPost(game.id, { kind: 'error', text: `Couldn't download the repo again: ${err.message}. Check GitHub access, then restore again or set the repo in Settings.` });
  }
  save();
  changed();
  setTimeout(() => orch.wakeIdle(game.id), 300);
  return true;
}

// Asset index per game, so quality targets can name exactly which in-game things they apply to.
// Two sources, merged for search:
//   files   - real asset files (models, textures, prefabs, audio...), from git, instant and free
//   catalog - an AI-built list of the things in the game (characters, places, props...), read
//             from the code; essential for games that build their assets procedurally
import fs from 'node:fs';
import path from 'node:path';
import { db, paths } from './store.mjs';
import { changed } from './bus.mjs';
import * as git from './git.mjs';
import * as claude from './claude.mjs';
import * as orch from './orchestrator.mjs';
import { recordUsage } from './usage.mjs';
import * as pace from './pace.mjs';

export const CATEGORIES = [
  { id: 'character', label: 'Characters', words: ['character', 'char', 'npc', 'player', 'avatar', 'body', 'creature', 'enemy', 'hero', 'outfit', 'face', 'hair', 'townsfolk', 'crew'] },
  { id: 'level', label: 'Level design', words: ['level', 'env', 'environment', 'world', 'terrain', 'map', 'scene', 'building', 'room', 'area', 'zone', 'dock', 'wharf', 'market', 'street', 'town'] },
  { id: 'props', label: 'Props', words: ['prop', 'props', 'item', 'barrel', 'crate', 'furniture', 'interactable', 'pickup', 'weapon', 'knife', 'dagger', 'lantern', 'bench', 'net', 'hide'] },
  { id: 'vehicles', label: 'Vehicles', words: ['vehicle', 'train', 'boat', 'dory', 'car', 'cart', 'ship', 'wagon'] },
  { id: 'ui', label: 'UI', words: ['ui', 'hud', 'icon', 'font', 'menu', 'screen', 'button', 'widget'] },
  { id: 'vfx', label: 'VFX', words: ['fx', 'vfx', 'particle', 'effect', 'smoke', 'fire', 'splash'] },
  { id: 'animation', label: 'Animation', words: ['anim', 'animation', 'pose', 'rig', 'idle', 'walk', 'run'] },
  { id: 'audio', label: 'Audio', words: ['audio', 'sound', 'sfx', 'music', 'ambience', 'voice'] },
  { id: 'materials', label: 'Materials & textures', words: ['material', 'mat', 'texture', 'tex', 'shader', 'palette', 'skin'] },
  { id: 'other', label: 'Other', words: [] },
];
const IDS = new Set(CATEGORIES.map((c) => c.id));

const EXT = {
  audio: /\.(wav|mp3|ogg|flac|aif+)$/i,
  animation: /\.(anim|controller|overrideController)$/i,
  level: /\.(unity|scene|tscn|umap|level)$/i,
  materials: /\.(mat|shader|shadergraph|png|jpe?g|tga|psd|exr|webp|ktx2|dds|tif+)$/i,
  model: /\.(fbx|obj|glb|gltf|blend|dae|prefab|uasset|mesh|vox)$/i,
};
const isAsset = (p) => Object.values(EXT).some((re) => re.test(p)) && !/(^|\/)(\.ballast|node_modules|Library|Temp|\.git)\//.test(p);

function categorize(p) {
  const lower = p.toLowerCase();
  const parts = lower.split(/[^a-z0-9]+/);
  const has = (cat) => CATEGORIES.find((c) => c.id === cat).words.some((w) => parts.includes(w));
  if (EXT.audio.test(p)) return 'audio';
  if (EXT.animation.test(p) || has('animation')) return 'animation';
  for (const cat of ['character', 'vehicles', 'ui', 'vfx', 'props', 'level']) if (has(cat)) return cat;
  if (EXT.level.test(p)) return 'level';
  if (EXT.materials.test(p) || has('materials')) return 'materials';
  return 'other';
}

const indexFile = (gameId) => path.join(paths.assets, `${gameId}.json`);
const cache = new Map();
function load(gameId) {
  if (!cache.has(gameId)) {
    try { cache.set(gameId, JSON.parse(fs.readFileSync(indexFile(gameId), 'utf8'))); } catch { cache.set(gameId, {}); }
  }
  return cache.get(gameId);
}
function store(gameId, index) {
  cache.set(gameId, index);
  fs.mkdirSync(paths.assets, { recursive: true });
  fs.writeFileSync(indexFile(gameId), JSON.stringify(index));
}

// Where the game's latest code is, without touching anyone's checkout: the ref to read and its
// commit (null for a folder that isn't a git repo).
async function treeRef(game) {
  if (game.runner === 'cloud') {
    await git.git(game.repoPath, ['fetch', '--no-tags', '--quiet', 'origin', game.baseBranch]);
    const ref = `origin/${game.baseBranch}`;
    return { ref, commit: await git.git(game.repoPath, ['rev-parse', ref]) };
  }
  if (await git.isRepo(game.repoPath)) {
    const ref = game.isolation === 'worktree' && (await git.branchExists(game.repoPath, game.integrationBranch)) ? game.integrationBranch : 'HEAD';
    return { ref, commit: await git.git(game.repoPath, ['rev-parse', ref]).catch(() => null) };
  }
  return { ref: null, commit: null };
}

async function listPaths(game, tree = null) {
  const scope = game.subdir ? [game.subdir] : [];
  const { ref } = tree || (await treeRef(game));
  if (ref) return (await git.git(game.repoPath, ['ls-tree', '-r', '--name-only', ref, '--', ...scope])).split('\n');
  const out = [];
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (out.length > 50000 || /^(node_modules|Library|Temp|\.git|\.ballast)$/.test(e.name)) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), r);
      else out.push(r);
    }
  };
  walk(game.repoPath, '');
  return out;
}

export async function scanFiles(gameId, tree = null) {
  const game = orch.getGame(gameId);
  const files = (await listPaths(game, tree)).filter((p) => p && isAsset(p));
  const items = files.slice(0, 20000).map((p) => ({ name: path.posix.basename(p).replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' '), category: categorize(p), refs: [p], source: 'file' }));
  const index = load(gameId);
  // Only tell the UI when the list changed: this runs every few minutes in the background.
  const same = JSON.stringify(index.files?.items) === JSON.stringify(items);
  store(gameId, { ...index, files: { at: Date.now(), items } });
  if (!same) changed();
  return items.length;
}

// ---------------------------------------------------------------------------
// AI catalog: what's in the game, read from the code

const CATALOG_SCHEMA = {
  type: 'object',
  properties: {
    assets: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          category: { type: 'string', enum: CATEGORIES.map((c) => c.id) },
          refs: { type: 'array', items: { type: 'string' } },
          description: { type: 'string' },
        },
        required: ['name', 'category'],
      },
    },
  },
  required: ['assets'],
};
const scanning = new Set();
export const isScanning = (gameId) => scanning.has(gameId);

export async function scanCatalog(gameId) {
  const game = orch.getGame(gameId);
  if (scanning.has(gameId)) throw Object.assign(new Error('A scan is already running.'), { status: 400 });
  const acct = account();
  if (!acct) throw Object.assign(new Error('No logged-in account has usage free right now.'), { status: 400 });
  scanning.add(gameId);
  changed();
  try {
    // Cloud games read Ballast's own clone at the latest base branch; local games read the repo.
    if (game.runner === 'cloud') await git.syncClone(game.repoPath, game.baseBranch);
    const { commit } = await treeRef(game).catch(() => ({ commit: null }));
    const cwd = game.subdir ? path.join(game.repoPath, game.subdir) : game.repoPath;
    const { result, stderr } = await claude.runQuick({
      account: acct,
      cwd,
      args: ['--model', db.settings.triageModel || 'sonnet', '--tools', 'Read,Glob,Grep', '--permission-mode', 'dontAsk', '--allowedTools', 'Read', 'Glob', 'Grep', '--json-schema', JSON.stringify(CATALOG_SCHEMA)],
      prompt: `Catalog the in-game assets of "${game.name}" (the current folder). An art director will tag reference images against this list, so name things the way a player or artist would ("rain barrel", "fisherman NPC", "the wharf"), not by code identifiers.
Use Glob, Grep and Read to find what the game actually contains, whether it's built from asset files or generated in code. Cover:
- character: player, NPCs, creatures, outfits and their variants
- level: areas, rooms, buildings, terrain, set dressing layouts, spawn and hide spots
- props: interactable and decorative objects, items, weapons
- vehicles, ui (screens, HUD elements, prompts), vfx, animation (named animations and poses), audio (sounds, music, ambience cues), materials (palettes, textures, shaders)
For each asset: name, category, refs (the files that define it, relative to this folder), and a one-line description of what it looks like or does. Up to 300 assets; skip engine internals and tests. Read-only: never edit anything.`,
    });
    if (result) recordUsage({ account: acct, gameId, kind: 'triage', result });
    const assets = result?.structured_output?.assets;
    if (!assets) throw new Error((result?.is_error && result.result) || stderr.trim().split('\n').pop() || 'The scan returned no assets.');
    const prefix = game.subdir ? `${game.subdir.replace(/\/+$/, '')}/` : '';
    const items = assets.filter((a) => a.name?.trim()).map((a) => ({
      name: a.name.trim().slice(0, 80),
      category: IDS.has(a.category) ? a.category : 'other',
      refs: (a.refs || []).slice(0, 4).map((r) => `${prefix}${String(r).replace(/^\.?\//, '')}`),
      description: String(a.description || '').slice(0, 200),
      source: 'catalog',
    }));
    const index = load(gameId);
    store(gameId, { ...index, catalog: { at: Date.now(), checkedAt: Date.now(), commit, items }, catalogError: null });
    orch.feedPost(gameId, { kind: 'system', text: `Asset catalog built: ${items.length} assets (${CATEGORIES.filter((c) => items.some((i) => i.category === c.id)).map((c) => `${items.filter((i) => i.category === c.id).length} ${c.label.toLowerCase()}`).join(', ')}).` });
    return items.length;
  } finally {
    scanning.delete(gameId);
    changed();
  }
}

// ---------------------------------------------------------------------------
// Keeping it current: Ballast follows each game's code and updates the list as the game changes,
// so nobody has to scan before tagging a target.
// - Asset files (free, from git): re-listed every few minutes.
// - The catalog: when the game's commit moves, the changed files decide. Deleted files drop their
//   assets on the spot, and changes that can't touch assets (docs, tests, lockfiles) cost nothing.
//   Otherwise Claude (Sonnet) reads only the changed files against the current list and returns
//   what to add, rename or remove, at most once every assetRefreshHours (3 by default) per game.
// - A game with no catalog (or one from before this) gets a full scan once, in the background.

const MAX_ITEMS = 400;
const IRRELEVANT = /(^|\/)(node_modules|\.ballast|\.github|docs?|tests?|__tests__|spec|e2e|coverage|dist|build|Library|Temp)\/|\.(md|txt|lock|log|test\.[jt]sx?|spec\.[jt]sx?)$|(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|\.gitignore|\.gitattributes|LICENSE)$/i;
const RELEVANT = /\.(m?[jt]sx?|cs|gd|gdscript|tscn|tres|cpp|cc|hh?|hpp|lua|py|rs|go|json|ya?ml|html|glsl|wgsl|hlsl|shader|shadergraph|vert|frag|unity|prefab|asset|mat|anim|controller|fbx|obj|glb|gltf|blend|vox|png|jpe?g|webp|ktx2|tga|psd|wav|mp3|ogg|flac|umap|uasset)$/i;

function account() {
  return db.accounts.filter((a) => a.loggedIn && !(a.limitedUntil > Date.now()) && !a.authBroken && orch.utilization(a) * 100 < (db.settings.limitGuardPct || 95)).sort(pace.compareAccounts)[0] || null;
}

const DELTA_SCHEMA = {
  type: 'object',
  required: ['add', 'update', 'remove'],
  properties: {
    add: CATALOG_SCHEMA.properties.assets,
    update: { type: 'array', items: { type: 'object', required: ['name'], properties: { name: { type: 'string', description: 'The name as it is in the current list.' }, newName: { type: 'string' }, category: { type: 'string', enum: CATEGORIES.map((c) => c.id) }, refs: { type: 'array', items: { type: 'string' } }, description: { type: 'string' } } } },
    remove: { type: 'array', items: { type: 'string', description: 'Names from the current list that are no longer in the game.' } },
  },
};

// Bring the catalog up to the game's latest commit. Returns what changed, or null when nothing ran.
export async function updateCatalog(gameId, { force = false } = {}) {
  const game = orch.getGame(gameId);
  const index = load(gameId);
  const cat = index.catalog;
  if (!game || scanning.has(gameId)) return null;
  if (!cat?.commit) return 'rescan'; // no catalog, or one from before Ballast tracked commits
  const tree = await treeRef(game);
  if (!tree.commit) return null;
  const save = (patch) => { store(gameId, { ...load(gameId), catalog: { ...load(gameId).catalog, checkedAt: Date.now(), ...patch } }); };
  if (tree.commit === cat.commit) { save({}); return null; }
  const scope = game.subdir ? ['--', game.subdir] : [];
  const diff = await git.git(game.repoPath, ['diff', '--name-status', '-M', cat.commit, tree.commit, ...scope]).catch(() => null);
  if (diff == null) return 'rescan'; // the old commit is gone (history rewritten): start over
  const prefix = game.subdir ? `${game.subdir.replace(/\/+$/, '')}/` : '';
  const changes = diff.split('\n').filter(Boolean).map((l) => l.split('\t')).map(([st, a, b]) => ({ st: st[0], from: a, to: b || a }))
    .filter((c) => !IRRELEVANT.test(c.to) && RELEVANT.test(c.to));
  // Free first: renamed files carry their assets along, deleted files take theirs away.
  let items = cat.items.map((a) => ({ ...a, refs: a.refs.map((r) => changes.find((c) => c.st === 'R' && c.from === r)?.to || r) }));
  const gone = new Set(changes.filter((c) => c.st === 'D').map((c) => c.from));
  const dropped = items.filter((a) => a.refs.length && a.refs.every((r) => gone.has(r))).map((a) => a.name);
  items = items.filter((a) => !dropped.includes(a.name));
  const touched = changes.filter((c) => c.st !== 'D');
  const due = force || Date.now() - cat.at >= (db.settings.assetRefreshHours || 3) * 3600e3;
  if (!touched.length || !due) {
    // Nothing Claude needs to read (or not yet due): keep the free part, and keep the old commit when
    // changed files still wait to be read, so the next pass sees them.
    save({ items, ...(touched.length ? {} : { commit: tree.commit }) });
    if (dropped.length) changed();
    return { added: [], removed: dropped, updated: [] };
  }
  const acct = account();
  if (!acct) return null;
  scanning.add(gameId);
  changed();
  try {
    if (game.runner === 'cloud') await git.syncClone(game.repoPath, game.baseBranch);
    const cwd = game.subdir ? path.join(game.repoPath, game.subdir) : game.repoPath;
    const rel = (p) => (prefix && p.startsWith(prefix) ? p.slice(prefix.length) : p);
    const { result, stderr } = await claude.runQuick({
      account: acct,
      cwd,
      args: ['--model', db.settings.triageModel || 'sonnet', '--tools', 'Read,Glob,Grep', '--permission-mode', 'dontAsk', '--allowedTools', 'Read', 'Glob', 'Grep', '--json-schema', JSON.stringify(DELTA_SCHEMA)],
      prompt: `Keep the in-game asset list of "${game.name}" (the current folder) up to date. An art director tags reference images against it, so names are what a player or artist would say ("rain barrel", "fisherman NPC", "the wharf"), not code identifiers.

These files changed since the list was made (A added, M modified, R renamed):
${touched.slice(0, 300).map((c) => `${c.st} ${rel(c.to)}`).join('\n')}${touched.length > 300 ? `\n…and ${touched.length - 300} more` : ''}

Read the changed files (Glob, Grep and Read; read-only, never edit anything) and say what changed in the game's assets: characters, creatures, areas and rooms, props and items, vehicles, UI screens and HUD, effects, named animations, sounds and music, materials and palettes. Only report real changes:
- add: assets now in the game that the list doesn't have (name, category, refs relative to this folder, a one-line description)
- update: assets on the list whose name, files or look changed (use the current name in "name")
- remove: names on the list that the changes took out of the game
Leave out engine internals, tests and tooling. If nothing changed for the asset list, return three empty lists.

The current list (name | category | files):
${items.map((a) => `${a.name} | ${a.category} | ${a.refs.map(rel).join(', ')}`).join('\n')}`,
    });
    if (result) recordUsage({ account: acct, gameId, kind: 'assets', result });
    const out = result?.structured_output;
    if (!out) throw new Error((result?.is_error && result.result) || stderr.trim().split('\n').pop() || 'The update returned nothing.');
    const fix = (a) => ({ ...a, refs: (a.refs || []).slice(0, 4).map((r) => `${prefix}${String(r).replace(/^\.?\//, '')}`) });
    const key = (n) => String(n || '').trim().toLowerCase();
    const removed = new Set((out.remove || []).map(key));
    const updated = [];
    items = items.filter((a) => !removed.has(key(a.name))).map((a) => {
      const u = (out.update || []).find((x) => key(x.name) === key(a.name));
      if (!u) return a;
      updated.push(u.newName || a.name);
      return { ...a, name: (u.newName || a.name).trim().slice(0, 80), category: IDS.has(u.category) ? u.category : a.category, ...(u.refs?.length ? { refs: fix(u).refs } : {}), description: String(u.description ?? a.description ?? '').slice(0, 200) };
    });
    const have = new Set(items.map((a) => key(a.name)));
    const added = (out.add || []).filter((a) => a.name?.trim() && !have.has(key(a.name))).map((a) => fix({
      name: a.name.trim().slice(0, 80), category: IDS.has(a.category) ? a.category : 'other', refs: a.refs || [], description: String(a.description || '').slice(0, 200), source: 'catalog',
    }));
    items = [...items, ...added].slice(0, MAX_ITEMS);
    save({ at: Date.now(), commit: tree.commit, items, error: null });
    const allRemoved = [...dropped, ...(out.remove || [])];
    if (added.length || allRemoved.length) orch.feedPost(gameId, { kind: 'system', text: `Asset list updated from the latest code: ${[added.length && `added ${added.slice(0, 6).map((a) => a.name).join(', ')}${added.length > 6 ? ` and ${added.length - 6} more` : ''}`, allRemoved.length && `removed ${allRemoved.slice(0, 6).join(', ')}${allRemoved.length > 6 ? ` and ${allRemoved.length - 6} more` : ''}`, updated.length && `${updated.length} changed`].filter(Boolean).join('; ')}.` });
    return { added: added.map((a) => a.name), removed: allRemoved, updated };
  } finally {
    scanning.delete(gameId);
    changed();
  }
}

// One game at a time, every few minutes: the file list, then the catalog.
let ticking = false;
async function tick() {
  if (ticking || db.settings.assetAutoUpdate === false) return;
  ticking = true;
  try {
    for (const game of db.games) {
      if (!game.repoPath || (game.status && game.status !== 'active') || !fs.existsSync(game.repoPath)) continue;
      const index = load(game.id);
      const failed = index.catalog?.error || index.catalogError;
      if (failed && Date.now() - failed.at < 6 * 3600e3) continue; // back off after a failure
      try {
        const tree = await treeRef(game);
        await scanFiles(game.id, tree);
        // No catalog yet, or one made before Ballast kept it current: a full scan, once.
        const r = !load(game.id).catalog?.commit ? 'rescan' : await updateCatalog(game.id);
        if (r === 'rescan' && tree.commit && account()) await scanCatalog(game.id);
      } catch (err) {
        const cur = load(game.id);
        if (cur.catalog) store(game.id, { ...cur, catalog: { ...cur.catalog, error: { at: Date.now(), message: String(err.message).slice(0, 300) } } });
        else store(game.id, { ...cur, catalog: null, catalogError: { at: Date.now(), message: String(err.message).slice(0, 300) } });
      }
    }
  } finally { ticking = false; }
}

export function init() {
  setTimeout(tick, 60e3).unref();
  setInterval(tick, 10 * 60e3).unref();
}

// ---------------------------------------------------------------------------
// Search

export async function search(gameId, { q = '', category = '', limit = 60 } = {}) {
  const game = orch.getGame(gameId);
  if (!game) throw Object.assign(new Error('Unknown game'), { status: 400 });
  let index = load(gameId);
  if (!index.files || Date.now() - index.files.at > 3600e3) {
    await scanFiles(gameId).catch(() => {});
    index = load(gameId);
  }
  const all = [...(index.catalog?.items || []), ...(index.files?.items || [])];
  const tokens = String(q).toLowerCase().split(/\s+/).filter(Boolean);
  const matches = all.filter((a) => {
    const hay = `${a.name} ${a.refs.join(' ')} ${a.description || ''}`.toLowerCase();
    return tokens.every((t) => hay.includes(t));
  });
  const counts = Object.fromEntries(CATEGORIES.map((c) => [c.id, matches.filter((a) => a.category === c.id).length]));
  const byName = (a) => (tokens.length && tokens.every((t) => a.name.toLowerCase().includes(t)) ? 0 : 1);
  const items = matches.filter((a) => !category || a.category === category)
    .sort((a, b) => byName(a) - byName(b) || (a.source === 'catalog' ? -1 : 1) - (b.source === 'catalog' ? -1 : 1) || a.name.localeCompare(b.name))
    .slice(0, Math.min(200, Number(limit) || 60));
  return {
    items,
    counts,
    total: matches.length,
    catalog: index.catalog ? { at: index.catalog.at, checkedAt: index.catalog.checkedAt || index.catalog.at, commit: index.catalog.commit || null, count: index.catalog.items.length } : null,
    auto: db.settings.assetAutoUpdate !== false,
    files: index.files ? { at: index.files.at, count: index.files.items.length } : null,
    scanning: scanning.has(gameId),
    categories: CATEGORIES.map(({ id, label }) => ({ id, label })),
  };
}

// Ballast settings the game's own agents may change. A build that fails because of how Ballast
// builds the game (a wrong command, output folder or timeout) is something only Ballast's settings
// can fix, and the agents know the repo far better than the director does. So agents can change
// the settings that decide how Ballast builds and checks their game, and nothing else: not who
// works, what they spend, permissions, autopilot or review. Every change is logged with the old
// value and the agent's reason, posted to the feed, and can be undone from there or the Builds tab.
// Local agents use the ballast_settings tool; cloud agents write a "## Ballast settings" section
// in their report (they can't reach Ballast). Studio setting agentSettings: false turns it off.
import { db, save, uid } from './store.mjs';
import { changed } from './bus.mjs';
import * as orch from './orchestrator.mjs';

const str = (max) => (v) => {
  const s = String(v ?? '').trim();
  if (s.length > max) throw new Error(`too long (at most ${max} characters)`);
  if (/[\r\n]/.test(s)) throw new Error('must be one line');
  return s;
};
const relPath = (v) => {
  const s = str(300)(v).replace(/\\/g, '/');
  if (/^([a-z]:|\/)/i.test(s) || s.split('/').includes('..')) throw new Error('must be a folder inside the repo (a relative path, no "..")');
  return s;
};
const minutes = (v) => {
  const n = Math.round(Number(v));
  if (!(n >= 1 && n <= 600)) throw new Error('must be a number of minutes from 1 to 600');
  return n;
};

export const FIELDS = {
  'build.command': { label: 'build command', what: 'what Ballast runs from the repo root to build the game', get: (g) => g.build?.command || '', clean: str(1000), patch: (v) => ({ build: { command: v } }) },
  'build.outputPath': { label: 'build output folder', what: 'the folder, relative to the repo root, that the build leaves the playable game in', get: (g) => g.build?.outputPath || '', clean: relPath, patch: (v) => ({ build: { outputPath: v } }) },
  'build.timeoutMin': { label: 'build timeout', what: 'minutes before Ballast stops a build', get: (g) => g.build?.timeoutMin ?? 120, clean: minutes, patch: (v) => ({ build: { timeoutMin: v } }) },
  checkCommand: { label: 'check command', what: 'what agents run before handing work in (empty for none)', get: (g) => g.checkCommand || '', clean: str(500), patch: (v) => ({ checkCommand: v }) },
};

export const enabled = () => db.settings.agentSettings !== false;

// For agents: the current values and how to change them.
export function describe(game, { cloud = game.runner === 'cloud' } = {}) {
  const lines = Object.entries(FIELDS).map(([k, f]) => `- ${k}: ${JSON.stringify(f.get(game))} (${f.what})`);
  const where = game.runner === 'cloud'
    ? `Ballast builds on the director's ${process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'Mac' : 'Linux'} PC, in its own clone of the repo after \`git pull\` of \`${game.baseBranch}\`${game.subdir ? `, from the \`${game.subdir}/\` folder` : ''}. Only what's merged there is built, and the command runs in that machine's shell, so it must work there with nothing installed by hand.`
    : `Ballast builds on the director's ${process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'Mac' : 'Linux'} PC from the repo root, in its shell.`;
  const how = cloud
    ? 'To change one, add a `## Ballast settings` section to your report, one `key: value` line per change and a `Why:` line, e.g.\n  ## Ballast settings\n  build.command: npm ci && npm run build\n  build.outputPath: dist\n  Why: the old command skipped installing packages, and the game builds into dist/.\nBallast applies it when your report lands, before the next build.'
    : 'To change one, call the ballast_settings tool with `set` (key: value) and `why`.';
  return `## Ballast's settings for this game
${lines.join('\n')}
${where}
${enabled() ? `If a build or check fails because of these settings rather than the code, fix the settings yourself. ${how} Change them only when the setting is the cause; the director sees every change and can undo it.` : 'Agents can\'t change these right now (the director turned it off): say exactly what should change in your report.'}`;
}

// Changes from an agent. Returns { applied: [...], errors: [...] }.
export function apply(game, agent, set, why = '', { source = 'tool' } = {}) {
  if (!enabled()) return { applied: [], errors: ['The director has turned off settings changes by agents. Say what should change in your report instead.'] };
  const applied = [];
  const errors = [];
  for (const [key, raw] of Object.entries(set || {})) {
    const f = FIELDS[key];
    if (!f) { errors.push(`${key}: not a setting agents can change (only ${Object.keys(FIELDS).join(', ')})`); continue; }
    let value;
    try { value = f.clean(raw); } catch (err) { errors.push(`${key}: ${err.message}`); continue; }
    const from = f.get(game);
    if (String(from) === String(value)) continue;
    orch.updateGame(game.id, f.patch(value));
    applied.push({ id: uid('sc'), at: Date.now(), key, from, to: value, by: agent?.name || 'an agent', agentId: agent?.id || null, why: String(why || '').trim().slice(0, 600), source });
  }
  if (applied.length) {
    game.settingsLog = [...(game.settingsLog || []), ...applied].slice(-50);
    orch.feedPost(game.id, {
      kind: 'system',
      from: agent?.name,
      agentId: agent?.id,
      settingsChangeIds: applied.map((c) => c.id),
      text: `${agent?.name || 'An agent'} changed Ballast's settings for this game:\n${applied.map((c) => `- ${FIELDS[c.key].label}: \`${c.from === '' ? '(empty)' : c.from}\` → \`${c.to === '' ? '(empty)' : c.to}\``).join('\n')}${applied[0].why ? `\nWhy: ${applied[0].why}` : ''}\nUndo it here or on the Builds tab if that's wrong.`,
    });
    save();
    changed();
  }
  return { applied, errors };
}

// The director undoes an agent's change: the old value comes back, and the agent is told.
export function undo(gameId, changeId) {
  const game = orch.getGame(gameId);
  if (!game) throw Object.assign(new Error('Unknown game'), { status: 400 });
  const c = (game.settingsLog || []).find((x) => x.id === changeId);
  if (!c) throw Object.assign(new Error('That change is gone.'), { status: 400 });
  if (c.undoneAt) return game;
  const f = FIELDS[c.key];
  if (String(f.get(game)) !== String(c.to)) throw Object.assign(new Error(`The ${f.label} has changed again since; set it on the Builds tab or game settings instead.`), { status: 400 });
  orch.updateGame(game.id, f.patch(c.from));
  c.undoneAt = Date.now();
  orch.feedPost(game.id, { kind: 'system', text: `Undid ${c.by}'s change: the ${f.label} is back to \`${c.from === '' ? '(empty)' : c.from}\`.` });
  if (c.agentId && orch.getAgent(c.agentId)) {
    orch.postNote(game.id, { target: c.agentId, source: 'settings', text: `The director undid your change to Ballast's ${f.label} (back to ${JSON.stringify(c.from)} from ${JSON.stringify(c.to)}). Don't set it again unless they ask; if the build still needs it, say why in your report.` });
  }
  save();
  changed();
  return game;
}

// Cloud reports: "## Ballast settings" with "key: value" lines and an optional "Why:" line.
export function fromReport(body) {
  const section = String(body || '').match(/^##\s*Ballast settings\s*\n([\s\S]*?)(?=\n##\s|(?![\s\S]))/im)?.[1];
  if (!section) return null;
  const set = {};
  let why = '';
  for (const line of section.split('\n')) {
    const m = line.replace(/^\s*[-*]\s*/, '').match(/^\s*`?([\w.]+)`?\s*:\s*(.*?)\s*$/);
    if (!m) continue;
    const value = m[2].replace(/^`(.*)`$/, '$1');
    if (m[1].toLowerCase() === 'why') why = value;
    else set[m[1]] = value;
  }
  return Object.keys(set).length ? { set, why } : null;
}

// The director's workbench: the places a director plays, notes and iterates on one thing at a time.
// - Gyms: a test scene for one system (a section), loaded straight into it, with its tuning numbers as
//   live controls, readouts and a quick reset. Ballast writes the ticket that builds it, learns from the
//   agent's report how to open it, and notes written while playing it go to that system's section.
// - Art subjects: a character, level, prop or effect developed in iteration rounds. Each round is a
//   ticket carrying the brief, the references and the director's notes on the last round; its captures
//   come back to the subject, and the director gives notes for the next round or approves it.
import { db, save, uid } from './store.mjs';
import { bus, changed } from './bus.mjs';
import * as orch from './orchestrator.mjs';
import * as jungledocs from './jungledocs.mjs';
import * as gddtree from './gddtree.mjs';
import * as lookdev from './lookdev.mjs';

const must = (v, msg, status = 400) => { if (!v) throw Object.assign(new Error(msg), { status }); return v; };
const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n)}…` : s; };
const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'gym';
const sectionOf = (game, id) => game.roadmap?.features?.find((f) => f.id === id) || null;
const LEVELS = ['Greybox', 'Functional', 'Polished', 'Ship'];
export const SUBJECT_KINDS = ['character', 'creature', 'level', 'environment', 'prop', 'ui', 'vfx', 'other'];
function post(game, text) { orch.feedPost(game.id, { kind: 'system', from: 'Workbench', text }); }

// ---------------------------------------------------------------------------
// Gyms

export function requestGym(gameId, { sectionId, ask = '', gymId = null } = {}) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  const gyms = (game.gyms ||= []);
  const existing = gymId && gyms.find((g) => g.id === gymId);
  const node = must(gddtree.nodeOf(game, existing?.subId || existing?.sectionId || sectionId), 'Pick a section for the gym.');
  const f = node.section;
  const part = node.sub || f; // a gym for a subsection (Hunger), or for the whole section
  ask = String(ask || '').trim().slice(0, 3000);
  const gym = existing || { id: uid('gym'), sectionId: f.id, subId: node.sub?.id || null, name: node.sub ? `${f.name} › ${node.sub.name}` : f.name, slug: slug(part.key || part.name), createdAt: Date.now(), asks: [] };
  const web = !!(game.build?.outputPath || '').match(/dist|build|out|public/i) || /vite|npm/.test(game.build?.command || '');
  if (!existing) gyms.push(gym);
  if (ask) gym.asks.push({ at: Date.now(), text: ask });
  const gate = f.gate ?? -1;
  const jungle = jungledocs.isJungle(game);
  const detail = existing
    ? `Change the gym for ${f.name} (opened with: ${gym.open || 'see its first report'}). The director asks:\n${ask || '(see the earlier asks below)'}\n\nKeep it loading straight into the system, with its live controls and readouts. End your report with one line: GYM: <how to open it now>.`
    : `Build a gym for "${gym.name}": a small test scene that loads straight into this one system, so the director can play it in isolation and refine it.
- It opens directly${web ? `, from any build: it is a page in the build, gyms/${gym.slug}.html (or a query like index.html?gym=${gym.slug})` : ': a URL query like ?gym=' + gym.slug + ', a dev-menu entry, or one command'}. No menus, no campaign, no waiting.
- It holds only what the system needs to be exercised, plus the director's asks below.
- The system's tuning numbers are live controls in an in-game panel (sliders, toggles, presets), with a reset to the game's real values.
- Readouts show what the system is doing (values, states, timers), so a change can be judged by playing.
- One action resets the gym. It never changes the real game's balance, saves or content.
- It lives in the game's own code (for example a gyms/ folder) and builds with the game, so later work keeps it running.${jungle ? '\n- This is a Jungle Engine game: build it the engine\'s way (its scene, room and Game Pack conventions; see the engine docs).' : ''}

The system, from the GDD: ${clip(part.summary, 600)}${part.gdd ? ` (GDD: ${part.gdd})` : ''}
Its gate is ${gate < 0 ? 'on hold' : `L${gate} ${LEVELS[gate]}`}; what that means here: ${clip(f.levels?.[Math.max(0, gate)]?.done, 500)}
${ask ? `\nThe director's asks for this gym:\n${ask}\n` : ''}
End your report with one line: GYM: <how to open it>${web ? `: its path inside the build, e.g. gyms/${gym.slug}.html` : ', a URL or path the director can open, or the exact steps'}.`;
  const t = orch.addTask(game.id, { title: `[gameplay] Gym: ${gym.name}${existing ? ' (changes)' : ''}`, detail, createdBy: orch.directorName(), featureId: f.id, level: Math.max(0, gate) });
  Object.assign(t, { gymId: gym.id, ...(node.sub ? { subId: node.sub.id } : {}), priority: Math.max(t.priority ?? 1, 2) });
  Object.assign(gym, { status: 'building', taskId: t.id, taskNum: t.num, error: null });
  save(); changed();
  post(game, `${existing ? 'Changes to the' : 'A'} gym for ${f.name} are on the board as #${t.num}.`);
  return gym;
}

export function gymNote(gameId, gymId, text) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  const gym = must((game.gyms || []).find((g) => g.id === gymId), 'Unknown gym');
  text = must(String(text || '').trim(), 'Write the note first.');
  gym.notes = (gym.notes || 0) + 1;
  gym.lastNoteAt = Date.now();
  save();
  orch.postNote(game.id, { text: `[Playing the ${gym.name} gym] ${text}`, sectionId: gym.sectionId });
  return { ok: true };
}

export function removeGym(gameId, gymId) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  game.gyms = (game.gyms || []).filter((g) => g.id !== gymId);
  save(); changed();
  return { ok: true };
}

// A gym's ticket finished: its report says how to open it.
// A gym that is a page inside the build (gyms/hunger.html, index.html?gym=hunger): every web build links it.
export function gymPage(line) {
  const m = String(line || '').match(/(?:^|\s|`)\/?((?:[\w.-]+\/)*[\w.-]+\.html?(?:\?[^\s`]*)?|\?gym=[^\s`]+)/);
  return m && !/^https?:/i.test(m[1]) ? m[1] : null;
}
function settleGyms(game) {
  let moved = false;
  for (const gym of game.gyms || []) {
    if (gym.status !== 'building') continue;
    const t = db.tasks.find((x) => x.id === gym.taskId);
    if (!t) { gym.status = 'failed'; gym.error = 'Its ticket was deleted.'; moved = true; continue; }
    if (t.status === 'blocked') { if (gym.error !== t.blockReason) { gym.error = clip(t.blockReason, 300); moved = true; } continue; }
    if (t.status !== 'done') continue;
    if (t.cancelled) { gym.status = 'failed'; gym.error = 'Its ticket was cancelled.'; moved = true; continue; }
    const line = String(t.summary || '').match(/^\s*GYM:\s*(.+)$/im)?.[1]?.trim();
    Object.assign(gym, { status: 'ready', readyAt: t.doneAt || Date.now(), open: line || `See the report on #${t.num}`, url: line?.match(/https?:\/\/\S+/)?.[0] || null, page: gymPage(line), pr: t.pr || null, error: null });
    post(game, `The ${gym.name} gym is ready${line ? `: ${line}` : ` (#${t.num})`}. Play it and write notes from the Sections tab; they go to ${gym.name}.`);
    moved = true;
  }
  return moved;
}

// ---------------------------------------------------------------------------
// Art subjects

export function saveSubject(gameId, body = {}) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  const list = (game.subjects ||= []);
  const name = must(String(body.name || '').trim(), 'Name the subject.').slice(0, 80);
  const fields = {
    name, kind: SUBJECT_KINDS.includes(body.kind) ? body.kind : 'other',
    sectionId: sectionOf(game, body.sectionId) ? body.sectionId : null,
    brief: String(body.brief || '').trim().slice(0, 4000),
    refs: (body.refs || []).filter((id) => (db.targets || []).some((x) => x.id === id && x.gameId === game.id)).slice(0, 12),
    links: String(body.links || '').trim().slice(0, 2000),
  };
  const s = body.id && list.find((x) => x.id === body.id);
  if (s) Object.assign(s, fields);
  else list.push({ id: uid('subj'), status: 'active', rounds: [], createdAt: Date.now(), ...fields });
  save(); changed();
  return s || list.at(-1);
}

// A round: the brief, the references with what to take from each, the look bible (added when the
// ticket is claimed), the director's notes so far, and the critic's fix list on an automatic round.
// `variants` asks for three takes along one axis for the director to pick from.
export function startRound(gameId, subjectId, { notes = '', variants = '', auto = null } = {}) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  const s = must((game.subjects || []).find((x) => x.id === subjectId), 'Unknown subject');
  notes = String(notes || '').trim().slice(0, 4000);
  variants = String(variants || '').trim().slice(0, 200);
  const last = s.rounds.at(-1);
  const lastTask = last && db.tasks.find((t) => t.id === last.taskId);
  must(!lastTask || ['done', 'blocked'].includes(lastTask.status), `Round ${last?.n} (#${lastTask?.num}) is still being made; give notes when it's done.`);
  if (last && notes) last.notes = notes;
  const n = (last?.n || 0) + 1;
  const f = s.sectionId && sectionOf(game, s.sectionId);
  const local = game.runner !== 'cloud';
  // The subject's own references first, then the game's look-wide ones (look, palette, lighting, avoid).
  const all = lookdev.usable(game);
  const refs = [...all.filter((r) => s.refs.includes(r.id)), ...all.filter((r) => !s.refs.includes(r.id) && ['look', 'palette', 'lighting', 'avoid'].includes(r.role))].slice(0, 12);
  const said = (r) => [r.notes && `Director: ${r.notes}`, r.picked && `Picked variant ${r.picked.key} (${r.picked.text})`].filter(Boolean).join('. ');
  const history = s.rounds.filter((r) => said(r)).slice(-8).map((r) => `- Round ${r.n}${r.num ? ` (#${r.num})` : ''}: ${said(r)}`).join('\n');
  const kit = game.look?.kit?.status === 'ready' ? game.look.kit : null;
  const bible = lookdev.bibleOf(game);
  const shot = { character: 'front, three-quarter and side, plus one in the game at play distance', creature: 'front, three-quarter and side, plus one in the game at play distance', level: 'the same 4-6 camera positions every round (an overview, the start, key spaces), plus a short fly-through if motion matters', environment: 'the same 4-6 camera positions every round', prop: 'front and three-quarter, plus one in place in the game', ui: 'each screen or state it appears in', vfx: 'a short clip of the effect in the game, plus stills of its key frames', other: 'the views that show it best' }[s.kind];
  const detail = `Art iteration, round ${n}, on ${s.kind === 'other' ? '' : `the ${s.kind} `}"${s.name}".${f ? ` Section: ${f.name} (gate ${f.gate < 0 ? 'hold' : `L${f.gate}`}).` : ''}

Brief: ${s.brief || '(none beyond the name)'}
${refs.length ? `\nReferences. Open every one before you start (${local ? 'Read the file' : 'reference_targets, or the ballast/targets branch'}) and take only what its role says (an "avoid" reference shows what this must NOT look like):\n${refs.map((r) => lookdev.refLine(r, local)).join('\n')}${refs.some((r) => r.notes) ? `\nThe director on the references: ${[...new Set(refs.map((r) => r.notes).filter(Boolean))].map((x) => clip(x, 300)).join(' / ')}` : ''}` : ''}${s.links ? `\nOther references: ${s.links}` : ''}
${bible ? `\nThe look bible (v${game.look.versions.at(-1).v}) comes with this ticket when you claim it${local ? ` and is at ${lookdev.bibleFile(game)}` : ''}: follow its palette, light rig, materials and pixel rules exactly.` : ''}
${n === 1 ? '\nThis is the first round: make a version that sets the direction, and say what you chose and why.' : `\nThe director's notes so far, newest last:\n${history || '(no notes yet)'}\n${lastTask?.summary ? `\nWhat round ${n - 1} changed: ${clip(lastTask.summary, 600)}` : ''}\nChange what the notes ask; keep what they didn't mention.`}${auto ? `\n\nThe look critic compared round ${n - 1} with the references and it is not on the look yet (score ${auto.score}/10). Fix these, in order:\n${auto.deltas.map((d) => `- ${d}`).join('\n')}${auto.keep?.length ? `\nKeep (already on the look): ${auto.keep.map((k) => k.replace(/[.;]\s*$/, '')).join('; ')}` : ''}` : ''}

${kit ? `Render it in the look kit's look-development scene (${kit.open || 'see the kit ticket'})${kit.page ? `, e.g. ${kit.page.includes('?') ? kit.page : `${kit.page}?subject=${slug(s.name)}`}` : ''}, with the kit's palette, materials, lights and post, never your own. ` : ''}Capture it the same way every round so rounds compare side by side: ${shot}. Name captures ${slug(s.name)}-r${n}-<view> and attach them to this ticket.
Before you report: make a side-by-side sheet of your main capture next to the closest reference (${kit?.sbs ? `with ${kit.sbs}` : 'same height, one image'}), named ${slug(s.name)}-r${n}-sbs, attach it, and list the three biggest differences left; fix what you can this round.${kit?.check ? ` Run the look check (${kit.check}) on each capture and put the numbers in your report as LOOKCHECK: ….` : ''}${variants ? `

Make three variants that differ ONLY along this axis: ${variants}. Keep everything else identical. Capture each the same way, named ${slug(s.name)}-r${n}-vA-<view>, -vB-, -vC-, and put one line per variant in your report: VARIANT A: <what it is, with numbers and hexes>. The director will pick one; it becomes a rule in the look bible.` : ''}
Report what you changed this round.`;
  const t = orch.addTask(game.id, { title: `[art] ${s.name}: iteration ${n}${variants ? ' (variants)' : auto ? ' (critic fixes)' : ''}`, detail, createdBy: auto ? 'Look critic' : orch.directorName(), ...(f ? { featureId: f.id, level: Math.max(0, f.gate ?? 0) } : {}) });
  Object.assign(t, { subjectId: s.id, round: n, priority: Math.max(t.priority ?? 1, 2) });
  s.rounds.push({ n, taskId: t.id, num: t.num, at: Date.now(), ...(variants ? { variants } : {}), ...(auto ? { auto: true } : {}) });
  s.status = 'active';
  save(); changed();
  bus.emit('settle-sweep'); // notes on the last round are its review (settle.mjs)
  post(game, `${s.name}: ${auto ? `the look critic sent round ${n - 1} back (${auto.score}/10); ` : ''}round ${n}${variants ? ` (three variants along ${variants})` : ''} is on the board as #${t.num}.`);
  return s;
}

// The director picks a variant: it carries into the next round, and becomes a rule in the look bible.
export function pickVariant(gameId, subjectId, { round, key } = {}) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  const s = must((game.subjects || []).find((x) => x.id === subjectId), 'Unknown subject');
  const r = must(s.rounds.find((x) => x.n === Number(round)), 'Unknown round');
  const t = must(db.tasks.find((x) => x.id === r.taskId), 'That round has no ticket.');
  const v = must(lookdev.variantsOf(t).find((x) => x.key === String(key).toUpperCase()), 'That variant isn\'t in the report.');
  r.picked = { key: v.key, text: v.text, at: Date.now() };
  save(); changed();
  bus.emit('settle-sweep');
  if (lookdev.bibleOf(game)) {
    try { lookdev.draft(game.id, { kind: 'pick', autoAccept: true, by: `${orch.directorName()} (pick)`, note: `On ${s.kind} "${s.name}", round ${r.n} tried three variants along "${r.variants || 'one axis'}". The director picked ${v.key}: ${v.text}. ${lookdev.variantsOf(t).filter((x) => x.key !== v.key).map((x) => `Not ${x.key}: ${x.text}.`).join(' ')} Write the choice into the bible as a rule (and its opposite into don'ts where it's general), not only for this subject.` }); } catch (err) { post(game, `Couldn't write the pick into the look bible: ${err.message}`); }
  }
  post(game, `${s.name}: you picked variant ${v.key} (${v.text}).`);
  return s;
}

// The critic looks at each finished round before the director does. A round that misses the look gets
// a fix round on its own, up to lookdev.MAX_CRITIC_ROUNDS in a row; then it's the director's call.
const judging = new Set();
function settleRounds(game) {
  if (game.look?.critic === false || !lookdev.usable(game).some((r) => lookdev.READABLE.test(r.file))) return false;
  let moved = false;
  for (const s of game.subjects || []) {
    const r = s.rounds.at(-1);
    if (!r || r.critique || r.variants || judging.has(r.taskId) || s.status !== 'active') continue;
    const t = db.tasks.find((x) => x.id === r.taskId);
    if (t?.status !== 'done' || !lookdev.capturesOf(t).length) continue;
    // Rounds finished before the critic existed aren't judged after the fact.
    if (t.doneAt && game.look?.criticSince && t.doneAt < game.look.criticSince) continue;
    judge(game, s, r, t);
    moved = true;
  }
  return moved;
}
function judge(game, s, r, t) {
  judging.add(r.taskId);
  r.critique = { status: 'judging', at: Date.now() };
  lookdev.critique(game, s, r, t).then((c) => {
    r.critique = { ...c, status: 'done', at: Date.now() };
    const streak = (() => { let k = 0; for (let i = s.rounds.length - 1; i >= 0 && s.rounds[i].auto; i--) k++; return k; })();
    if (!c.pass && streak < lookdev.MAX_CRITIC_ROUNDS && s.status === 'active' && s.rounds.at(-1) === r && !r.variants) startRound(game.id, s.id, { auto: { score: c.score, deltas: c.deltas, keep: c.keep } });
    else post(game, `${s.name}: round ${r.n} is ready for your eye. The look critic gives it ${c.score}/10${c.pass ? '' : ` after ${streak} fix round${streak === 1 ? '' : 's'}; what it still sees: ${clip(c.deltas.slice(0, 2).join(' '), 300)}`}.`);
  }).catch((err) => { r.critique = { status: 'error', error: clip(err.message, 300), at: Date.now() }; })
    .finally(() => { judging.delete(r.taskId); save(); changed(); });
}
// "Ask the critic": the latest round, whenever it finished. It sends a fix round only if the subject
// has had fewer than the limit in a row.
export function recritique(gameId, subjectId) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  const s = must((game.subjects || []).find((x) => x.id === subjectId), 'Unknown subject');
  const r = must(s.rounds.at(-1), 'No rounds yet.');
  const t = must(db.tasks.find((x) => x.id === r.taskId && x.status === 'done'), 'The latest round isn\'t done yet.');
  must(lookdev.capturesOf(t).length, 'That round has no image captures to judge.');
  must(!judging.has(r.taskId), 'The critic is looking at it now.');
  judge(game, s, r, t);
  save(); changed();
  return s;
}

export function updateSubject(gameId, subjectId, body = {}) {
  const game = must(orch.getGame(gameId), 'Unknown game');
  const s = must((game.subjects || []).find((x) => x.id === subjectId), 'Unknown subject');
  if (body.remove) { game.subjects = game.subjects.filter((x) => x.id !== subjectId); save(); changed(); return { ok: true }; }
  if (body.notes !== undefined && s.rounds.at(-1)) s.rounds.at(-1).notes = String(body.notes).trim().slice(0, 4000);
  if (body.status && ['active', 'approved', 'paused'].includes(body.status)) {
    s.status = body.status;
    if (body.status === 'approved') { const r = s.rounds.at(-1); if (r) r.approved = true; post(game, `${s.name} approved at round ${r?.n || 0}.`); }
  }
  save(); changed();
  bus.emit('settle-sweep'); // approving the subject approves its round (settle.mjs)
  return s;
}

// ---------------------------------------------------------------------------

// Director-requested gym and art-round tickets go ahead whatever the gates or focuses say.
export const directorWork = (t) => !!(t.gymId || t.subjectId);

export function init() {
  setInterval(() => {
    let moved = false;
    for (const game of db.games) moved = settleGyms(game) || moved;
    for (const game of db.games) moved = settleRounds(game) || moved;
    if (moved) { save(); changed(); }
  }, 30e3).unref();
}

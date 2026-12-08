// Keeping "Waiting for you" honest. When work completes, the reviews and questions it settles or
// makes out of date close themselves, each with the reason, and each can be put back.
// - Art subjects: a newer round that comes back replaces the earlier rounds still waiting for a look;
//   notes for the next round, or a picked variant, are the review of that round; approving a subject
//   approves its latest round.
// - Pipeline: judging a cycle reviews the cycle's merged tickets that were still waiting.
// - Everything else: after tickets finish (and after a verdict or a Direct-tab change), Claude reads
//   what just finished against the game's open reviews and questions, and closes only those it plainly
//   replaces or settles. A change still waiting to merge is never closed this way, and when unsure the
//   item stays.
import { db, save } from './store.mjs';
import { bus, changed } from './bus.mjs';
import * as orch from './orchestrator.mjs';
import * as claude from './claude.mjs';
import * as pace from './pace.mjs';
import { recordUsage } from './usage.mjs';

const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n)}…` : s; };
const bare = (t) => String(t?.title || '').replace(/^\s*\[[^\]]+\]\s*/, '');
const must = (v, msg, status = 400) => { if (!v) throw Object.assign(new Error(msg), { status }); return v; };
const post = (gameId, text) => orch.feedPost(gameId, { kind: 'system', from: 'Ballast', text });

// Closes a pending review. `state` is 'superseded' (newer work replaced it) or 'settled' (you already
// gave your view elsewhere). An unmerged change that's superseded is left unmerged: what replaced it
// is the version that counts. One that's only settled stays waiting (closing it would drop it).
function closeReview(t, { state, why, by }) {
  if (t.review?.state !== 'pending') return false;
  const unmerged = t.status === 'review';
  if (unmerged && state !== 'superseded') return false; // settling it would drop a change nothing replaced
  t.review = { ...t.review, state, at: Date.now(), why: clip(why, 300), by: clip(by, 120), ...(unmerged ? { unmerged: true } : {}) };
  if (unmerged) { t.status = 'done'; t.doneAt ||= Date.now(); }
  return true;
}

// Put a closed review back in "Waiting for you".
export function putBack(taskId) {
  const t = must(db.tasks.find((x) => x.id === taskId), 'Unknown task');
  must(['superseded', 'settled'].includes(t.review?.state), 'That review wasn\'t closed by Ballast.');
  const { unmerged } = t.review;
  t.review = { state: 'pending', since: t.review.since || Date.now(), ...(t.review.gated ? { gated: true } : {}), ...(t.review.earlier ? { earlier: true } : {}), keep: true };
  if (unmerged) t.status = 'review';
  save(); changed();
  return t;
}

// ---------------------------------------------------------------------------
// Rules that need no judgement

// Art subjects. Round k's review closes once a later round has come back, once you gave notes on it
// (that's how round k+1 started), or once you picked one of its variants. Approving the subject
// approves the round it was approved at.
function subjects(game, out) {
  for (const s of game.subjects || []) {
    const rounds = s.rounds || [];
    const task = (r) => r && db.tasks.find((x) => x.id === r.taskId);
    let latestBack = -1;
    rounds.forEach((r, i) => { const t = task(r); if (t && ['done', 'review'].includes(t.status) && !t.cancelled) latestBack = i; });
    rounds.forEach((r, i) => {
      const t = task(r);
      if (t?.review?.state !== 'pending' || t.review.keep) return;
      const newer = i < latestBack ? rounds[latestBack] : null;
      if (s.status === 'approved' && r.approved) { out.approve.push({ t, subject: s.name, round: r.n }); return; }
      if (newer) { if (closeReview(t, { state: 'superseded', why: `Round ${newer.n} (#${newer.num}) of ${s.name} replaced it.`, by: `${s.name} round ${newer.n}` })) out.closed.push({ t, group: s.name }); return; }
      const said = r.picked ? `You picked variant ${r.picked.key} on this round.` : r.notes && rounds[i + 1] ? `You gave your notes on this round when you started round ${rounds[i + 1].n}.` : '';
      if (said && closeReview(t, { state: 'settled', why: said, by: `${s.name} round ${r.n}` })) out.closed.push({ t, group: s.name });
    });
  }
}

// Pipeline goals: a judged cycle is your review of its tickets. Only merged tickets that finished
// before you judged it (you played them); anything waiting to merge, or later, stays.
function cycles(game, out) {
  const VERDICT = { hit: 'Hit', settle: 'Stopping point', iterate: 'Iterate' };
  const goals = Object.values(game.pipeline?.tracks || {}).flatMap((tr) => [...(Array.isArray(tr.goals) ? tr.goals : tr.goal ? [tr.goal] : []), ...(tr.done || [])]).filter(Boolean);
  for (const goal of goals) {
    for (const c of goal.cycles || []) {
      if (c.status !== 'judged' || !c.judgedAt) continue;
      for (const t of db.tasks.filter((x) => x.gameId === game.id && x.goalId === goal.id && x.cycle === c.n && x.review?.state === 'pending' && !x.review.keep && x.status === 'done' && (x.doneAt || 0) <= c.judgedAt)) {
        if (closeReview(t, { state: 'settled', why: `You judged cycle ${c.n} of "${clip(goal.title, 70)}": ${VERDICT[c.verdict] || c.verdict}${c.verdictNotes ? `, with notes` : ''}.`, by: `cycle ${c.n} verdict` })) out.closed.push({ t, group: `"${clip(goal.title, 60)}" cycle ${c.n}` });
      }
    }
  }
}

let review = null; // review.mjs, loaded on first use (it imports the orchestrator too)
export async function sweep(gameId = null) {
  let any = false;
  for (const game of db.games.filter((g) => !gameId || g.id === gameId)) {
    const out = { closed: [], approve: [] };
    subjects(game, out);
    cycles(game, out);
    if (out.approve.length) {
      review ||= await import('./review.mjs');
      for (const a of out.approve) {
        await review.approve(a.t.id).catch((err) => post(game.id, `Couldn't approve #${a.t.num}: ${err.message}`));
        out.closed.push({ t: a.t, group: a.subject, approved: true });
      }
    }
    if (!out.closed.length) continue;
    any = true;
    const groups = new Map();
    for (const c of out.closed) groups.set(c.group, [...(groups.get(c.group) || []), c]);
    post(game.id, `Closed ${out.closed.length} item${out.closed.length > 1 ? 's' : ''} waiting for you that newer work or your own notes already settled:\n${[...groups].map(([g, list]) => {
      const byWhy = new Map();
      for (const c of list) { const why = c.approved ? 'approved along with the subject.' : c.t.review.why; byWhy.set(why, [...(byWhy.get(why) || []), `#${c.t.num}`]); }
      return `- ${g}: ${[...byWhy].map(([why, nums]) => `${nums.join(', ')}: ${why}`).join(' ')}`;
    }).join('\n')}\nPut any back from its department's "Recently finished" list.`);
  }
  if (any) { save(); changed(); }
}

// ---------------------------------------------------------------------------
// The judged check: what just finished, against the game's open reviews and questions

const SCHEMA = {
  type: 'object',
  required: ['close'],
  properties: {
    close: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'why'],
        properties: {
          id: { type: 'string', description: 'The id of an open review or question below that the finished work replaces or settles.' },
          why: { type: 'string', description: 'One short plain sentence for the director: what replaced or settled it, naming the finished ticket (#number) or note.' },
        },
      },
    },
  },
};

const pending = new Map(); // gameId -> { items: [], first, timer }
const running = new Set();
const WAIT = 90e3; // let a burst of finishes land together
const MAX_WAIT = 10 * 60e3;

// Something finished: a ticket ({ taskId }), or other work described in words ({ label, text }).
// `questions: false` when the director's own words already went through the Inbox's check.
export function afterWork(gameId, item) {
  if (db.settings.settleOnDone === false || !gameId) return;
  const p = pending.get(gameId) || { items: [], first: Date.now(), timer: null };
  p.items.push({ ...item, at: Date.now() });
  pending.set(gameId, p);
  clearTimeout(p.timer);
  p.timer = setTimeout(() => flush(gameId), Math.max(0, Math.min(WAIT, p.first + MAX_WAIT - Date.now())));
  p.timer.unref?.();
}

function account() {
  return db.accounts.filter((a) => a.loggedIn && !(a.limitedUntil > Date.now()) && !a.authBroken && orch.utilization(a) * 100 < (db.settings.limitGuardPct || 95)).sort(pace.compareAccounts)[0] || null;
}

async function flush(gameId) {
  if (running.has(gameId)) { const p = pending.get(gameId); if (p) { clearTimeout(p.timer); p.timer = setTimeout(() => flush(gameId), 30e3); p.timer.unref?.(); } return; }
  const p = pending.get(gameId);
  pending.delete(gameId);
  if (!p?.items.length) return;
  running.add(gameId);
  try { await sweep(gameId); await judge(gameId, p.items); } catch (err) { console.error('settle after work:', err.message); } finally { running.delete(gameId); }
}

async function judge(gameId, items) {
  const game = orch.getGame(gameId);
  if (!game) return [];
  const finished = items.map((i) => i.taskId && db.tasks.find((t) => t.id === i.taskId)).filter((t) => t && ['done', 'review'].includes(t.status) && !t.cancelled);
  const words = items.filter((i) => !i.taskId && i.text);
  if (!finished.length && !words.length) return [];
  const doneIds = new Set(finished.map((t) => t.id));
  const until = Math.max(...finished.map((t) => t.doneAt || 0), ...words.map((w) => w.at));
  const wantQuestions = finished.length > 0 || words.some((w) => w.questions !== false);
  // Only what was already waiting when the work finished. Unmerged changes, art rounds (their own rule
  // above) and anything you put back by hand are left alone.
  const reviews = db.tasks.filter((t) => t.gameId === gameId && t.review?.state === 'pending' && !t.review.keep && t.status === 'done' && !t.subjectId && !doneIds.has(t.id) && (t.doneAt || 0) < until)
    .sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0)).slice(0, 30);
  const questions = wantQuestions ? db.inbox.filter((q) => q.status === 'open' && !q.keep && q.gameId === gameId && q.source !== 'dropped-note' && q.createdAt < until).slice(-30) : [];
  if (!reviews.length && !questions.length) return [];
  const acct = account();
  if (!acct) return [];

  const prompt = `In the game "${game.name}", AI agents do the work and the director reviews it. Some work just finished. Find which items still waiting for the director it makes pointless, so they can be closed instead of piling up.

What just finished:
${[
    ...finished.slice(0, 10).map((t) => `--- Ticket #${t.num}: ${t.title}\nReport: ${clip(t.summary, 1400) || '(none)'}`),
    ...words.slice(0, 4).map((w) => `--- ${w.label}\n${clip(w.text, 2500)}`),
  ].join('\n')}

Still waiting for the director:
${[
    ...reviews.map((t) => `--- id ${t.id}: REVIEW of ticket #${t.num} (finished ${new Date(t.doneAt || 0).toLocaleString()}): ${t.title}\nWhat it did: ${clip(t.summary, 500) || '(no report)'}`),
    ...questions.map((q) => `--- id ${q.id}: QUESTION from ${q.agentName}${q.taskNum ? ` on #${q.taskNum}` : ''} (asked ${new Date(q.createdAt).toLocaleString()}): ${clip(q.question, 400)}${q.context ? `\nContext: ${clip(q.context, 400)}` : ''}${q.assumption ? `\nThe agent went with: ${clip(q.assumption, 200)}` : ''}`),
  ].join('\n')}

Close a REVIEW only when the finished work redoes, replaces, reverts or removes what that ticket made, so reviewing the old ticket would mean looking at something that is no longer in the game (for example a later version of the same asset or feature, or the follow-up that fixed exactly what it asked to fix). Work that only builds on it, adds to it, or touches the same area does not close it: the director still needs to look at what it made.
Close a QUESTION only when the finished work made it moot (the thing it asks about was removed or replaced) or answered it as a plain fact (the cause of a bug, a measurement) so nothing is left for the director to decide. A question asking the director for a creative, design or priority choice stays open unless the finished work above is the director's own words deciding it.
When unsure, leave it open. Most of the time nothing should be closed.`;

  const { result } = await claude.runQuick({
    account: acct,
    args: ['--model', db.settings.settleModel || 'sonnet', '--tools', 'Read', '--permission-mode', 'dontAsk', '--json-schema', JSON.stringify(SCHEMA)],
    prompt,
  });
  if (result) recordUsage({ account: acct, gameId, kind: 'settle-after-work', result });
  const by = [...finished.map((t) => `#${t.num}`), ...words.map((w) => w.label)].join(', ');
  const closed = [];
  for (const c of result?.structured_output?.close || []) {
    const why = clip(c.why, 300);
    if (!why) continue;
    const t = reviews.find((x) => x.id === c.id);
    if (t) { if (t.review?.state === 'pending' && t.status === 'done' && closeReview(t, { state: 'superseded', why, by })) closed.push(`- Review of #${t.num} "${clip(bare(t), 70)}": ${why}`); continue; }
    const q = questions.find((x) => x.id === c.id);
    if (q && q.status === 'open') {
      Object.assign(q, { status: 'obsolete', answeredAt: Date.now(), closedBy: { label: clip(by, 200), why, at: Date.now() } });
      closed.push(`- Question "${clip(q.question, 100)}" (${q.agentName}): ${why}`);
    }
  }
  if (closed.length) {
    post(gameId, `Finished work (${clip(by, 160)}) settled ${closed.length} item${closed.length > 1 ? 's' : ''} that ${closed.length > 1 ? 'were' : 'was'} waiting for you:\n${closed.join('\n')}\nPut a review back from its department's "Recently finished" list, or reopen a question in the Inbox.`);
    save(); changed();
  }
  return closed;
}

let soon = null;
const sweepSoon = () => { clearTimeout(soon); soon = setTimeout(() => sweep().catch((err) => console.error('settle sweep:', err.message)), 1500); soon.unref?.(); };

export function init() {
  bus.on('work-done', (ev) => { sweepSoon(); if (ev.taskId || ev.text) afterWork(ev.gameId, ev); });
  bus.on('settle-sweep', sweepSoon);
  setTimeout(() => sweep().catch((err) => console.error('settle sweep:', err.message)), 15e3).unref();
  setInterval(() => sweep().catch((err) => console.error('settle sweep:', err.message)), 60e3).unref();
}

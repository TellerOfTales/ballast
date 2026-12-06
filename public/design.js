'use strict';
// Game design mode (src/design.mjs): a conversation with Claude next to the design it builds up.
// The Design page lists every idea; a design attached to a game also shows in that game's GDD tab.
// Loaded after app.js and uses its helpers (S, $, $$, api, esc, md, modal, toast, fail, ACTIONS).

const DZ = { list: null, data: {}, loading: {}, reload: {}, sel: load('designId') || null, inferred: {} };
const DZ_TYPES = [['achiever', 'Achievers', 'goals and visible progress'], ['explorer', 'Explorers', 'understanding and discovery'], ['socializer', 'Socializers', 'people'], ['killer', 'Killers', 'acting on other players']];
const DZ_TYPE = Object.fromEntries(DZ_TYPES.map(([k, n]) => [k, n]));
const DZ_SCALES = ['moment', 'encounter', 'session', 'meta'];
const DZ_ROLES = ['core', 'supporting', 'candidate', 'cut'];
const DZ_KINDS = ['motor', 'perception', 'decision', 'knowledge', 'social'];
const DZ_PHASE = { teach: 'Teach', practise: 'Practise', master: 'Master' };
const DZ_AREA = { players: 'Players', loop: 'Core loop', mechanics: 'Mechanics', skills: 'Skills', progression: 'Progression', questions: 'Open question' };

const dzCur = () => DZ.data[dzShownId()];
// The design on screen: the Design page's pick, or the one attached to the open game in the GDD tab.
function dzShownId() {
  if (S.view === 'design') return DZ.sel;
  if (S.view === 'game' && S.tab === 'gdd' && S.gddView === 'design') return (DZ.list || []).find((x) => x.gameId === S.gameId)?.id || null;
  return null;
}

async function dzLoadList() {
  try { DZ.list = await api('GET', '/api/designs'); } catch (err) { fail(err); DZ.list = DZ.list || []; }
}
async function dzLoad(id) {
  if (!id || DZ.loading[id]) return;
  DZ.loading[id] = true;
  try { DZ.data[id] = await api('GET', `/api/designs/${id}`); } catch (err) { if (/Unknown design/.test(err.message)) { delete DZ.data[id]; if (DZ.sel === id) dzSelect(null); } else fail(err); }
  DZ.loading[id] = false;
}

// ---------------------------------------------------------------------------
// Shells

function designShell() {
  return `<div class="dz-page"><aside class="dz-list scroll" id="dz-list"></aside><div class="dz-host" id="dz-host"></div></div>`;
}
function gameDesignShell() {
  return '<div class="dz-host" id="dz-host"></div>';
}

async function renderDesignPage() {
  if (!$('#dz-host')) return;
  if (!DZ.list) { $('#dz-list').innerHTML = '<p class="hint">Loading…</p>'; await dzLoadList(); }
  if (DZ.sel && !DZ.list.some((x) => x.id === DZ.sel)) DZ.sel = null;
  if (!DZ.sel && DZ.list[0]) DZ.sel = DZ.list[0].id;
  $('#dz-list').innerHTML = `<button class="primary small dz-new" data-act="dz-new">+ New idea</button>
    ${DZ.list.length ? DZ.list.map((x) => `<button class="dz-item${x.id === DZ.sel ? ' active' : ''}" data-act="dz-pick" data-id="${x.id}">
      <span class="dz-iname">${esc(x.name)}${x.busy ? ' <span class="pill running">thinking</span>' : ''}</span>
      ${x.oneLine ? `<span class="dz-ione">${esc(x.oneLine)}</span>` : ''}
      <span class="dz-imeta">${x.gameId ? `<span class="pill">${esc(S.st.games.find((g) => g.id === x.gameId)?.name || 'a game')}</span>` : ''}${x.gaps ? `<span class="dz-gapn">${x.gaps} gap${x.gaps === 1 ? '' : 's'}</span>` : ''}<span class="hint" style="margin:0">${esc(ago(x.updatedAt))}</span></span>
    </button>`).join('') : '<p class="hint">No ideas yet.</p>'}`;
  if (!DZ.sel) {
    $('#dz-host').innerHTML = `<div class="scroll pad"><div class="card dz-intro"><b>Game design</b>
      <p>Talk a game idea through with Claude and build its design as you go: who it's for, the core loop, the mechanics, how they're introduced and combined, and the skills the game trains.</p>
      <p>Claude pushes back, asks questions and points out gaps. Each change it proposes is a button you press to apply; you can edit everything yourself too. When the idea becomes a project, send the design to its GDD or make it a new game.</p>
      <button class="primary" data-act="dz-new">Start an idea</button></div></div>`;
    return;
  }
  dzMount(DZ.sel);
}

async function renderGameDesign() {
  const host = $('#dz-host');
  if (!host) return;
  if (!DZ.list) { host.innerHTML = '<p class="hint pad">Loading…</p>'; await dzLoadList(); }
  const g = game();
  const id = dzShownId();
  const gddFirst = !!(g.gdd?.versions?.length || S.st.roadmaps?.[g.id]?.features?.length);
  if (!id && gddFirst) {
    host.innerHTML = `<div class="scroll pad"><div class="card dz-intro"><b>Design</b>
      <p>Working out ${esc(g.name)}'s design from its GDD: who it's for, the loops, the mechanics, the skills they train and the progression. It fills in here in a minute or two, and stays in step each time the GDD changes. You can change anything in it yourself.</p></div></div>`;
    if (!DZ.inferred[g.id]) {
      DZ.inferred[g.id] = true;
      try { const d = await api('POST', `/api/games/${g.id}/design/from-gdd`); DZ.data[d.id] = d; await dzLoadList(); renderGameDesign(); } catch (err) { DZ.inferred[g.id] = false; fail(err); }
    }
    return;
  }
  if (!id) {
    const free = DZ.list.filter((x) => !x.gameId);
    host.innerHTML = `<div class="scroll pad"><div class="card dz-intro"><b>Design</b>
      <p>No design is attached to ${esc(g.name)}. A design is the game worked out with Claude in conversation: who it's for, the core loop, the mechanics, the progression and the skills the game trains. Once it's attached, <b>Send to the GDD</b> turns it into a GDD draft you review as usual.</p>
      <div class="row" style="gap:8px;flex-wrap:wrap"><button class="primary small" data-act="dz-new" data-game="${g.id}">Start a design for ${esc(g.name)}</button>
      ${free.length ? `<select class="mini" style="margin:0" data-dz-attach-pick><option value="">Attach an idea…</option>${free.map((x) => `<option value="${x.id}">${esc(x.name)}</option>`).join('')}</select>` : ''}</div></div></div>`;
    return;
  }
  dzMount(id);
}

// Builds the conversation and the design panel once per design; later updates redraw their insides.
function dzMount(id) {
  const host = $('#dz-host');
  if (!host) return;
  if (host.dataset.id !== id) {
    host.dataset.id = id;
    host.innerHTML = `<div class="dz-top" id="dz-top"></div>
      <div class="dz-cols">
        <section class="dz-chat">
          <div class="dz-thread" id="dz-thread"></div>
          <form class="dz-compose" id="dz-compose">
            <textarea name="text" rows="3" placeholder="Tell Claude about the idea, answer its questions, push back…"></textarea>
            <div class="row"><span class="hint grow" id="dz-who" style="margin:0"></span><button class="primary small" id="dz-send">Send</button></div>
          </form>
        </section>
        <section class="dz-doc scroll" id="dz-doc"></section>
      </div>`;
    const form = $('#dz-compose');
    const send = async () => {
      const ta = form.text;
      if (!ta.value.trim() || dzCur()?.busy) return;
      const text = ta.value;
      ta.value = '';
      try { await api('POST', `/api/designs/${id}/chat`, { text }); } catch (err) { ta.value = text; fail(err); }
    };
    form.onsubmit = (e) => { e.preventDefault(); send(); };
    form.text.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); } });
  }
  const d = DZ.data[id];
  if (!d) { $('#dz-doc').innerHTML = '<p class="hint">Loading…</p>'; dzLoad(id).then(() => dzRender(id)); return; }
  dzRender(id);
}

function dzRender(id) {
  const d = DZ.data[id];
  const host = $('#dz-host');
  if (!d || !host || host.dataset.id !== id) return;
  dzRenderTop(d);
  dzRenderThread(d);
  dzRenderDoc(d);
}

// ---------------------------------------------------------------------------
// Top bar

function dzRenderTop(d) {
  const top = $('#dz-top');
  if (top.contains(document.activeElement) && document.activeElement.matches('input')) return;
  const games = S.st.games.filter((g) => statusOf(g) !== 'archived' || g.id === d.gameId);
  top.innerHTML = `<input class="dz-name" data-dz-field="meta||name" value="${esc(d.name)}" title="Rename">
    <label class="dz-ctl"><span>Game</span><select class="mini" data-dz-field="meta||gameId"><option value="">None yet</option>${games.map((g) => `<option value="${g.id}"${g.id === d.gameId ? ' selected' : ''}>${esc(g.name)}</option>`).join('')}</select></label>
    <label class="dz-ctl"><span>Model</span><select class="mini" data-dz-field="meta||model">${[['', `Default (${d.defaultModel})`], ['opus', 'Opus'], ['sonnet', 'Sonnet'], ['fable', 'Fable']].map(([k, v]) => `<option value="${k}"${k === (d.model || '') ? ' selected' : ''}>${v}</option>`).join('')}</select></label>
    ${dzGddState(d)}
    <span class="spacer"></span>
    <button class="ghost small" data-act="dz-undo"${d.undo ? ` title="Undo: ${esc(d.undo)}"` : ' disabled'}>Undo</button>
    <button class="primary small" data-act="dz-prod" title="Check the design is ready, write the game's GDD for AI development, then set up the roadmap and a first goal">${d.production ? 'Production' : 'Put into production'}</button>
    ${d.gameId ? `<button class="ghost small" data-act="dz-gdd" title="${d.game?.hasGdd ? `Turns the design into a GDD draft for ${esc(d.game.name)}: you review and accept it on the GDD tab as usual.` : 'Becomes the first version of the GDD in Ballast.'}">Send to the GDD</button>` : '<button class="primary small" data-act="dz-make-game" title="Opens New game with the name and a brief written from this design">Make it a game</button>'}
    <button class="ghost small" data-act="dz-copy">Copy as Markdown</button>
    <button class="ghost small" data-act="dz-download">Download</button>
    <button class="icon-btn" data-act="dz-delete" title="Delete this design">🗑</button>`;
}

// ---------------------------------------------------------------------------
// The conversation

function dzMsg(d, m) {
  if (m.role === 'director') return `<div class="th-msg me${m.auto ? ' auto' : ''}"><div class="th-head"><b>${m.auto ? 'Ballast' : esc(S.st.settings.directorName || 'You')}</b> <span class="hint" style="display:inline">${clock(m.at)}</span></div><div class="md">${md(m.text)}</div></div>`;
  const liveText = m.status === 'thinking' ? (d.live?.text || '') : m.text;
  const changes = m.changes || [];
  const open = changes.filter((c) => c.status === 'pending' || c.status === 'failed');
  return `<div class="th-msg claude${m.error || m.status === 'error' ? ' failed' : ''}${m.status === 'thinking' ? ' live' : ''}" data-msg="${m.id}">
    <div class="th-head"><b>Claude</b> <span class="hint" style="display:inline">${esc(m.account || '')} · ${clock(m.at)}${m.cost ? ` · ${money(m.cost)}` : ''}</span></div>
    <div class="md">${m.status === 'thinking' && !liveText ? '<span class="hint" style="margin:0">Thinking…</span>' : md(liveText)}</div>
    ${changes.length ? `<div class="dz-changes">
      <div class="row dz-chead"><b class="grow">Proposed changes</b>${open.length > 1 ? `<button class="primary small" data-act="dz-apply" data-msg="${m.id}">Apply all ${open.length}</button><button class="ghost small" data-act="dz-dismiss" data-msg="${m.id}">Dismiss the rest</button>` : ''}</div>
      ${changes.map((c) => `<div class="dz-change s-${c.status}">
        <span class="grow">${esc(c.summary)}${c.error ? `<span class="dz-cerr">${esc(c.error)}</span>` : ''}</span>
        ${c.status === 'pending' || c.status === 'failed' ? `<button class="ghost small" data-act="dz-apply" data-msg="${m.id}" data-change="${c.id}">${c.status === 'failed' ? 'Retry' : 'Apply'}</button><a href="#" class="lp-x" data-act="dz-dismiss" data-msg="${m.id}" data-change="${c.id}" title="Dismiss">✕</a>`
          : `<span class="hint" style="margin:0">${c.status === 'applied' ? '✓ applied' : 'dismissed'}</span>`}
      </div>`).join('')}</div>` : ''}
  </div>`;
}

function dzRenderThread(d) {
  const el = $('#dz-thread');
  const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
  el.innerHTML = d.chat.length ? d.chat.map((m) => dzMsg(d, m)).join('') : `<div class="dz-empty">
    <p><b>Start with the idea in a sentence or two:</b> what the player does most, and who you think it's for.</p>
    <p class="hint">Claude works as a design partner: it asks a few questions at a time, says what isn't working, and proposes changes to the design on the right. Nothing changes until you apply it.</p></div>`;
  if (atBottom || d.busy) el.scrollTop = el.scrollHeight;
  $('#dz-send').disabled = !!d.busy;
  $('#dz-who').textContent = d.busy ? 'Claude is answering…' : 'Ctrl+Enter sends. Answers come from the account with the most weekly room.';
}

// Where the design stands with its game's GDD.
function dzGddState(d) {
  if (!d.game?.canInfer) return '';
  const st = d.gddSync;
  const v = d.game.gddVersion;
  if (st?.status === 'running') return '<span class="pill running" title="Claude is reading the GDD and changing the design to match">Reading the GDD…</span>';
  const behind = d.fromGdd && v > (d.fromGdd.v || 0);
  const label = !d.fromGdd ? 'Fill in from the GDD' : behind ? `Update from GDD v${v}` : 'Check against the GDD';
  const note = st?.status === 'error' ? `<span class="hint" style="margin:0;color:var(--red)" title="${esc(st.error || '')}">GDD read failed</span>`
    : d.fromGdd ? `<span class="hint" style="margin:0" title="Each new GDD version updates the design by itself">${behind ? `GDD v${v} is newer` : `In step with the GDD${d.fromGdd.v ? ` v${d.fromGdd.v}` : ''}`}</span>` : '';
  return `${note}<button class="${behind || !d.fromGdd ? 'primary' : 'ghost'} small" data-act="dz-from-gdd"${d.busy ? ' disabled' : ''}>${label}</button>`;
}

function dzLive(ev) {
  const d = DZ.data[ev.id];
  if (!d) return;
  d.live = { text: ev.text, account: ev.account };
  const box = $(`#dz-thread .th-msg.live .md`);
  if (!box) return;
  const el = $('#dz-thread');
  const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  box.innerHTML = md(ev.text);
  if (atBottom) el.scrollTop = el.scrollHeight;
}

// ---------------------------------------------------------------------------
// The design panel

const dzOpt = (list, cur, label = (x) => x) => list.map((x) => `<option value="${x}"${x === cur ? ' selected' : ''}>${esc(label(x))}</option>`).join('');
const dzTypeChips = (kind, x) => `<span class="dz-chips">${DZ_TYPES.map(([t, n]) => `<button class="dz-chip${x.types.includes(t) ? ' on' : ''}" data-act="dz-toggle" data-kind="${kind}" data-ref="${x.id}" data-field="types" data-val="${t}">${n}</button>`).join('')}</span>`;
const dzMechChips = (d, b, field) => `<span class="dz-chips">${d.mechanics.filter((m) => m.role !== 'cut' || b[field].includes(m.id)).map((m) => `<button class="dz-chip${b[field].includes(m.id) ? ' on' : ''}" data-act="dz-toggle" data-kind="beat" data-ref="${b.id}" data-field="${field}" data-val="${m.id}">${esc(m.name)}</button>`).join('') || '<span class="hint" style="margin:0">no mechanics yet</span>'}</span>`;
const dzItemBtns = (kind, x) => `<span class="dz-ibtns"><button class="icon-btn" data-act="dz-move" data-kind="${kind}" data-ref="${x.id}" data-dir="-1" title="Move up">↑</button><button class="icon-btn" data-act="dz-move" data-kind="${kind}" data-ref="${x.id}" data-dir="1" title="Move down">↓</button><button class="icon-btn" data-act="dz-remove" data-kind="${kind}" data-ref="${x.id}" data-name="${esc(x.name)}" title="Remove">✕</button></span>`;
const dzSec = (id, title, hint, body, add) => `<section class="dz-sec" id="dz-sec-${id}"><div class="dz-sh"><h3>${title}</h3>${add ? `<button class="ghost small" data-act="dz-add" data-kind="${add}">+ ${add[0].toUpperCase()}${add.slice(1)}</button>` : ''}</div>${hint ? `<p class="hint dz-shint">${hint}</p>` : ''}${body}</section>`;

function dzGaps(d) {
  const cs = d.checks.filter((c) => c.level !== 'question');
  const qs = d.questions.filter((q) => q.status === 'open');
  const done = d.questions.filter((q) => q.status !== 'open');
  return `<section class="dz-sec dz-gaps" id="dz-sec-gaps"><div class="dz-sh"><h3>Gaps</h3><span class="hint" style="margin:0">${cs.filter((c) => c.level === 'gap').length} gaps · ${cs.filter((c) => c.level === 'warn').length} warnings · ${qs.length} open questions</span></div>
    ${cs.length ? `<ul class="dz-checks">${cs.map((c) => `<li class="lv-${c.level}"><span class="dz-area">${esc(DZ_AREA[c.area] || c.area)}</span>${esc(c.text)}</li>`).join('')}</ul>` : '<p class="hint">Ballast finds no gaps in the design as it stands.</p>'}
    ${qs.length ? `<ul class="dz-qs">${qs.map((q) => `<li><span class="grow">${esc(q.text)}</span><button class="ghost small" data-act="dz-q" data-id="${q.id}" data-status="resolved">Settled</button><a href="#" class="lp-x" data-act="dz-q" data-id="${q.id}" data-status="dismissed" title="Dismiss">✕</a></li>`).join('')}</ul>` : ''}
    <form class="dz-qadd" data-dz-qform><input name="q" placeholder="Add an open question to keep in view…"><button class="ghost small">Add</button></form>
    ${done.length ? `<details class="dz-done"><summary class="hint">${done.length} settled or dismissed</summary><ul>${done.map((q) => `<li><span class="grow">${esc(q.text)}</span><span class="hint" style="margin:0">${q.status}</span><a href="#" class="lp-x" data-act="dz-q" data-id="${q.id}" data-status="open" title="Reopen">↺</a></li>`).join('')}</ul></details>` : ''}
  </section>`;
}

function dzPlayers(d) {
  const p = d.players;
  const total = DZ_TYPES.reduce((s, [t]) => s + (p.mix[t] || 0), 0);
  const share = (t) => (total ? Math.round(((p.mix[t] || 0) / total) * 100) : 0);
  return dzSec('players', 'Players', 'Who the game is for, as a mix of Bartle\'s four types. Weights are turned into shares; one type should lead.', `
    <div class="dz-mix">${DZ_TYPES.map(([t, n, gist]) => `<div class="dz-type">
      <div class="row"><b class="grow">${n}</b><span class="dz-share" data-dz-share="${t}">${share(t)}%</span></div>
      <input type="range" min="0" max="100" step="5" value="${p.mix[t] || 0}" data-dz-field="players||mix.${t}" title="${esc(gist)}">
      <input data-dz-field="players||reasons.${t}" value="${esc(p.reasons[t] || '')}" placeholder="Why ${n.toLowerCase()} (${esc(gist)})">
      <span class="dz-chips">${d.subtypes.filter((s) => s.type === t).map((s) => `<button class="dz-chip${p.subtypes.includes(s.name) ? ' on' : ''}" data-act="dz-subtype" data-val="${s.name}" title="${esc(s.gist)}">${s.name}</button>`).join('')}</span>
    </div>`).join('')}</div>
    <label class="field" style="margin:10px 0 0"><span>Not for</span><input data-dz-field="players||notFor" value="${esc(p.notFor)}" placeholder="Who it deliberately leaves out"></label>`);
}

function dzLoops(d) {
  const skillOpts = (cur) => `<option value="">No skill named</option>${d.skills.map((s) => `<option value="${s.id}"${s.id === cur ? ' selected' : ''}>${esc(s.name)}</option>`).join('')}`;
  return dzSec('loop', 'Core loop', 'Each loop is one question about one skill: what the player does, sees and gets, and what that makes them want next. Nest them: moment, encounter, session, meta.', d.loops.length ? d.loops.map((l) => `<div class="dz-card${l.core ? ' core' : ''}">
      <div class="row dz-crow"><input class="dz-iname" data-dz-field="loop|${l.id}|name" value="${esc(l.name)}">
        <select class="mini" data-dz-field="loop|${l.id}|scale">${dzOpt(DZ_SCALES, l.scale)}</select>
        <label class="dz-core"><input type="checkbox" data-dz-field="loop|${l.id}|core"${l.core ? ' checked' : ''}> core</label>${dzItemBtns('loop', l)}</div>
      ${l.steps.length ? `<div class="dz-steps">${l.steps.map((s) => `<span class="lp-step">${esc(s)}</span>`).join('<span class="lp-to">→</span>')}</div>` : ''}
      <textarea rows="${Math.max(2, l.steps.length)}" data-dz-field="loop|${l.id}|steps" placeholder="One step per line: act, see, get, want next">${esc(l.steps.join('\n'))}</textarea>
      <div class="row dz-crow"><label class="dz-lbl">Skill</label><select class="mini" style="margin:0" data-dz-field="loop|${l.id}|skill">${skillOpts(l.skill)}</select><label class="dz-lbl">For</label>${dzTypeChips('loop', l)}</div>
      <input data-dz-field="loop|${l.id}|why" value="${esc(l.why)}" placeholder="Why it's in the design">
    </div>`).join('') : '<p class="hint">No loops yet.</p>', 'loop');
}

function dzMechanics(d) {
  const trains = (m) => d.matrix.filter((c) => c.mechanic === m.id).map((c) => `${d.skills.find((s) => s.id === c.skill)?.name || '?'}${c.weight === 'secondary' ? ' (secondary)' : ''}`).join(', ');
  return dzSec('mechanics', 'Mechanics', 'What the player does. Each one should earn its place by training a skill the target players care about.', d.mechanics.length ? d.mechanics.map((m) => `<div class="dz-card r-${m.role}">
      <div class="row dz-crow"><input class="dz-iname" data-dz-field="mechanic|${m.id}|name" value="${esc(m.name)}">
        <select class="mini" data-dz-field="mechanic|${m.id}|role">${dzOpt(DZ_ROLES, m.role)}</select>${dzItemBtns('mechanic', m)}</div>
      <input data-dz-field="mechanic|${m.id}|verb" value="${esc(m.verb)}" placeholder="What the player does">
      <textarea rows="2" data-dz-field="mechanic|${m.id}|rules" placeholder="How it works">${esc(m.rules)}</textarea>
      <input data-dz-field="mechanic|${m.id}|params" value="${esc(m.params)}" placeholder="Key parameters that tune it (distances, timings, costs)">
      <div class="row dz-crow"><label class="dz-lbl">For</label>${dzTypeChips('mechanic', m)}</div>
      <div class="hint" style="margin:2px 0 4px">Trains: ${esc(trains(m)) || 'nothing yet (set it in the skill matrix)'}</div>
      <input data-dz-field="mechanic|${m.id}|why" value="${esc(m.why)}" placeholder="Why it's in the design">
    </div>`).join('') : '<p class="hint">No mechanics yet.</p>', 'mechanic');
}

function dzSkills(d) {
  const mechs = d.mechanics.filter((m) => m.role !== 'cut');
  const cell = (s, m) => {
    const c = d.matrix.find((x) => x.skill === s.id && x.mechanic === m.id);
    return `<td class="dz-cell${c ? ` w-${c.weight}` : ''}" data-act="dz-link" data-skill="${s.id}" data-mechanic="${m.id}" title="${esc(`${m.name} → ${s.name}${c?.note ? `: ${c.note}` : ''}. Click to change.`)}">${c ? (c.weight === 'primary' ? '●' : '○') : ''}</td>`;
  };
  return dzSec('skills', 'Skills', 'The skills the game trains and tests (Rational Game Design): what a player gets measurably better at.', `
    ${d.skills.length ? d.skills.map((s) => `<div class="row dz-srow"><input class="dz-iname" data-dz-field="skill|${s.id}|name" value="${esc(s.name)}">
      <select class="mini" style="margin:0" data-dz-field="skill|${s.id}|category">${dzOpt(DZ_KINDS, s.category)}</select>
      <input class="grow" data-dz-field="skill|${s.id}|description" value="${esc(s.description)}" placeholder="What getting better at it looks like">${dzItemBtns('skill', s)}</div>`).join('') : '<p class="hint">No skills yet.</p>'}
    ${d.skills.length && mechs.length ? `<h4 class="dz-sub">Skill matrix: what each mechanic trains</h4>
      <div class="dz-matrix"><table><thead><tr><th></th>${mechs.map((m) => `<th>${esc(m.name)}</th>`).join('')}</tr></thead>
      <tbody>${d.skills.map((s) => `<tr><th>${esc(s.name)}</th>${mechs.map((m) => cell(s, m)).join('')}</tr>`).join('')}</tbody></table></div>
      <p class="hint">● trains it mainly · ○ also trains it · click a cell to change it. Hover for how.</p>` : ''}`, 'skill');
}

function dzCurve(d) {
  const b = d.beats;
  if (!b.length) return '';
  const W = 640, H = 190, L = 30, R = 14, T = 12, B = 26;
  const x = (i) => (b.length === 1 ? L + (W - L - R) / 2 : L + (i * (W - L - R)) / (b.length - 1));
  const y = (v) => T + ((10 - v) * (H - T - B)) / 9;
  const line = (k) => b.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p[k]).toFixed(1)}`).join(' ');
  const band = `${b.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(Math.min(10, p.mastery + 2)).toFixed(1)}`).join(' ')} ${[...b].reverse().map((p, j) => `L${x(b.length - 1 - j).toFixed(1)},${y(Math.max(1, p.mastery)).toFixed(1)}`).join(' ')} Z`;
  return `<svg class="dz-curve" viewBox="0 0 ${W} ${H}" role="img" aria-label="Challenge against expected mastery per beat">
    ${[1, 4, 7, 10].map((v) => `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="grid"/><text x="${L - 8}" y="${y(v) + 4}" class="ax" text-anchor="end">${v}</text>`).join('')}
    <path d="${band}" class="band"/>
    <path d="${line('mastery')}" class="mastery"/>
    <path d="${line('challenge')}" class="challenge"/>
    ${b.map((p, i) => `<circle cx="${x(i)}" cy="${y(p.challenge)}" r="4" class="challenge-dot"><title>${esc(`${i + 1}. ${p.name}: challenge ${p.challenge}, mastery ${p.mastery}`)}</title></circle><text x="${x(i)}" y="${H - 8}" class="ax" text-anchor="middle">${i + 1}</text>`).join('')}
  </svg>
  <div class="dz-legend"><span><i class="c"></i>Challenge</span><span><i class="m"></i>Expected mastery</span><span><i class="b"></i>Flow channel: just above what the player can do</span></div>`;
}

function dzProgression(d) {
  const cyc = (s, bt) => {
    const p = bt.phases[s.id];
    return `<td class="dz-cell ph-${p || 'none'}" data-act="dz-phase" data-skill="${s.id}" data-beat="${bt.id}" title="${esc(`${s.name} in ${bt.name}: ${p ? DZ_PHASE[p] : 'nothing'}. Click to change.`)}">${p ? DZ_PHASE[p] : ''}</td>`;
  };
  return dzSec('progression', 'Progression and mastery', 'Beats in play order: introduce mechanics one at a time, then combine them. Challenge should sit just above the mastery a player has by then.', `
    ${dzCurve(d)}
    ${d.beats.length ? d.beats.map((b, i) => `<div class="dz-card">
      <div class="row dz-crow"><span class="dz-bn">${i + 1}</span><input class="dz-iname" data-dz-field="beat|${b.id}|name" value="${esc(b.name)}">
        <label class="dz-lbl">Challenge</label><input class="dz-num" type="number" min="1" max="10" data-dz-field="beat|${b.id}|challenge" value="${b.challenge}">
        <label class="dz-lbl">Mastery</label><input class="dz-num" type="number" min="1" max="10" data-dz-field="beat|${b.id}|mastery" value="${b.mastery}">${dzItemBtns('beat', b)}</div>
      <div class="row dz-crow"><label class="dz-lbl">Introduces</label>${dzMechChips(d, b, 'introduces')}</div>
      <div class="row dz-crow"><label class="dz-lbl">Combines</label>${dzMechChips(d, b, 'combines')}</div>
      <input data-dz-field="beat|${b.id}|twist" value="${esc(b.twist)}" placeholder="What's new for the player here">
    </div>`).join('') : '<p class="hint">No beats yet.</p>'}
    ${d.beats.length && d.skills.length ? `<h4 class="dz-sub">Where each skill is taught, practised and mastered</h4>
      <div class="dz-matrix"><table><thead><tr><th></th>${d.beats.map((b, i) => `<th title="${esc(b.name)}">${i + 1}. ${esc(b.name)}</th>`).join('')}</tr></thead>
      <tbody>${d.skills.map((s) => `<tr><th>${esc(s.name)}</th>${d.beats.map((b) => cyc(s, b)).join('')}</tr>`).join('')}</tbody></table></div>
      <p class="hint">Click a cell: Teach → Practise → Master → nothing.</p>` : ''}`, 'beat');
}

function dzPitch(d) {
  return dzSec('pitch', 'Pitch', '', `
    <input class="dz-oneline" data-dz-field="pitch||oneLine" value="${esc(d.pitch.oneLine)}" placeholder="The game in one line">
    <div class="dz-two"><label class="field"><span>The fantasy</span><textarea rows="3" data-dz-field="pitch||fantasy" placeholder="What it feels like to play">${esc(d.pitch.fantasy)}</textarea></label>
    <label class="field"><span>Constraints</span><textarea rows="3" data-dz-field="pitch||constraints" placeholder="Platform, session length, solo or multiplayer, scope">${esc(d.pitch.constraints)}</textarea></label></div>`);
}

// ---------------------------------------------------------------------------
// Production: readiness check → the AI-first GDD (reviewed on the GDD tab) → roadmap, tree, first goal

const DZ_SEV = { blocker: ['error', 'Blocker'], risk: ['warn', 'Risk'], note: ['', 'Note'] };
const DZ_STEP = { pending: ['', 'waiting'], running: ['running', 'working…'], done: ['success', 'done'], skipped: ['', 'skipped'], error: ['error', 'failed'] };

function dzProduction(d) {
  const p = d.production;
  if (!p) return '';
  const c = p.check || {};
  const cl = c.claude || {};
  const gd = p.draft;
  const stage = p.stage;
  const n = (k) => `<span class="dz-pnum${k}">`;
  const checkDone = stage !== 'checking';
  const past = !['checking', 'checked'].includes(stage);
  // 1. Ready?
  const one = `<div class="dz-pstage${past ? ' past' : ''}">
    <div class="row">${n(past ? ' ok' : '')}1</span><b class="grow">Is it ready to build?</b>${past ? `<span class="pill${p.serious ? ' warn' : ' success'}">${p.override ? 'went ahead anyway' : 'checked'}</span>` : checkDone ? `<button class="ghost small" data-act="dz-prod-step" data-step="check"${d.prodBusy ? ' disabled' : ''}>Check again</button>` : '<span class="pill running">checking…</span>'}</div>
    ${past ? '<details><summary class="hint" style="margin:4px 0 0;cursor:pointer">What the check found</summary>' : ''}
    ${c.ballast?.length ? `<div class="dz-pitems"><div class="hint" style="margin:0">Gaps Ballast found in the design:</div>${c.ballast.map((x) => `<div class="dz-pitem"><span class="pill error">Gap</span> ${esc(x.text)}</div>`).join('')}</div>` : checkDone ? '<p class="hint" style="margin:4px 0">Ballast found no gaps in the design.</p>' : ''}
    ${cl.status === 'thinking' ? '<p class="hint" style="margin:4px 0">Claude is reading the design for what agents would have to guess at…</p>' : ''}
    ${cl.status === 'error' ? `<p style="color:var(--red);margin:4px 0">Claude's check failed: ${esc(cl.error || '')}</p>` : ''}
    ${cl.status === 'done' ? `<p style="margin:6px 0">${esc(cl.verdict)}</p>${cl.items.length ? `<div class="dz-pitems">${cl.items.map((x) => `<div class="dz-pitem"><span class="pill ${DZ_SEV[x.severity][0]}">${DZ_SEV[x.severity][1]}</span> ${esc(x.text)}${x.fix ? `<div class="hint" style="margin:2px 0 0">${esc(x.fix)}</div>` : ''}</div>`).join('')}</div>` : ''}` : ''}
    ${past ? '</details>' : ''}
    ${stage === 'checked' ? (d.gameId ? `<div class="row dz-pgo">
        ${d.game?.hasGdd ? `<select class="mini" data-dz-pmode title="What happens to ${esc(d.game.name)}'s GDD"><option value="add">Add the design's systems to the GDD</option><option value="rewrite">Rewrite the whole GDD with the design in it</option></select>` : `<span class="hint grow" style="margin:0">${esc(d.game?.name || 'The game')} has no GDD yet: this writes its first one.</span>`}
        <span class="grow"></span>
        ${p.serious ? `<span class="hint" style="margin:0;color:var(--red)">${p.serious} serious gap${p.serious > 1 ? 's' : ''}</span><button class="ghost small" data-act="dz-prod-draft" data-override="1">Write the GDD anyway</button>` : `<button class="primary small" data-act="dz-prod-draft"${cl.status === 'thinking' ? ' disabled' : ''}>Write the AI-first GDD</button>`}</div>`
      : `<div class="row dz-pgo"><span class="hint grow" style="margin:0">Production needs a game to build: make one from this design first.</span><button class="primary small" data-act="dz-make-game">Make it a game</button></div>`) : ''}
  </div>`;
  if (!past) return dzSec('production', 'Production', '', `${one}<div class="row" style="margin-top:6px"><span class="grow"></span><a href="#" class="hint" data-act="dz-prod-step" data-step="reset">Close</a></div>`);
  // 2. The GDD, reviewed on the GDD tab.
  const gameName = esc(d.game?.name || 'the game');
  const accepted = gd?.status === 'accepted';
  const two = `<div class="dz-pstage${accepted ? ' past' : ''}">
    <div class="row">${n(accepted ? ' ok' : '')}2</span><b class="grow">The GDD, written for AI development</b>
      ${{ drafting: '<span class="pill running">writing…</span>', review: '<span class="pill warn">your call</span>', accepted: `<span class="pill success">saved as v${gd?.version}</span>`, discarded: '<span class="pill">discarded</span>', 'draft-error': '<span class="pill error">failed</span>' }[stage] || (accepted ? `<span class="pill success">saved as v${gd.version}</span>` : '')}</div>
    ${stage === 'drafting' ? `<p class="hint" style="margin:4px 0">Opus is writing it from the design and your conversation (${p.mode === 'rewrite' ? 'the whole document' : 'the design\'s systems'}): every system with numbered rules, its numbers, states, feedback, done checks per level, build order and gyms. This takes several minutes.</p>` : ''}
    ${gd?.summary && stage !== 'drafting' ? `<p style="margin:4px 0">${esc(gd.summary)}</p>` : ''}
    ${stage === 'review' ? `<div class="row dz-pgo"><span class="hint grow" style="margin:0">Read it and accept it on ${gameName}'s GDD tab${gd.questions ? `; Claude asks ${gd.questions} question${gd.questions > 1 ? 's' : ''} there` : ''}. Accepting saves it as the next version and writes it back where the GDD lives.</span><button class="primary small" data-act="dz-goto" data-tab="doc">Review the GDD</button></div>` : ''}
    ${stage === 'draft-error' ? `<p style="color:var(--red);margin:4px 0">${esc(gd?.error || '')}</p><div class="row dz-pgo"><span class="grow"></span><button class="ghost small" data-act="dz-prod-step" data-step="reset">Start again</button></div>` : ''}
    ${stage === 'discarded' ? '<div class="row dz-pgo"><span class="hint grow" style="margin:0">The draft was discarded on the GDD tab.</span><button class="ghost small" data-act="dz-prod-step" data-step="reset">Start again</button></div>' : ''}
  </div>`;
  // 3. After the director accepts: roadmap, tree, a suggested first goal.
  const steps = [['roadmap', 'Roadmap: sections by system, milestones from First playable', 'roadmap'], ['tree', 'GDD tree: each section split into the parts you build and judge', 'tree'], ['suggest', 'Pipeline: a suggested first gameplay goal, the core loop at L0', 'pipeline']];
  const after = ['setting-up', 'done', 'error'].includes(stage) || accepted;
  const three = `<div class="dz-pstage${stage === 'done' ? ' past' : ''}${after ? '' : ' later'}">
    <div class="row">${n(stage === 'done' ? ' ok' : '')}3</span><b class="grow">Set up production</b>${stage === 'done' ? '<span class="pill success">ready</span>' : ''}</div>
    ${steps.map(([k, label, tab]) => { const s = p.steps?.[k]; const [cls, word] = DZ_STEP[s?.status || 'pending']; return `<div class="dz-pitem row"><span class="grow">${esc(label)}${s?.note ? `<div class="hint" style="margin:2px 0 0">${esc(s.note)}</div>` : ''}</span><span class="pill ${cls}">${word}</span>${s?.status === 'done' ? `<button class="ghost small" data-act="dz-goto" data-tab="${tab}">Open</button>` : ''}</div>`; }).join('')}
    ${stage === 'error' ? `<p style="color:var(--red);margin:4px 0">${esc(p.error || '')}</p><div class="row dz-pgo"><span class="grow"></span><button class="ghost small" data-act="dz-prod-step" data-step="continue"${d.prodBusy ? ' disabled' : ''}>Continue</button></div>` : ''}
    ${stage === 'accepted' && !d.prodBusy ? '<div class="row dz-pgo"><span class="hint grow" style="margin:0">The GDD is accepted but the set-up hasn\'t run.</span><button class="primary small" data-act="dz-prod-step" data-step="continue">Set it up</button></div>' : ''}
    <p class="hint" style="margin:6px 0 0">${stage === 'done' ? `Nothing builds yet${p.steps?.suggest?.status === 'done' ? ': set the suggested goal on the Pipeline tab when you are ready' : ''} (autopilot is left as it was).` : 'Starts when you accept the GDD. Nothing builds on its own: the first goal is only a suggestion until you set it.'}</p>
  </div>`;
  const again = stage !== 'setting-up' && !d.prodBusy ? `<div class="row" style="margin-top:2px"><span class="grow"></span><a href="#" class="hint" data-act="dz-prod-step" data-step="reset" title="Clear this and check the design again (the GDD draft and what was set up stay as they are)">Start again</a></div>` : '';
  return dzSec('production', 'Production', '', `${one}${two}${three}${again}`);
}

function dzRenderDoc(d) {
  const el = $('#dz-doc');
  // Keep anything typed but not saved yet, and the focus, across redraws.
  const dirty = Object.fromEntries($$('[data-dz-field][data-dirty]', el).map((x) => [x.dataset.dzField, x.value]));
  const focus = document.activeElement?.closest?.('#dz-doc') ? document.activeElement.dataset.dzField : null;
  const sel = focus && ['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName) && document.activeElement.type !== 'range' && document.activeElement.type !== 'number' ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
  const qDraft = $('[data-dz-qform] input', el)?.value || '';
  const scroll = el.scrollTop;
  el.innerHTML = `<nav class="dz-jump">${[['gaps', `Gaps${d.checks.filter((c) => c.level === 'gap').length ? ` (${d.checks.filter((c) => c.level === 'gap').length})` : ''}`], ['pitch', 'Pitch'], ['players', 'Players'], ['loop', 'Loop'], ['mechanics', 'Mechanics'], ['skills', 'Skills'], ['progression', 'Progression']].map(([k, n]) => `<a href="#" data-act="dz-jump" data-to="${k}">${n}</a>`).join('')}</nav>
    ${dzProduction(d)}${dzGaps(d)}${dzPitch(d)}${dzPlayers(d)}${dzLoops(d)}${dzMechanics(d)}${dzSkills(d)}${dzProgression(d)}
    ${d.sent?.length ? `<p class="hint">Sent to the GDD ${esc(ago(d.sent.at(-1).at))}${d.sent.at(-1).kind === 'draft' ? ' as a draft' : ' as its first version'}.</p>` : ''}`;
  // The GDD draft is reviewed on the GDD tab and the set-up runs in the background: look again soon.
  clearTimeout(DZ.reload.prod);
  if (d.prodBusy || ['checking', 'drafting', 'review', 'setting-up'].includes(d.production?.stage)) DZ.reload.prod = setTimeout(async () => { if (dzShownId() === d.id) { await dzLoad(d.id); dzRender(d.id); } }, 6000);
  for (const [k, v] of Object.entries(dirty)) { const x = $(`[data-dz-field="${CSS.escape(k)}"]`, el); if (x) { x.value = v; x.dataset.dirty = '1'; } }
  if (qDraft) $('[data-dz-qform] input', el).value = qDraft;
  el.scrollTop = scroll;
  if (focus) {
    const x = $(`[data-dz-field="${CSS.escape(focus)}"]`, el);
    if (x) { x.focus({ preventScroll: true }); if (sel) try { x.setSelectionRange(...sel); } catch { /* not a text field */ } }
  }
}

// ---------------------------------------------------------------------------
// Editing

function dzOpFor(spec, el) {
  const [kind, ref, field] = spec.split('|');
  const value = el.type === 'checkbox' ? el.checked : el.type === 'number' || el.type === 'range' ? Number(el.value) : el.value;
  if (kind === 'meta') return { op: 'meta', [field]: value };
  if (kind === 'pitch') return { op: 'pitch', [field]: value };
  if (kind === 'players') {
    const [f, sub] = field.split('.');
    return sub ? { op: 'players', [f]: { [sub]: value } } : { op: 'players', [f]: value };
  }
  return { op: 'upsert', kind, ref, item: { [field]: value } };
}

async function dzEdit(op, id = dzShownId()) {
  if (!id) return;
  try {
    DZ.data[id] = await api('PATCH', `/api/designs/${id}`, op);
    dzRender(id);
    if (op.op === 'meta') { await dzLoadList(); if (S.view === 'design') renderDesignPage(); }
  } catch (err) {
    fail(err);
    dzRender(id); // back to what's saved
  }
}

document.addEventListener('input', (e) => {
  const el = e.target.closest?.('[data-dz-field]');
  if (!el) return;
  el.dataset.dirty = '1';
  // Shares move while a slider is dragged.
  if (el.type === 'range') {
    const d = dzCur();
    if (!d) return;
    const mix = { ...d.players.mix, [el.dataset.dzField.split('.')[1]]: Number(el.value) };
    const total = Object.values(mix).reduce((s, v) => s + v, 0);
    for (const [t, v] of Object.entries(mix)) { const s = $(`[data-dz-share="${t}"]`); if (s) s.textContent = `${total ? Math.round((v / total) * 100) : 0}%`; }
  }
});

document.addEventListener('change', (e) => {
  const pick = e.target.closest?.('[data-dz-attach-pick]');
  if (pick && pick.value) return dzEdit({ op: 'meta', gameId: S.gameId }, pick.value).then(() => dzLoadList()).then(() => renderGameDesign());
  const el = e.target.closest?.('[data-dz-field]');
  if (!el) return;
  delete el.dataset.dirty;
  const op = dzOpFor(el.dataset.dzField, el);
  if (op.op === 'upsert' && op.item.name !== undefined && !String(op.item.name).trim()) { dzRender(dzShownId()); return; }
  dzEdit(op);
});

document.addEventListener('submit', (e) => {
  const f = e.target.closest?.('[data-dz-qform]');
  if (!f) return;
  e.preventDefault();
  const text = f.q.value.trim();
  if (!text) return;
  f.q.value = '';
  dzEdit({ op: 'question', text });
});

function dzNewName(d, kind) {
  const base = { loop: 'New loop', mechanic: 'New mechanic', skill: 'New skill', beat: 'New beat' }[kind];
  const names = new Set(d[{ loop: 'loops', mechanic: 'mechanics', skill: 'skills', beat: 'beats' }[kind]].map((x) => x.name.toLowerCase()));
  let n = 1;
  while (names.has((n === 1 ? base : `${base} ${n}`).toLowerCase())) n++;
  return n === 1 ? base : `${base} ${n}`;
}

function dzSelect(id) {
  DZ.sel = id;
  if (id) store('designId', id);
  if (S.view === 'design') renderDesignPage();
}

function dzMarkdown(d) {
  return api('GET', `/api/designs/${d.id}/markdown`).then((r) => r.markdown);
}

Object.assign(ACTIONS, {
  'design': () => { S.view = 'design'; store('view', 'design'); renderLive(); },
  'dz-pick': (x) => dzSelect(x.id),
  'dz-from-gdd': async () => {
    const d = dzCur();
    const gid = d?.gameId || S.gameId;
    try { const r = await api('POST', `/api/games/${gid}/design/from-gdd`); DZ.data[r.id] = r; toast('Claude is reading the GDD and bringing the design in step (a minute or two). Undo takes it back.'); dzRender(r.id); } catch (err) { fail(err); }
  },
  'dz-new': async (x) => {
    const d = await api('POST', '/api/designs', x.game ? { gameId: x.game } : { name: 'Untitled idea' });
    DZ.data[d.id] = d;
    await dzLoadList();
    if (x.game) { renderGameDesign(); } else { S.view = 'design'; store('view', 'design'); dzSelect(d.id); renderLive(); }
    setTimeout(() => $('#dz-compose textarea')?.focus(), 50);
  },
  'dz-add': async (x) => {
    const d = dzCur();
    const name = dzNewName(d, x.kind);
    await dzEdit({ op: 'upsert', kind: x.kind, item: { name } });
    const card = $$(`[data-dz-field$="|name"]`, $('#dz-doc')).find((el) => el.value === name);
    if (card) { card.focus(); card.select(); card.scrollIntoView({ block: 'center' }); }
  },
  'dz-remove': (x) => confirmModal(`Remove "${x.name}"?`, 'Undo brings it back.', 'Remove', () => dzEdit({ op: 'remove', kind: x.kind, ref: x.ref })),
  'dz-move': (x) => dzEdit({ op: 'move', kind: x.kind, ref: x.ref, dir: Number(x.dir) }),
  'dz-toggle': (x) => {
    const d = dzCur();
    const list = d[{ loop: 'loops', mechanic: 'mechanics', beat: 'beats' }[x.kind]].find((y) => y.id === x.ref)[x.field];
    const next = list.includes(x.val) ? list.filter((v) => v !== x.val) : [...list, x.val];
    return dzEdit({ op: 'upsert', kind: x.kind, ref: x.ref, item: { [x.field]: next } });
  },
  'dz-subtype': (x) => {
    const cur = dzCur().players.subtypes;
    return dzEdit({ op: 'players', subtypes: cur.includes(x.val) ? cur.filter((v) => v !== x.val) : [...cur, x.val] });
  },
  'dz-link': (x) => {
    const c = dzCur().matrix.find((m) => m.skill === x.skill && m.mechanic === x.mechanic);
    const next = !c ? 'primary' : c.weight === 'primary' ? 'secondary' : 'none';
    return dzEdit({ op: 'link', skill: x.skill, mechanic: x.mechanic, weight: next, note: c?.note || '' });
  },
  'dz-phase': (x) => {
    const p = dzCur().beats.find((b) => b.id === x.beat).phases[x.skill];
    const order = [undefined, 'teach', 'practise', 'master'];
    return dzEdit({ op: 'phase', skill: x.skill, beat: x.beat, phase: order[(order.indexOf(p) + 1) % order.length] || 'none' });
  },
  'dz-q': (x) => dzEdit({ op: 'resolve', id: x.id, status: x.status }),
  'dz-jump': (x) => $(`#dz-sec-${x.to}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }),
  'dz-apply': async (x) => {
    const id = dzShownId();
    DZ.data[id] = await api('POST', `/api/designs/${id}/messages/${x.msg}/apply`, x.change ? { changeIds: [x.change] } : {});
    dzRender(id);
    const failed = DZ.data[id].chat.find((m) => m.id === x.msg)?.changes.filter((c) => c.status === 'failed').length;
    if (failed) toast(`${failed} change${failed === 1 ? '' : 's'} couldn't be applied: see why under each.`, true);
  },
  'dz-dismiss': async (x) => {
    const id = dzShownId();
    DZ.data[id] = await api('POST', `/api/designs/${id}/messages/${x.msg}/apply`, { dismiss: true, ...(x.change ? { changeIds: [x.change] } : {}) });
    dzRender(id);
  },
  'dz-undo': async () => {
    const id = dzShownId();
    const r = await api('POST', `/api/designs/${id}/undo`);
    DZ.data[id] = r.design;
    dzRender(id);
    toast(`Undone: ${r.undid}`);
  },
  'dz-copy': async () => copyText(await dzMarkdown(dzCur()), 'Design'),
  'dz-download': async () => {
    const d = dzCur();
    const blob = new Blob([await dzMarkdown(d)], { type: 'text/markdown' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${d.name.replace(/[^\w\- ]+/g, '').trim() || 'design'}.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  },
  'dz-delete': () => {
    const d = dzCur();
    confirmModal(`Delete "${d.name}"?`, 'The design and its conversation are deleted for good. Download it first if you want a copy.', 'Delete', async () => {
      await api('DELETE', `/api/designs/${d.id}`);
      delete DZ.data[d.id];
      await dzLoadList();
      if (S.view === 'design') { DZ.sel = null; renderDesignPage(); } else { const h = $('#dz-host'); if (h) delete h.dataset.id; renderGameDesign(); }
    });
  },
  'dz-gdd': () => {
    const d = dzCur();
    modal({
      title: 'Send to the GDD',
      body: d.game?.hasGdd
        ? `<p style="margin-top:0">Claude reads ${esc(d.game.name)}'s GDD and this design, and drafts the edits that bring the GDD in line with it: the players, the core loop, the mechanics, the progression and the skills. Where the GDD differs on purpose, it asks.</p><p class="hint">Nothing is written until you accept the draft on the GDD tab (Document view), as with any other GDD draft.</p>`
        : `<p style="margin-top:0">${esc(d.game.name)} has no GDD in Ballast yet. If its GDD lives somewhere else, import it first on the GDD tab (Document view), then send the design. Otherwise the design becomes the GDD's first version, kept in Ballast.</p>`,
      actions: [{ label: 'Cancel' }, {
        label: d.game?.hasGdd ? 'Draft the GDD edits' : 'Make it the GDD', kind: 'primary', onClick: async () => {
          const r = await api('POST', `/api/designs/${d.id}/gdd`);
          toast(r.imported ? `The design is now ${r.game}'s GDD, version 1.` : `Drafting the GDD edits for ${r.game}. The draft shows on the GDD tab when it's ready (a few minutes).`);
        },
      }],
    });
  },
  'dz-prod': async () => {
    const d = dzCur();
    if (!d.production) {
      DZ.data[d.id] = await api('POST', `/api/designs/${d.id}/production`, { step: 'check' });
      dzRender(d.id);
    }
    $('#dz-sec-production')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  },
  'dz-prod-step': async (x) => {
    const id = dzShownId();
    DZ.data[id] = await api('POST', `/api/designs/${id}/production`, { step: x.step });
    dzRender(id);
  },
  'dz-prod-draft': (x) => {
    const d = dzCur();
    const mode = $('[data-dz-pmode]')?.value || 'add';
    const go = async () => {
      DZ.data[d.id] = await api('POST', `/api/designs/${d.id}/production`, { step: 'draft', override: !!x.override, mode });
      dzRender(d.id);
      toast('Writing the GDD (several minutes). It shows on the GDD tab for you to review.');
    };
    if (x.override) return confirmModal('Write the GDD with serious gaps?', 'Where the design is silent, Claude writes the default it would build and marks it as an open question. Agents build on those defaults until you answer them.', 'Write it anyway', go);
    return go();
  },
  'dz-goto': (x) => {
    const d = dzCur();
    if (!d?.gameId) return;
    selectGame(d.gameId);
    openTab(x.tab);
  },
  'dz-make-game': async () => {
    const d = dzCur();
    const b = await api('GET', `/api/designs/${d.id}/brief`);
    newGameModal({ name: b.name, brief: b.brief, onCreated: async (g) => { await api('PATCH', `/api/designs/${d.id}`, { op: 'meta', gameId: g.id }); delete DZ.data[d.id]; DZ.list = null; } });
  },
});

// Server events: a design changed (an answer, an applied change, an edit elsewhere) or Claude is writing.
function designEvent(ev) {
  if (ev.type === 'design-live') return dzLive(ev);
  const shown = dzShownId();
  if (S.view === 'design') {
    clearTimeout(DZ.reload.list);
    DZ.reload.list = setTimeout(async () => { await dzLoadList(); if (S.view === 'design') renderDesignPage(); }, 300);
  }
  if (ev.id !== shown) { delete DZ.data[ev.id]; return; }
  clearTimeout(DZ.reload[ev.id]);
  DZ.reload[ev.id] = setTimeout(async () => { await dzLoad(ev.id); dzRender(ev.id); }, 150);
}

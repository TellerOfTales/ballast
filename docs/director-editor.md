# The director's editor

Ballast's long-term aim is a scene editor for the director, in the spirit of Unreal's or Unity's, that is agentic first. The director drops into a level and looks around it with its real lighting and textures. They can see the systems running in it, select a moment where it happens and talk to the agent that owns it. A change shows up live: "let the light flash a bit, then go out in that room". Then they watch the moment again. Spend and agent counts stay on screen throughout.

Underneath it sit three pipelines this editor drives: assets, animation, and moment-to-moment gameplay.

Status: **the first version is built** (the Direct tab). This page covers what it does, how it works, and what comes next.

## The idea: the game is the viewport

Ballast doesn't grow its own renderer. Its own renderer would never match the game's lighting, shaders, baked maps and post-processing, and it would be a second engine to keep in sync. Instead, the running game is the viewport, and Ballast is the editor around it. Everything the director sees is the real game, so what they approve is what ships. Baked lighting and textures look exactly as the game bakes them, because it *is* the game.

## What's built: the Direct tab

The **Direct** tab is on by default for games with the advanced pipeline. You can turn it off in Settings under Advanced.

**A live copy of the game.**
- Ballast keeps a git worktree of the game on branch `ballast/direct`, at `<clone>.ballast/_direct`. It shares the clone's `node_modules` through a junction.
- It runs the game's own Vite dev server from that worktree on a free local port, and the tab hosts the game page in a frame.
- The director picks the page (for example `/tunnel.html?play`) from the pages the repo has.
- Agents' edits hot-reload in place.
- Opening the tab starts the game by itself, and the dev server stays warm while Ballast runs (it comes back after a restart). Only **Stop** turns it off until you start it again.
- The director's page is pre-compiled when the dev server starts (Vite's `server.warmup`), so the level opens without a long first load.

**The director bridge.** This is a small script Ballast injects into the dev server's pages. Nothing is added to the game's code. Three.js announces its scenes and renderers to `__THREE_DEVTOOLS__`, so the bridge finds the main scene by itself and wraps the renderer, which means the director's cameras and overlays need no help from the game. While directing, the game's input and its page UI (menus, story cards, HUD) are held back. The **Game UI** box brings the UI back.

**Notes while playing.** Most direction comes from playing the game, seeing something and saying so.
- Press <kbd>`</kbd> in the game (or **✎ Note** in the bar) at any moment. The game freezes where it is: its frames, its clock and its sounds stop, so nothing moves on while you think. The mouse is let go of, the frame you were looking at is kept, and Ballast notes which sounds were playing.
- Click what the note is about, from the player's own view: a thing in the level, a prop in your hand (a second scene drawn over the level) or a piece of the game's page UI (a title card, the HUD). It is outlined, and its name shows over the game.
- Write (or paste) what you want. Ballast guesses the kind from what you clicked and wrote: **Gameplay**, **Moment**, **Art**, **Audio**, **UI**, **Systems** or **Other**; click a chip to change it. **Enter** leaves the note; **Esc** goes back to the game without one.
- The game carries on. If it had the mouse (pointer lock), one click on "click to carry on playing" gives it back.
- The note stays in the level as a pin where it was left, across reloads, while its agent works on it. When its change is committed the pin goes: drop another note there to keep iterating.

**Notes have threads.** The **Notes** panel lists the open notes with their status: *queued*, *working*, *needs you* (the agent asked something back), *failed*. Open one to see the thread, the agent's live working, the files it changed and its commit. You can:
- **Reply** to carry on the same conversation.
- **Go to** the note's spot in the level.
- **Undo** it: its commit is reverted.
- **Close** it (stops its agent if working), or **Delete** it.

Each note gets its own agent, unless it is about a moment or a system, which have theirs. Notes to a busy agent wait their turn. When a note's agent finishes, only the files it edited are committed, as one commit per note ("Direct note 3 (audio): …"), so every change can be undone on its own.

**A moment from a click.** Tick **Make it a moment** (or **Make it a moment** on the selection card). A moment is made in the catalog, anchored to the thing you clicked and placed where you clicked it. Its agent finds the thing's before and after states, builds the moment and makes it replayable.

**Triggers.** Timed things (a collapse, a QTE, an animation beat, a scare) are hard to judge if you must play up to them every time. Agents register a debug trigger for each in dev builds: `window.__ballast.triggers['rubble-collapse'] = { label, object, run(), reset() }`. Triggers show on the note, on the moment, on the selection card and in the Scene panel. Click one to set it off in the running game, or reset it, and watch it again without reloading.

**Cameras.**
- **Play:** the game's own camera.
- **Fly:** a free camera.
  - WASD/QE to move.
  - Drag to look.
  - The wheel sets the speed.
  - F focuses the selection.
- **Top:** an orthographic view from above with a **cut** height, so ceilings come off and a level reads as a floor plan.
  - Drag to pan.
  - The wheel zooms.

There are also a **Fog** toggle and a **Work light** for dark corners.

**Selecting.** Click anything to select it. The selection card shows its name, its parents in the scene, its size and where it is. The **Scene** panel has the outline of named objects with a search box.

**Systems: the designer's lens.** A system is a named lens such as "Thirst and water". It holds:
- a **pattern** that finds its things in the scene. They are marked and labelled in every view, so the distribution of water bottles shows on the floor plan.
- **watches**: expressions sampled twice a second, such as `__l01.hydration.value`. Each draws a sparkline with its rate and time-to-zero, so the pressure the system creates can be read.
- **tunables**: the game's exported UPPER_CASE config objects, for example `HYDRATION` in `src/survival/hydration.js`. They are read live from the running game and edited live. **Keep** writes a value back to the source file and keeps its comment.
- **notes** that stay with the system.

Ballast suggests a system's tunables from its name.

**Moments in space.**
- Moments from the catalog can be placed in the level: at the selection, at the player, or as a saved camera shot.
- Placed moments show as pins in every view. Click a pin to go to that moment.
- **Replay** opens the page at the moment's start point.
- The **pacing strip** shows the moments' intensities in level order, so the emotional beats can be read as a curve.

**An agent per moment, system or scene.**
- Write (or say: the mic uses the browser's speech recognition) what you want to see.
- The note goes to that moment's or system's own Claude Code session in the worktree, along with the frame you see, what you clicked, the camera, and any game errors.
- The agent edits the game and the page hot-reloads.
- It replies in two or three sentences. It can also update the moment (its start point, say) or the system (pattern, watches, tunables).
- Each session keeps its history, so "a bit more" makes sense.

**Spend, always in view.** The bar shows notes, tokens and cost for today and how many agents are working. The **Agents** panel shows each account's session and weekly use, plus each session's turns with their tokens and cost.

**The pass.** The director's changes collect on `ballast/direct`.
- **Keep** commits them.
- **Discard** throws away what isn't kept.
- **Send** pushes the pass as a `ballast/direct-<date>` branch and files a board ticket to merge it.
- **Bring in latest** merges the game's main branch into the worktree.

## How it works

- `src/director.mjs`:
  - the worktree, the dev server (a Vite config that loads the game's own config and adds the bridge)
  - the pages list, the tunables scanner and write-back
  - systems and their suggestions, agent sessions and their turns
  - the pass (keep, discard, send, bring in latest), spend
- `public/director-head.js`: the first script in the game page, ahead of the game's own modules. It holds the game's time: while paused, `requestAnimationFrame` callbacks wait, `performance.now` stands still, Web Audio contexts are suspended and media elements paused. It also tags audio buffers with their files, so Ballast can say which sounds are playing (`window.__ballastTime`).
- `public/director-bridge.js`: runs in the game page. It talks to Ballast with `postMessage` and checks origins both ways. Commands:
  - `mode`, `view`, `look`, `focus`, `select`, `outline`
  - `markers`, `highlight`, `watch`, `tunables`, `set`
  - `capture`, `teleport`, `reload`
  - `note` (note mode on or off), `notes` (the note pins), `sounds`, `trigger`

  It reports `ready`, `camera`, `pick` (with the page UI element, or the other scene, when that's what was clicked), `pin`, `notepin`, `noting`, `triggers`, `triggered`, `sounds`, `values`, `errors`, hot reloads and captures.
- `public/app.js` (`DX`, `dxSide`, `DX_ACTIONS`): the tab itself.
- Frames sent with notes are kept in `~/.ballast/direct/<game>/<session>/`.
- Notes are kept with the game (`direct.notes`): kind, thread, status, the pin's position and page, and their commits. If Ballast restarts mid-turn, working notes are marked failed with a reason and can be replied to.

Tested against Cryptid Hunter's first level in a real browser. Everything worked:
- the scene was found (2,466 objects)
- the top-down floor plan
- the thirst system marking six water things and sampling hydration
- HYDRATION read and set live
- click-to-select
- the outline
- frame capture
- placing a moment at the selection

Note mode was tested the same way, with a stand-in agent:
- the game stopped dead (no frames, its clock still) and the frame was kept
- clicks picked a wall in the level and a line of the level's title card
- the sounds playing were listed
- the note was pinned, a question came back, and the game carried on
- <kbd>`</kbd> and **Esc** worked from the game and from Ballast's page
- a note made into a moment got its trigger, which set the moment off in the running game, and its pin went when it was committed

## Limits today

- **Web games built with Vite and three.js only.** Godot and Unity need the same messages over a local WebSocket from a debug add-on.
- **Frame rate is whatever this PC gives the game.** Integrated graphics can be slow on heavy levels.
- **Agents run on the local Claude Code accounts** in the worktree. They use the game's permission mode (bypass permissions by default), and only inside the worktree.
- **A note's edit can reload the page.** When the agent changes a module that can't be swapped in place, Vite reloads the page and the game starts over (from the page's start point).
- **Dictation inside the editor is basic.** The mic uses the browser's speech recognition; pasting from another dictation tool works too.
- **Moments don't play as data yet.** A moment's timing lives in code (for example `REVEAL_STAGING`). It is directed through tunables and notes rather than a timeline.

## What's next

1. **Moments as timelines.** A moment becomes data in the game's repo: beats at times (camera cut, animation, sound, light change, a line), which the game plays. The tab shows it as a timeline. You can scrub it, loop a span, or drag a beat to retime it. Small changes are written straight to the data. The bridge gains `play`, `pause`, `seek`, `loop` and `time`.
2. **Takes.** Each agent turn on a moment records a short clip from its start point. The new take sits next to the last one. The look critic judges takes against the moment's intent before the director sees them, as it does for art rounds.
3. **Progression across levels.** A system's tunables are compared across levels as a curve. The tutorial is generous and later levels tighten. The curve can be edited, and the system's watches can be compared level to level.
4. **The moment map.** All levels' moments on one pacing curve, with intensity, kind and spacing, to check that the emotional beats land and nothing sags for too long.
5. **Animation preview.** Play a named clip on the selection, scrub it, and compare takes. Describe a new animation, and it comes back as a take.
6. **Asset pipeline in the editor.** Select a prop, see its source, art rounds and quality target, and send it for a new round. The new version hot-swaps into the scene.
7. **Other engines.** A Godot add-on, then Unity, speaking the bridge's messages over a WebSocket.

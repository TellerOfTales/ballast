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

**The director bridge.** This is a small script Ballast injects into the dev server's pages. Nothing is added to the game's code. Three.js announces its scenes and renderers to `__THREE_DEVTOOLS__`, so the bridge finds the main scene by itself and wraps the renderer, which means the director's cameras and overlays need no help from the game. While directing, the game's input and its page UI (menus, story cards, HUD) are held back. The **Game UI** box brings the UI back.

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
- `public/director-bridge.js`: runs in the game page. It talks to Ballast with `postMessage` and checks origins both ways. Commands:
  - `mode`, `view`, `look`, `focus`, `select`, `outline`
  - `markers`, `highlight`, `watch`, `tunables`, `set`
  - `capture`, `teleport`, `reload`

  It reports `ready`, `camera`, `pick`, `pin`, `values`, `errors`, hot reloads and captures.
- `public/app.js` (`DX`, `dxSide`, `DX_ACTIONS`): the tab itself.
- Frames sent with notes are kept in `~/.ballast/direct/<game>/<session>/`.

Tested against Cryptid Hunter's first level in a real browser. Everything worked:
- the scene was found (2,466 objects)
- the top-down floor plan
- the thirst system marking six water things and sampling hydration
- HYDRATION read and set live
- click-to-select
- the outline
- frame capture
- placing a moment at the selection

## Limits today

- **Web games built with Vite and three.js only.** Godot and Unity need the same messages over a local WebSocket from a debug add-on.
- **Frame rate is whatever this PC gives the game.** Integrated graphics can be slow on heavy levels.
- **Agents run on the local Claude Code accounts** in the worktree. They use the game's permission mode (bypass permissions by default), and only inside the worktree.
- **Moments don't play as data yet.** A moment's timing lives in code (for example `REVEAL_STAGING`). It is directed through tunables and notes rather than a timeline.

## What's next

1. **Moments as timelines.** A moment becomes data in the game's repo: beats at times (camera cut, animation, sound, light change, a line), which the game plays. The tab shows it as a timeline. You can scrub it, loop a span, or drag a beat to retime it. Small changes are written straight to the data. The bridge gains `play`, `pause`, `seek`, `loop` and `time`.
2. **Takes.** Each agent turn on a moment records a short clip from its start point. The new take sits next to the last one. The look critic judges takes against the moment's intent before the director sees them, as it does for art rounds.
3. **Progression across levels.** A system's tunables are compared across levels as a curve. The tutorial is generous and later levels tighten. The curve can be edited, and the system's watches can be compared level to level.
4. **The moment map.** All levels' moments on one pacing curve, with intensity, kind and spacing, to check that the emotional beats land and nothing sags for too long.
5. **Animation preview.** Play a named clip on the selection, scrub it, and compare takes. Describe a new animation, and it comes back as a take.
6. **Asset pipeline in the editor.** Select a prop, see its source, art rounds and quality target, and send it for a new round. The new version hot-swaps into the scene.
7. **Other engines.** A Godot add-on, then Unity, speaking the bridge's messages over a WebSocket.

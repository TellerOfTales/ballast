# The director's editor (plan)

A place in Ballast where the director loads a level of their game, looks around it with its real textures and lighting, goes to one moment (the cryptid reveal in Cryptid Hunter, say), and directs it: where the camera sits, when the light dies, how the creature moves, how long the pause before the sting lasts. They describe what they want, agents build it, and the moment replays from a few seconds before so it can be judged again. Test, iterate, test, iterate. Agentic first, with enough traditional editor power (camera, timeline, inspector) to point at exactly what they mean.

Status: proposal. Nothing here is built yet, apart from one seed: moment tickets now ask agents for a start point a few seconds before each moment.

## The idea: the game is the viewport

Ballast doesn't grow its own renderer. It would never match the game's own lighting, shaders and post-processing, and it would be a second engine to keep in sync. Instead, the running game is the viewport, and Ballast is the editor around it:

- **Ballast** hosts the game in a **Direct** tab and supplies the editor panels: the scene outline, an inspector, a timeline for moments, camera bookmarks, notes and takes.
- **The game** carries a small **director bridge**, a debug module agents build into it once (like the look kit). Ballast and the game talk through it: load this scene from this checkpoint, free camera, put the camera here, what did I click, play from 3 s before the reveal, set this tunable, capture this frame.

Everything the director sees is the real game, so what they approve is what ships.

For web games (Cryptid Hunter is Vite + three.js), the game runs in an iframe and the bridge speaks `postMessage`. Ballast already has each cloud game's clone on this PC, so it can run the game's dev server and hot-reload as agents' branches land. Godot or Unity games would use the same messages over a local WebSocket from a debug add-on: later.

## The bridge (v1 messages)

Game → Ballast:
- `ready`: scenes, checkpoints, moments the game knows, tunables, named cameras, animation clips.
- `outline`: the scene's entities (id, name, kind, transform, parent), sent on load and on change.
- `pick`: what the director clicked: entity id, world point, screen point.
- `time`: the moment's clock (t, playing, rate) while a moment plays.

Ballast → game:
- `load { scene, checkpoint }`, `play`, `pause`, `seek { t }`, `rate { x }`, `loop { from, to }`.
- `camera { position, target, fov }`, `freecam { on }`, `cameraFrom { bookmark }`.
- `select { id }`, `highlight { ids }`.
- `set { tunable, value }`, for live tweaks (a moment's difficulty knobs, light intensity, a timing).
- `capture` (a frame) and `record { seconds }` (a clip), returned as files Ballast keeps with the note.

## Phases

1. **Look and point.** The Direct tab hosts the game with a free camera, a scene and checkpoint list, and camera bookmarks (saved shots). Click anything, then write a note: it becomes a ticket with the exact entity, camera pose, time and a capture attached, so "this lamp, from here, at this second" needs no description. Moments with a start point show a **Play from here** button.
2. **Moments as timelines.** A moment becomes data in the game's repo (beats at times: camera cut, animation, sound, light change, line of dialogue) that the game plays. The tab shows it as a timeline: scrub it, loop a span, drag a beat to retime it. Small changes (timings, camera moves, values) are written straight to the data; bigger ones become tickets with the beat attached.
3. **Inspect and tweak.** An inspector for the selected entity and the moment's tunables (the RGD difficulty knobs from mechanic moments, light and material values). Tweak live; **keep** writes the value back.
4. **Animation.** Preview a named clip on the selected entity, scrub it, compare takes side by side, and describe a new animation as a ticket that comes back as a take to judge.
5. **The loop, tightened.** "Direct this" sends a note to an agent. When its branch lands, the dev server reloads, the moment replays from its checkpoint on its own, and the new take sits next to the last one. The look critic judges takes against the moment's intent before the director sees them, as it does for art rounds.
6. **Short narrative pieces.** Scenes, beats and dialogue from the moments catalog, strung into a short narrative experience directed shot by shot.

## What exists that this builds on

- The **moments catalog** (story beats, mechanic moments with skills, intensity and knobs), and build tickets that now give each moment a start point.
- **Look kit** and **gyms**: per-game look-development scenes and test scenes; Cryptid Hunter already has `developer.html`, `lookdev.html` and gym pages.
- **Quality targets**, **sources** and the **image studio**, for references next to the viewport.
- **Pipeline verdicts** with screenshots, video and audio, which a take's notes can reuse.

## Questions for the director

1. Start with Cryptid Hunter's first level and the cryptid reveal as the pilot?
2. Run the game locally from Ballast's clone (instant reload; uses this PC) or from the latest web build (no dev server, slower loop)?
3. Should timing and camera tweaks made in the editor be committed straight away, or always go through a ticket and review?
4. Which non-web engines matter next (Godot, Unity), if any?

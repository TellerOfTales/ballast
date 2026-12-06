// Ballast director bridge (v1). Ballast's Direct tab injects this into a web game's dev server; it is
// never written into the game's repo or its builds. It finds the three.js scene through three's own
// devtools hook (no game changes needed), and gives the editor around the game:
//   cameras   play (the game's own), fly (free camera) and top (orthographic, from above, with a cut-away
//             height so ceilings don't hide the level), each with fog and a work light on or off
//   picking   click in fly or top to select what's there; select by id from the outline; focus on it
//   overlays  moment pins and system markers (things matching a name pattern), drawn in their own pass
//   live      tunables (exported constant objects, read and set in the running game), watches (values
//             sampled twice a second), captures, errors, hot reloads
// It talks to the Ballast page framing it with postMessage, and only takes commands from that parent.
//   notes     note mode (a key or Ballast's button): the game freezes (time, frames, sound) and lets go of
//             the mouse; click anything (a thing in the level, a prop in hand, a piece of UI) to say what the
//             note is about. Notes show as pins in the level until their change is in.
//   triggers  window.__ballast.triggers = { name: { label, object, run(), reset() } }: moments the director
//             can set off on demand (a collapse, a scare, a quick-time event) without replaying the level
// A game can help with an optional window.__ballast = { player, teleport(pos), startPoints, triggers } object.
const seen = window.__ballastSeen || [];
let THREE = null;
const S = {
  parent: null, readySent: false, scene: null, renderer: null, gameCam: null, mode: 'play', fly: null, top: null,
  yaw: 0, pitch: 0, topView: null, speed: 6, keys: new Set(), drag: null, fog: true, worklight: false, workLight: null, gameUi: false,
  cut: 2.2, clip: null, sel: null, selBox: null, overlay: null, pins: null, marks: null, markItems: [], captures: [],
  watches: [], watchTimer: 0, mods: new Map(), counts: new Map(), lastPick: 0, camSent: 0, errors: 0,
  noting: false, noteKey: 'Backquote', freeze: true, noteCapture: false, lockEl: null, ownUnlock: false, notePins: null, noteList: [],
  hover: null, picked: null, trigKey: '',
};
const TIME = window.__ballastTime || null;   // the head script's clock control (frozen while noting)
const realRaf = TIME?.raf || window.requestAnimationFrame.bind(window);
const sceneCams = new Map(); // every scene being rendered -> the camera it was last drawn with
const rendered = new Map(); // scene -> renders in the current second

// ---------------------------------------------------------------------------------------------------
// Messaging

function post(type, data = {}) {
  if (window.parent === window) return;
  if (!S.parent && type !== 'boot') return;
  try { window.parent.postMessage({ ...data, ballast: 1, type }, S.parent || '*'); } catch { /* unclonable */ }
}
const round = (v, n = 3) => Math.round(v * 10 ** n) / 10 ** n;
const vec = (v) => (v ? { x: round(v.x), y: round(v.y), z: round(v.z) } : null);

window.addEventListener('message', (e) => {
  if (e.source !== window.parent || !e.data || e.data.ballast !== 1) return;
  const m = e.data;
  if (m.type === 'hello') { S.parent = e.origin; S.readySent = false; announce(); return; }
  if (!S.parent || e.origin !== S.parent) return;
  try { (CMD[m.type] || (() => post('error', { message: `The bridge has no command "${m.type}".` })))(m); }
  catch (err) { post('error', { message: `${m.type}: ${err.message}` }); }
});

window.addEventListener('error', (e) => { if (S.errors++ < 50) post('error', { message: String(e.message || e.error || 'Error'), where: e.filename ? `${e.filename.replace(location.origin, '')}:${e.lineno}` : '' }); });
window.addEventListener('unhandledrejection', (e) => { if (S.errors++ < 50) post('error', { message: String(e.reason?.message || e.reason || 'Unhandled rejection') }); });
window.addEventListener('beforeunload', () => post('unload'));
if (import.meta.hot) {
  import.meta.hot.on('vite:beforeUpdate', (p) => post('hot', { files: (p.updates || []).map((u) => u.path).slice(0, 20) }));
  import.meta.hot.on('vite:beforeFullReload', (p) => post('reloading', { file: p?.path || '' }));
  import.meta.hot.on('vite:error', (p) => post('error', { message: p?.err?.message || 'Build error', where: p?.err?.loc ? `${p.err.loc.file}:${p.err.loc.line}` : '', build: true }));
}

// ---------------------------------------------------------------------------------------------------
// Finding the scene: three.js announces every Scene and WebGLRenderer it makes to __THREE_DEVTOOLS__
// (Ballast's head script creates it before the game loads). The renderer's render() is wrapped, so the
// director's cameras can stand in for the game's and the overlays get drawn after the main scene.

function observe(o) {
  if (!o) return;
  if (o.isWebGLRenderer || (typeof o.render === 'function' && o.domElement)) wrap(o);
}
for (const o of seen) observe(o);
window.__THREE_DEVTOOLS__?.addEventListener('observe', (e) => observe(e.detail));

function wrap(r) {
  if (r.__ballast) return;
  r.__ballast = true;
  const render = r.render.bind(r);
  r.render = (scene, camera) => {
    if (scene?.isScene) { rendered.set(scene, (rendered.get(scene) || 0) + 1); if (camera) sceneCams.set(scene, camera); }
    if (!S.scene && scene?.isScene && scene.children.length > 2) choose();
    if (scene && scene === S.scene) return renderMain(r, render, scene, camera);
    render(scene, camera);
    after(r);
  };
}

// The main scene is the busiest one being rendered (a pixel or post pipeline's quad scene has one child).
function choose() {
  let best = null;
  for (const [s] of rendered) if (!best || s.children.length > best.children.length) best = s;
  if (best && best !== S.scene) { S.scene = best; S.overlay = null; S.readySent = false; }
}
setInterval(() => { if (rendered.size > 1) choose(); rendered.clear(); }, 2000);

function renderMain(r, render, scene, camera) {
  S.renderer = r;
  S.gameCam = camera;
  if (!THREE) { render(scene, camera); after(r); return; }
  // The bridge must never break the game's frame loop: anything of its own that fails is reported to
  // Ballast and the frame is drawn the game's way.
  let cam = camera;
  const fog = scene.fog, planes = r.clippingPlanes;
  try {
    setupOverlay();
    if (S.mode !== 'play') {
      cam = S.mode === 'top' ? topCam(camera) : flyCam(camera);
      if (!S.fog) scene.fog = null;
      if (S.mode === 'top' && S.cut != null) { S.clip.constant = S.cut; r.clippingPlanes = [S.clip]; }
    }
    if (S.workLight) S.workLight.intensity = S.worklight && S.mode !== 'play' ? 1.6 : 0;
  } catch (err) { oops('camera', err); cam = camera; scene.fog = fog; r.clippingPlanes = planes; }
  try { render(scene, cam); } finally { scene.fog = fog; r.clippingPlanes = planes; }
  // The overlays: their own scene, drawn over the main one with the same camera (into the same target).
  if (S.overlay && (S.mode !== 'play' || S.markItems.length || S.sel || S.pins?.children.length || S.notePins?.children.length)) {
    const clear = r.autoClear;
    try { scale(cam); r.autoClear = false; render(S.overlay, cam); } catch (err) { oops('overlay', err); } finally { r.autoClear = clear; }
  }
  if (!S.readySent) announce();
  after(r);
}

const oopsSeen = new Set();
function oops(where, err) {
  const key = `${where}:${err?.message}`;
  if (oopsSeen.has(key)) return;
  oopsSeen.add(key);
  post('error', { message: `Ballast bridge (${where}): ${err?.message || err}`, where: String(err?.stack || '').split('\n')[1]?.trim() || '' });
}

const snap = (canvas) => { try { return canvas.toDataURL('image/jpeg', 0.88); } catch { return null; } };
// Captures are taken right after a render to the screen (so the drawing buffer is still there).
function after(r) {
  if ((!S.captures.length && !S.noteCapture) || (r.getRenderTarget?.() ?? null) !== null) return;
  const canvas = r.domElement;
  if (S.noteCapture) { S.noteCapture = false; noteFrozen(snap(canvas)); }
  for (const id of S.captures.splice(0)) {
    try { post('capture', { id, data: canvas.toDataURL('image/jpeg', 0.88), w: canvas.width, h: canvas.height }); }
    catch (err) { post('capture', { id, error: err.message }); }
  }
}

function announce() {
  if (!S.parent || !S.scene) { if (S.parent) post('boot', { waiting: true }); return; }
  S.readySent = true;
  post('ready', {
    three: THREE?.REVISION || null, title: document.title, page: location.pathname + location.search,
    player: !!player(), globals: Object.keys(window).filter((k) => /^__[a-z]/i.test(k) && typeof window[k] === 'object' && window[k]).slice(0, 20),
    startPoints: window.__ballast?.startPoints || null, objects: count(S.scene), triggers: triggerList(), clock: !!TIME,
  });
  sendCamera(true);
}

function count(root) { let n = 0; root.traverse(() => { n++; }); return n; }

// three itself, from the game's own copy (the dev server resolves 'three' to the same module).
import('three').then((m) => { THREE = m; }).catch(() => post('error', { message: 'This page has no three.js the bridge can use, so only play mode works.' }));

// ---------------------------------------------------------------------------------------------------
// Overlays

function setupOverlay() {
  if (S.overlay) return;
  const T = THREE;
  S.overlay = new T.Scene();
  S.overlay.name = 'ballast:overlay';
  S.pins = new T.Group(); S.marks = new T.Group(); S.notePins = new T.Group();
  S.overlay.add(S.pins, S.marks, S.notePins);
  S.clip = new T.Plane(new T.Vector3(0, -1, 0), S.cut);
  if (!S.workLight) { S.workLight = new T.AmbientLight(0xffffff, 0); S.workLight.name = 'ballast:work-light'; S.scene.add(S.workLight); }
  if (S.pinList) CMD.markers({ list: S.pinList });
  if (S.markSpec) CMD.highlight(S.markSpec);
  if (S.noteList.length) CMD.notes({ list: S.noteList });
}

function label(text, color = '#ffffff') {
  const T = THREE, c = document.createElement('canvas'), g = c.getContext('2d');
  const font = 'bold 28px system-ui, sans-serif';
  g.font = font;
  const w = Math.ceil(g.measureText(text).width) + 24;
  c.width = w; c.height = 44;
  g.font = font;
  g.fillStyle = 'rgba(10,12,16,0.82)'; g.fillRect(0, 0, w, 44);
  g.fillStyle = color; g.fillRect(0, 0, 6, 44);
  g.fillStyle = '#fff'; g.textBaseline = 'middle'; g.fillText(text, 14, 23);
  const tex = new T.CanvasTexture(c);
  tex.colorSpace = T.SRGBColorSpace;
  const s = new T.Sprite(new T.SpriteMaterial({ map: tex, depthTest: false, depthWrite: false, transparent: true }));
  s.userData.aspect = w / 44;
  s.renderOrder = 1000;
  return s;
}

function beacon(color, height, radius) {
  const T = THREE, g = new T.Group();
  const mat = new T.LineBasicMaterial({ color, depthTest: false, transparent: true, opacity: 0.9 });
  g.add(new T.Line(new T.BufferGeometry().setFromPoints([new T.Vector3(0, 0, 0), new T.Vector3(0, height, 0)]), mat));
  const ring = new T.Mesh(new T.RingGeometry(radius * 0.8, radius, 32), new T.MeshBasicMaterial({ color, depthTest: false, transparent: true, opacity: 0.85, side: T.DoubleSide }));
  ring.rotation.x = -Math.PI / 2; ring.position.y = 0.03;
  g.add(ring);
  for (const o of g.children) o.renderOrder = 999;
  return g;
}

function clearGroup(g) {
  for (const o of [...g.children]) {
    g.remove(o);
    o.traverse((x) => { x.geometry?.dispose?.(); if (x.material) { x.material.map?.dispose?.(); x.material.dispose?.(); } });
  }
}

// Labels keep a steady size on screen.
function scale(cam) {
  const T = THREE, p = new T.Vector3();
  const unit = (o) => (cam.isOrthographicCamera ? (cam.top - cam.bottom) / cam.zoom / 26 : o.getWorldPosition(p).distanceTo(cam.position) * Math.tan((cam.fov * Math.PI) / 360) / 13);
  for (const g of [S.pins, S.marks, S.notePins]) for (const it of g.children) for (const o of it.children) if (o.isSprite) { const u = unit(o); o.scale.set(u * o.userData.aspect, u, 1); }
  if (S.sel && S.selBox) { S.selBox.box.setFromObject(S.sel); }
}

// ---------------------------------------------------------------------------------------------------
// Cameras

function flyCam(game) {
  const T = THREE;
  if (!S.fly) {
    S.fly = new T.PerspectiveCamera(game.fov || 60, game.aspect || 16 / 9, 0.05, 2000);
    S.fly.rotation.order = 'YXZ';
    const p = new T.Vector3(), q = new T.Quaternion();
    game.getWorldPosition(p); game.getWorldQuaternion(q);
    S.fly.position.copy(p);
    const e = new T.Euler().setFromQuaternion(q, 'YXZ');
    S.yaw = e.y; S.pitch = e.x;
  }
  if (game.isPerspectiveCamera) { S.fly.aspect = game.aspect; S.fly.fov = game.fov; }
  S.fly.rotation.set(S.pitch, S.yaw, 0);
  S.fly.updateProjectionMatrix();
  S.fly.updateMatrixWorld();
  return S.fly;
}

function bounds() {
  const T = THREE, box = new T.Box3(), b = new T.Box3();
  S.scene.traverseVisible((o) => {
    if (!o.isMesh || !o.geometry) return;
    if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
    b.copy(o.geometry.boundingBox).applyMatrix4(o.matrixWorld);
    const s = b.getSize(new T.Vector3());
    if (s.x < 600 && s.z < 600 && Number.isFinite(s.x)) box.union(b);   // skip skies and ground planes
  });
  return box.isEmpty() ? null : box;
}

function topCam(game) {
  const T = THREE;
  if (!S.topView) {
    const box = bounds();
    const c = box ? box.getCenter(new T.Vector3()) : (S.fly?.position || new T.Vector3());
    const s = box ? box.getSize(new T.Vector3()) : new T.Vector3(40, 0, 40);
    S.topView = { x: c.x, z: c.z, half: Math.max(8, Math.max(s.x / (game.aspect || 1.6), s.z) / 2 + 2) };
  }
  if (!S.top) { S.top = new T.OrthographicCamera(-1, 1, 1, -1, 0.1, 3000); S.top.up.set(0, 0, -1); }
  const a = game.aspect || (S.renderer.domElement.width / S.renderer.domElement.height) || 1.6, h = S.topView.half;
  Object.assign(S.top, { left: -h * a, right: h * a, top: h, bottom: -h, zoom: 1 });
  S.top.position.set(S.topView.x, 500, S.topView.z);
  S.top.lookAt(S.topView.x, 0, S.topView.z);
  S.top.updateProjectionMatrix();
  S.top.updateMatrixWorld();
  return S.top;
}

const activeCam = () => (S.mode === 'top' ? S.top : S.mode === 'fly' ? S.fly : S.gameCam);

let last = performance.now();
function tick(now) {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  if (S.mode === 'fly' && S.fly && THREE) {
    const T = THREE, k = S.keys, v = new T.Vector3();
    if (k.has('KeyW') || k.has('ArrowUp')) v.z -= 1;
    if (k.has('KeyS') || k.has('ArrowDown')) v.z += 1;
    if (k.has('KeyA') || k.has('ArrowLeft')) v.x -= 1;
    if (k.has('KeyD') || k.has('ArrowRight')) v.x += 1;
    if (k.has('KeyE') || k.has('Space')) v.y += 1;
    if (k.has('KeyQ') || k.has('KeyC')) v.y -= 1;
    if (v.lengthSq()) {
      v.normalize().multiplyScalar(S.speed * dt * (k.has('ShiftLeft') || k.has('ShiftRight') ? 4 : 1));
      v.applyEuler(new T.Euler(0, S.yaw, 0, 'YXZ'));
      S.fly.position.add(v);
    }
  }
  if (now - S.camSent > 250) sendCamera();
  realRaf(tick);
}
realRaf(tick);

function sendCamera(force = false) {
  if (!S.parent || !THREE) return;
  const cam = activeCam();
  const pl = player();
  const key = JSON.stringify([S.mode, vec(cam?.position), round(S.yaw, 2), round(S.pitch, 2), S.topView, vec(pl?.position)]);
  if (!force && key === S.camKey) return;
  S.camKey = key; S.camSent = performance.now();
  post('camera', { mode: S.mode, pos: vec(cam?.getWorldPosition?.(new THREE.Vector3())), yaw: round(S.yaw, 3), pitch: round(S.pitch, 3), top: S.topView, player: vec(pl?.position), cut: S.cut, fog: S.fog, worklight: S.worklight, speed: S.speed });
}

// The player, if the game shows one: window.__ballast.player, or any window.__something with a player.
function player() {
  const b = window.__ballast?.player;
  if (b?.position?.isVector3) return b;
  for (const k of Object.keys(window)) {
    if (!/^__[a-z]/i.test(k)) continue;
    try { const p = window[k]?.player; if (p?.position?.isVector3) return p; } catch { /* getter threw */ }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------
// Input while directing: the game doesn't see it (capture phase, stopped), and pointer lock is let go.

const directing = () => S.mode !== 'play' || S.noting;
const stop = (e) => { e.stopImmediatePropagation(); if (e.cancelable) e.preventDefault(); };
for (const t of ['keydown', 'keyup']) {
  window.addEventListener(t, (e) => {
    if (t === 'keydown' && e.code === S.noteKey && !e.repeat && !isTyping(e)) { stop(e); return CMD.note({ on: !S.noting, from: 'key' }); }
    if (t === 'keydown' && e.code === 'Escape' && S.noting) { stop(e); return CMD.note({ on: false, from: 'key' }); }
    if (!directing()) return;
    stop(e);
    if (t === 'keydown') S.keys.add(e.code); else S.keys.delete(e.code);
    if (t === 'keydown' && e.code === 'KeyF' && S.sel) CMD.focus({ uuid: S.sel.uuid });
    if (t === 'keydown' && e.code === 'Escape') post('escape');
  }, true);
}
window.addEventListener('blur', () => S.keys.clear());
const isTyping = (e) => /^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName || '') || e.target?.isContentEditable;
// Letting go of the mouse for a note isn't the player pausing: the game doesn't hear about it.
document.addEventListener('pointerlockchange', (e) => { if (S.ownUnlock && !document.pointerLockElement) { S.ownUnlock = false; e.stopImmediatePropagation(); } }, true);
// (pointerup is stopped by the pick handler below: a listener here would stop it before it ran.)
for (const t of ['mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu', 'touchstart', 'touchmove', 'touchend']) window.addEventListener(t, (e) => { if (directing()) stop(e); }, true);
window.addEventListener('pointerdown', (e) => {
  if (!directing()) return;
  stop(e);
  S.drag = { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, button: e.button, moved: false };
}, true);
window.addEventListener('pointermove', (e) => {
  if (!directing()) return;
  stop(e);
  const d = S.drag;
  if (S.noting && !d) return hoverAt(e.clientX, e.clientY);
  if (!d) return;
  const dx = e.clientX - d.x, dy = e.clientY - d.y;
  d.x = e.clientX; d.y = e.clientY;
  if (Math.abs(e.clientX - d.sx) + Math.abs(e.clientY - d.sy) > 4) d.moved = true;
  if (S.noting && S.mode === 'play') return;
  if (S.mode === 'fly') {
    S.yaw -= dx * 0.004; S.pitch = Math.max(-1.55, Math.min(1.55, S.pitch - dy * 0.004));
  } else if (S.mode === 'top' && S.topView) {
    const h = S.renderer.domElement.getBoundingClientRect().height || 600;
    const m = (2 * S.topView.half) / h;
    S.topView.x -= dx * m; S.topView.z -= dy * m;
  }
}, true);
window.addEventListener('pointerup', (e) => {
  if (!directing()) return;
  stop(e);
  const d = S.drag;
  S.drag = null;
  if (d && !d.moved && d.button === 0) pickAt(e.clientX, e.clientY, e.shiftKey);
}, true);
window.addEventListener('wheel', (e) => {
  if (!directing()) return;
  stop(e);
  if (S.mode === 'top' && S.topView) S.topView.half = Math.max(2, Math.min(800, S.topView.half * (e.deltaY > 0 ? 1.15 : 1 / 1.15)));
  else if (S.mode === 'fly') S.speed = Math.max(0.5, Math.min(80, S.speed * (e.deltaY > 0 ? 1 / 1.2 : 1.2)));
}, { capture: true, passive: false });

// ---------------------------------------------------------------------------------------------------
// Picking and selection

function shown(o) { for (let x = o; x; x = x.parent) if (!x.visible) return false; return true; }
function namedPath(o) {
  const out = [];
  for (let x = o; x && x !== S.scene; x = x.parent) if (x.name) out.unshift({ uuid: x.uuid, name: x.name, type: x.type });
  return out;
}
function entity(o) { for (let x = o; x && x !== S.scene; x = x.parent) if (x.name) return x; return o; }

// What's under a point on screen: a pin, a piece of the game's page UI, or a thing in a scene (the main
// one, or another scene drawn over it, such as a prop held in hand).
function hitAt(cx, cy) {
  const ui = S.mode === 'play' ? uiAt(cx, cy) : null;
  if (ui) return { ui };
  if (!THREE || !S.scene) return null;
  const T = THREE, cam = activeCam(), canvas = S.renderer.domElement, r = canvas.getBoundingClientRect();
  const ndc = new T.Vector2(((cx - r.left) / r.width) * 2 - 1, -((cy - r.top) / r.height) * 2 + 1);
  const ray = new T.Raycaster();
  ray.setFromCamera(ndc, cam);
  // Pins and markers first: they are what the director placed or asked to see.
  const over = ray.intersectObjects([S.pins, S.marks, S.notePins].filter(Boolean), true).find((h) => h.object.isSprite || h.object.isMesh);
  if (over) {
    let it = over.object; while (it.parent && ![S.pins, S.marks, S.notePins].includes(it.parent)) it = it.parent;
    if (it.userData.note) return { note: it.userData.note };
    if (it.userData.pin) return { pin: it.userData.pin };
    if (it.userData.uuid) return { uuid: it.userData.uuid };
  }
  const meshHit = (h) => (h.object.isMesh || h.object.isInstancedMesh || h.object.isSkinnedMesh) && shown(h.object) && !String(h.object.name).startsWith('ballast:');
  let best = ray.intersectObject(S.scene, true).find((h) => meshHit(h) && !(S.mode === 'top' && S.cut != null && h.point.y > S.cut + 0.01));
  if (S.mode === 'play') {
    for (const [sc, c] of sceneCams) {
      if (sc === S.scene || sc === S.overlay || sc.children.length < 1 || !c) continue;
      const rr = new T.Raycaster(); rr.setFromCamera(ndc, c);
      const h = rr.intersectObject(sc, true).find(meshHit);
      if (h && (!best || h.distance < best.distance)) { best = h; best.otherScene = sc.name || 'a second scene'; }
    }
  }
  return best ? { hit: best } : null;
}

function pickAt(cx, cy, add = false) {
  const got = hitAt(cx, cy);
  if (!got) { S.picked = null; drawRects(); post('pick', { none: true }); return; }
  if (got.note) return post('notepin', { id: got.note });
  if (got.pin) return post('pin', { id: got.pin });
  if (got.uuid) { S.picked = { obj: byUuid(got.uuid) }; drawRects(); return CMD.select({ uuid: got.uuid, report: true }); }
  if (got.ui) { S.picked = { el: got.ui }; select(null); drawRects(); return post('pick', { ui: describeEl(got.ui), add }); }
  const h = got.hit, ent = entity(h.object);
  select(ent);
  S.picked = { obj: ent }; drawRects();
  post('pick', { point: vec(h.point), normal: vec(h.face?.normal), add, ...describe(ent), mesh: h.object.name || h.object.type, path: namedPath(h.object), scene: h.otherScene || null });
}

// The game's page UI under a point: the first element there that shows something (text, an image, a
// control, a coloured box), unless that's the game's canvas.
function uiAt(cx, cy) {
  const canvas = S.renderer?.domElement;
  for (const el of document.elementsFromPoint(cx, cy)) {
    if (el === canvas) return null;
    if (el.closest?.('[data-ballast]') || el === document.body || el === document.documentElement) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || +cs.opacity === 0) continue;
    const own = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
    const painted = (cs.backgroundColor && !/rgba\(0, 0, 0, 0\)|transparent/.test(cs.backgroundColor)) || cs.backgroundImage !== 'none' || parseFloat(cs.borderTopWidth) > 0;
    if (own || painted || /^(IMG|BUTTON|INPUT|SELECT|TEXTAREA|SVG|VIDEO|CANVAS|A|LABEL)$/i.test(el.tagName)) return el;
  }
  return null;
}
function cssPath(el) {
  const parts = [];
  for (let x = el; x && x.nodeType === 1 && x !== document.body && parts.length < 5; x = x.parentElement) {
    if (x.id) { parts.unshift(`#${x.id}`); break; }
    const cls = [...x.classList].slice(0, 2).map((c) => `.${c}`).join('');
    const sib = x.parentElement ? [...x.parentElement.children].filter((c) => c.tagName === x.tagName) : [];
    parts.unshift(`${x.tagName.toLowerCase()}${cls}${sib.length > 1 ? `:nth-of-type(${sib.indexOf(x) + 1})` : ''}`);
  }
  return parts.join(' > ');
}
function describeEl(el) {
  const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
  return { tag: el.tagName.toLowerCase(), id: el.id || '', cls: String(el.className?.baseVal ?? el.className ?? '').slice(0, 120), selector: cssPath(el),
    text: String(el.innerText || el.alt || el.value || el.getAttribute?.('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 200),
    rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }, font: `${cs.fontSize} ${cs.fontFamily.split(',')[0]}`, color: cs.color, background: cs.backgroundColor };
}

// While noting the game is frozen (nothing is drawn), so what's under the mouse and what's picked are
// outlined in the page itself: a box around the element, or around the thing's projected bounds.
let hoverT = 0;
function hoverAt(cx, cy) {
  if (performance.now() - hoverT < 50) return;
  hoverT = performance.now();
  const got = hitAt(cx, cy);
  S.hover = !got ? null : got.ui ? { el: got.ui } : got.hit ? { obj: entity(got.hit.object) } : got.uuid ? { obj: byUuid(got.uuid) } : null;
  drawRects();
}
function screenRect(t) {
  if (t?.el) { const r = t.el.getBoundingClientRect(); return r.width ? r : null; }
  if (!t?.obj || !THREE) return null;
  const T = THREE, box = new T.Box3().setFromObject(t.obj);
  if (box.isEmpty()) return null;
  const cam = activeCam(), cr = S.renderer.domElement.getBoundingClientRect();
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, front = false;
  for (let i = 0; i < 8; i++) {
    const p = new T.Vector3(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).project(cam);
    if (p.z < 1) front = true;
    const sx = cr.left + ((p.x + 1) / 2) * cr.width, sy = cr.top + ((1 - p.y) / 2) * cr.height;
    x0 = Math.min(x0, sx); y0 = Math.min(y0, sy); x1 = Math.max(x1, sx); y1 = Math.max(y1, sy);
  }
  if (!front) return null;
  x0 = Math.max(cr.left, x0); y0 = Math.max(cr.top, y0); x1 = Math.min(cr.right, x1); y1 = Math.min(cr.bottom, y1);
  return x1 > x0 && y1 > y0 ? { left: x0, top: y0, width: x1 - x0, height: y1 - y0 } : null;
}
const layer = (() => {
  let root = null;
  return () => {
    if (root?.isConnected) return root;
    root = document.createElement('div');
    root.dataset.ballast = '1';
    root.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483646;font:600 13px system-ui,sans-serif';
    root.innerHTML = '<div class="b-hover" style="position:fixed;border:2px dashed #ffcc33;border-radius:3px;display:none"></div><div class="b-pick" style="position:fixed;border:2px solid #ffcc33;border-radius:3px;box-shadow:0 0 0 2000px rgba(0,0,0,.18);display:none"></div><div class="b-tag" style="position:fixed;background:#ffcc33;color:#111;padding:2px 7px;border-radius:3px;display:none;max-width:360px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis"></div><div class="b-bar" style="position:fixed;left:50%;top:10px;transform:translateX(-50%);background:rgba(12,14,18,.9);color:#ffcc33;padding:6px 12px;border-radius:6px;display:none"></div>';
    document.documentElement.appendChild(root);
    return root;
  };
})();
function tagOf(t) {
  if (t?.el) { const d = describeEl(t.el); return `UI · ${d.text ? `"${d.text.slice(0, 40)}"` : d.selector}`; }
  if (t?.obj) return t.obj.name || `(${t.obj.type})`;
  return '';
}
function drawRects() {
  const root = layer(), q = (c) => root.querySelector(c);
  const place = (el, r) => { if (!r) { el.style.display = 'none'; return; } Object.assign(el.style, { display: 'block', left: `${r.left - 3}px`, top: `${r.top - 3}px`, width: `${r.width + 6}px`, height: `${r.height + 6}px` }); };
  const show = S.noting;
  const hr = show && S.hover && !(S.picked && (S.hover.el === S.picked.el && S.hover.obj === S.picked.obj)) ? screenRect(S.hover) : null;
  const pr = show && S.picked ? screenRect(S.picked) : null;
  place(q('.b-hover'), hr); place(q('.b-pick'), pr);
  const tag = q('.b-tag'), r = hr || pr, t = hr ? S.hover : S.picked;
  if (r && t) { tag.textContent = tagOf(t); Object.assign(tag.style, { display: 'block', left: `${Math.max(4, r.left)}px`, top: `${r.top > 30 ? r.top - 26 : r.top + r.height + 6}px` }); } else tag.style.display = 'none';
  const bar = q('.b-bar');
  bar.style.display = show ? 'block' : 'none';
  bar.textContent = S.noting ? `Note · ${TIME?.paused ? 'game paused' : 'game running'} · click what it's about · Esc to return` : '';
  document.documentElement.style.cursor = show ? 'crosshair' : '';
}

// Entering a note: take the frame as it is, freeze the game, let go of the mouse. Leaving: the game
// carries on (after a click, if it had the mouse, so it can take it back).
function noteFrozen(frame) {
  clearTimeout(S.noteWait);
  if (!S.noting) return;
  if (S.freeze) TIME?.pause();
  drawRects();
  post('noting', { on: true, frame, sounds: TIME?.sounds?.() || [], triggers: triggerList() });
}
function curtain(on) {
  const root = layer();
  let c = root.querySelector('.b-curtain');
  if (!on) { c?.remove(); return; }
  if (c) return;
  c = document.createElement('div');
  c.className = 'b-curtain';
  c.style.cssText = 'position:fixed;inset:0;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.35);pointer-events:auto;cursor:pointer';
  c.innerHTML = '<div style="background:#ffcc33;color:#111;padding:10px 16px;border-radius:6px">Note left · click to carry on playing</div>';
  c.addEventListener('pointerdown', (e) => {
    e.stopImmediatePropagation(); e.preventDefault();
    const el = S.lockEl; S.lockEl = null;
    curtain(false);
    TIME?.resume();
    try { el?.requestPointerLock?.(); } catch { /* the game will ask again */ }
  }, true);
  root.appendChild(c);
}

// The game's debug triggers (window.__ballast.triggers), reported when they change.
function triggerList() {
  const t = window.__ballast?.triggers;
  if (!t || typeof t !== 'object') return [];
  return Object.entries(t).filter(([, v]) => v && (typeof v === 'function' || typeof v.run === 'function')).slice(0, 60)
    .map(([name, v]) => ({ name, label: String(v.label || name).slice(0, 80), object: v.object ? String(v.object).slice(0, 120) : '', reset: typeof v.reset === 'function' }));
}
setInterval(() => {
  if (!S.parent) return;
  const list = triggerList(), key = JSON.stringify(list);
  if (key !== S.trigKey) { S.trigKey = key; post('triggers', { list }); }
}, 1500);

function describe(o) {
  const T = THREE, box = new T.Box3().setFromObject(o), c = box.getCenter(new T.Vector3()), s = box.getSize(new T.Vector3());
  return { uuid: o.uuid, name: o.name || `(${o.type})`, otype: o.type, pos: vec(o.getWorldPosition(new T.Vector3())), center: vec(c), size: vec(s), children: o.children.length,
    userData: Object.keys(o.userData || {}).length ? JSON.stringify(o.userData).slice(0, 400) : null };
}

function select(o) {
  S.sel = o;
  if (S.selBox) { S.overlay.remove(S.selBox); S.selBox.geometry.dispose(); S.selBox = null; }
  if (o && S.overlay) {
    S.selBox = new THREE.Box3Helper(new THREE.Box3().setFromObject(o), 0xffcc33);
    S.selBox.material.depthTest = false; S.selBox.renderOrder = 998;
    S.overlay.add(S.selBox);
  }
}

const byUuid = (u) => (S.scene ? S.scene.getObjectByProperty('uuid', u) : null);

// ---------------------------------------------------------------------------------------------------
// Commands from Ballast

// The game's own page UI (menus, story cards, HUD) sits over the canvas; while directing it is hidden
// unless the director asks to see it, so the scene is always in view.
function uiShown() {
  let el = document.getElementById('ballast-hide-ui');
  const hide = S.mode !== 'play' && !S.gameUi;
  if (hide && !el) {
    el = document.createElement('style');
    el.id = 'ballast-hide-ui';
    el.textContent = 'body * { visibility: hidden !important; } canvas { visibility: visible !important; }';
    document.head.appendChild(el);
  } else if (!hide && el) el.remove();
}

const CMD = {
  mode({ mode }) {
    if (!['play', 'fly', 'top'].includes(mode)) return;
    if (mode !== 'play') { try { document.exitPointerLock?.(); } catch { /* none */ } }
    if (mode === 'fly' && S.mode === 'play') S.fly = null;   // start the free camera where the game's camera is
    S.mode = mode; S.keys.clear();
    uiShown(); drawRects();
    sendCamera(true);
  },
  view(v) {
    if (v.speed) S.speed = v.speed;
    if (v.fog !== undefined) S.fog = !!v.fog;
    if (v.worklight !== undefined) S.worklight = !!v.worklight;
    if (v.gameUi !== undefined) { S.gameUi = !!v.gameUi; uiShown(); }
    if (v.cut !== undefined) S.cut = v.cut === null ? null : Number(v.cut);
    if (v.top) S.topView = { ...v.top };
    if (v.pos && THREE) {
      if (!S.fly && S.gameCam) flyCam(S.gameCam);
      if (S.fly) { S.fly.position.set(v.pos.x, v.pos.y, v.pos.z); if (v.yaw !== undefined) { S.yaw = v.yaw; S.pitch = v.pitch || 0; } }
    }
    if (v.mode) CMD.mode({ mode: v.mode });
    sendCamera(true);
  },
  // Look at a point from where the camera is (fly) or centre the top view on it.
  look({ at, dist = 6 }) {
    if (!THREE || !at) return;
    const T = THREE, p = new T.Vector3(at.x, at.y, at.z);
    if (S.mode === 'top') { S.topView = { ...(S.topView || { half: 12 }), x: p.x, z: p.z, half: Math.min(S.topView?.half || 12, Math.max(6, dist * 1.5)) }; return sendCamera(true); }
    if (S.mode !== 'fly') CMD.mode({ mode: 'fly' });
    if (!S.fly) flyCam(S.gameCam);
    const from = S.fly.position.clone().sub(p).setY(0);
    if (from.lengthSq() < 0.01) from.set(0, 0, 1);
    from.normalize().multiplyScalar(dist).add(p).setY(p.y + dist * 0.45);
    S.fly.position.copy(from);
    const d = p.clone().sub(from);
    S.yaw = Math.atan2(-d.x, -d.z); S.pitch = Math.atan2(d.y, Math.hypot(d.x, d.z));
    sendCamera(true);
  },
  focus({ uuid }) {
    const o = byUuid(uuid);
    if (!o || !THREE) return;
    const box = new THREE.Box3().setFromObject(o), s = box.getSize(new THREE.Vector3());
    CMD.look({ at: box.getCenter(new THREE.Vector3()), dist: Math.max(2.5, Math.max(s.x, s.y, s.z) * 1.6 + 1.5) });
  },
  select({ uuid, report = false, focus = false }) {
    const o = uuid ? byUuid(uuid) : null;
    select(o);
    if (o && report) post('pick', { ...describe(o), path: namedPath(o) });
    if (o && focus) CMD.focus({ uuid });
  },
  outline({ filter = '' } = {}) {
    if (!S.scene) return post('outline', { nodes: [] });
    const re = filter ? new RegExp(filter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;
    const nodes = [];
    const walk = (o, parent, depth) => {
      for (const c of o.children) {
        if (nodes.length >= 2500) return;
        const named = !!c.name;
        if (named && (!re || re.test(c.name))) nodes.push({ u: c.uuid, n: c.name, t: c.type, p: parent, d: depth, v: c.visible, k: c.children.length });
        walk(c, named ? c.uuid : parent, named ? depth + 1 : depth);
      }
    };
    walk(S.scene, null, 0);
    post('outline', { nodes, total: count(S.scene) });
  },
  // Moment pins: [{ id, label, pos, color }].
  markers({ list = [] }) {
    S.pinList = list;
    if (!S.pins) return;
    clearGroup(S.pins);
    for (const m of list) {
      if (!m.pos) continue;
      const g = beacon(m.color || '#ff5577', 2.2, 0.7);
      const l = label(m.label || 'Moment', m.color || '#ff5577'); l.position.y = 2.5; g.add(l);
      g.position.set(m.pos.x, m.pos.y || 0, m.pos.z);
      g.userData.pin = m.id;
      S.pins.add(g);
    }
  },
  // System markers: everything whose name matches `pattern`; reports what it found and where.
  highlight({ pattern = '', color = '#33ddff', labels = true } = {}) {
    S.markSpec = pattern ? { pattern, color, labels } : null;
    S.markItems = [];
    if (!S.marks || !S.scene) return;
    clearGroup(S.marks);
    if (!pattern) return post('highlighted', { items: [] });
    let re;
    try { re = new RegExp(pattern, 'i'); } catch (err) { return post('error', { message: `Pattern: ${err.message}` }); }
    const T = THREE, found = [];
    const walk = (o) => {
      for (const c of o.children) {
        if (c.name && re.test(c.name)) { found.push(c); continue; }   // a match's own parts aren't counted again
        walk(c);
      }
    };
    walk(S.scene);
    for (const o of found.slice(0, 400)) {
      const box = new T.Box3().setFromObject(o), c = box.isEmpty() ? o.getWorldPosition(new T.Vector3()) : box.getCenter(new T.Vector3());
      const g = beacon(color, 1.6, 0.45);
      g.position.set(c.x, box.isEmpty() ? c.y : box.min.y, c.z);
      if (labels) { const l = label(o.name, color); l.position.y = 1.9; g.add(l); }
      g.userData.uuid = o.uuid;
      S.marks.add(g);
      S.markItems.push({ uuid: o.uuid, name: o.name, pos: vec(c), visible: shown(o) });
    }
    post('highlighted', { items: S.markItems, more: Math.max(0, found.length - 400) });
  },
  // Values to sample twice a second: [{ id, expr }], expressions read in the game's page.
  watch({ list = [] }) {
    S.watches = [];
    for (const w of list.slice(0, 16)) {
      try { S.watches.push({ id: w.id, fn: new Function(`return (${w.expr});`) }); }
      catch (err) { post('error', { message: `Watch "${w.expr}": ${err.message}` }); }
    }
    clearInterval(S.watchTimer);
    if (!S.watches.length) return;
    S.watchTimer = setInterval(() => {
      const vals = {};
      for (const w of S.watches) {
        let v;
        try { v = w.fn(); } catch { v = null; }
        vals[w.id] = typeof v === 'number' ? round(v, 4) : typeof v === 'boolean' ? v : v == null ? null : String(v).slice(0, 80);
      }
      post('values', { t: round(performance.now() / 1000, 2), vals });
    }, 500);
  },
  // Exported constant objects in the game's modules: read them (numbers, booleans and short strings, two
  // levels deep) from the running game, so what's shown is what the game is using right now.
  async tunables({ mods = [] }) {
    const out = [];
    for (const m of mods.slice(0, 40)) {
      try {
        const mod = S.mods.get(m.path) || await import(/* @vite-ignore */ m.path);
        S.mods.set(m.path, mod);
        for (const name of m.names || []) {
          const obj = mod[name];
          if (!obj || typeof obj !== 'object') { out.push({ path: m.path, name, missing: true }); continue; }
          const values = {};
          const flat = (o, pre, depth) => {
            for (const [k, v] of Object.entries(o)) {
              if (typeof v === 'number' || typeof v === 'boolean' || (typeof v === 'string' && v.length < 60)) values[pre + k] = v;
              else if (v && typeof v === 'object' && !Array.isArray(v) && depth < 2) flat(v, `${pre}${k}.`, depth + 1);
            }
          };
          flat(obj, '', 0);
          out.push({ path: m.path, name, values });
        }
      } catch (err) { out.push({ path: m.path, error: err.message }); }
    }
    post('tunables', { mods: out });
  },
  async set({ path, name, key, value }) {
    const mod = S.mods.get(path) || await import(/* @vite-ignore */ path);
    S.mods.set(path, mod);
    let o = mod[name];
    const keys = String(key).split('.');
    for (const k of keys.slice(0, -1)) o = o?.[k];
    if (!o || typeof o !== 'object') throw new Error(`${name}.${key} isn't there`);
    o[keys.at(-1)] = value;
    post('set', { path, name, key, value });
  },
  capture({ id }) {
    // Frozen: nothing is drawn, so the last frame is what's on the canvas.
    if (TIME?.paused && S.renderer) { const data = snap(S.renderer.domElement); return post('capture', { id, data, w: S.renderer.domElement.width, h: S.renderer.domElement.height }); }
    S.captures.push(id);
  },
  // Note mode on or off (from Ballast's button or the note key in the game).
  note({ on, key, freeze, from = 'ballast' }) {
    if (key) S.noteKey = key;
    if (freeze !== undefined) S.freeze = !!freeze;
    if (on === undefined) return;
    if (on && !S.noting) {
      S.noting = true; S.hover = null; S.picked = null; S.keys.clear();
      S.lockEl = document.pointerLockElement || null;
      if (S.lockEl) { S.ownUnlock = true; try { document.exitPointerLock(); } catch { S.ownUnlock = false; } }
      // The frame as the director saw it, then freeze (or freeze now if the game isn't drawing).
      S.noteCapture = !TIME?.paused;
      S.noteWait = setTimeout(() => { S.noteCapture = false; noteFrozen(S.renderer ? snap(S.renderer.domElement) : null); }, 400);
      if (!S.noteCapture) noteFrozen(S.renderer ? snap(S.renderer.domElement) : null);
      drawRects();
    } else if (!on && S.noting) {
      S.noting = false; S.hover = null; S.noteCapture = false; clearTimeout(S.noteWait);
      drawRects();
      if (from === 'key') post('noting', { on: false });
      if (S.lockEl && TIME?.paused) curtain(true);
      else { S.lockEl = null; TIME?.resume(); }
    }
  },
  // Notes left in the level: [{ id, pos, label, color, status }].
  notes({ list = [] }) {
    S.noteList = list;
    if (!S.notePins) return;
    clearGroup(S.notePins);
    for (const n of list) {
      if (!n.pos) continue;
      const g = beacon(n.color || '#ffcc33', 1.4, 0.35);
      const l = label(n.label || 'Note', n.color || '#ffcc33'); l.position.y = 1.65; g.add(l);
      g.position.set(n.pos.x, n.pos.y || 0, n.pos.z);
      g.userData.note = n.id;
      S.notePins.add(g);
    }
  },
  sounds() { post('sounds', { list: TIME?.sounds?.() || [] }); },
  trigger({ name, action = 'run' }) {
    const t = window.__ballast?.triggers?.[name];
    if (!t) return post('triggered', { name, ok: false, error: `The game has no trigger "${name}" (yet).` });
    try {
      if (action === 'reset') { if (typeof t.reset !== 'function') throw new Error('It has no reset.'); t.reset(); }
      else (typeof t === 'function' ? t : t.run).call(t);
      post('triggered', { name, action, ok: true });
    } catch (err) { post('triggered', { name, action, ok: false, error: err.message }); }
  },
  teleport({ pos }) {
    if (typeof window.__ballast?.teleport === 'function') { window.__ballast.teleport(pos); return post('teleported', { pos }); }
    const p = player();
    if (!p) return post('error', { message: 'This game shows no player to move (window.__ballast.player).' });
    p.position.x = pos.x; p.position.z = pos.z;
    if (pos.y !== undefined && pos.keepY !== true) p.position.y = Math.max(p.position.y, pos.y);
    post('teleported', { pos: vec(p.position) });
  },
  reload() { location.reload(); },
};
window.__ballastBridge = { version: 1, state: S, CMD };
post('boot', {});

// Ballast director head script. Ballast's Direct tab injects this as the first script of a web game's
// dev-server pages (never into the repo or its builds), so it runs before any of the game's code:
//   - three.js announces its scenes and renderers to __THREE_DEVTOOLS__; they are kept for the bridge.
//   - the game's clock can be frozen while the director writes a note: its animation frames are held,
//     performance.now stops (so no time has passed when it resumes), and its audio is suspended.
//   - the sounds the game is playing are known (file, loop, how long), for notes about audio.
(function () {
  'use strict';
  var W = window;
  W.__THREE_DEVTOOLS__ = W.__THREE_DEVTOOLS__ || new EventTarget();
  W.__ballastSeen = [];
  W.__THREE_DEVTOOLS__.addEventListener('observe', function (e) { W.__ballastSeen.push(e.detail); });

  var rAF = W.requestAnimationFrame.bind(W), cAF = W.cancelAnimationFrame.bind(W), pnow = performance.now.bind(performance);
  var T = {
    paused: false, since: 0, lost: 0, held: [], heldId: 0, ctxs: [], media: new Set(), resumeCtx: [], resumeMedia: [],
    raf: rAF, now: pnow,
  };
  // Time as the game sees it: real time minus the time spent paused.
  var gameNow = function () { return pnow() - T.lost - (T.paused ? pnow() - T.since : 0); };
  performance.now = gameNow;
  W.requestAnimationFrame = function (cb) {
    if (T.paused) { var id = -(++T.heldId); T.held.push({ id: id, cb: cb }); return id; }
    return rAF(function () {
      if (T.paused) { T.held.push({ id: -(++T.heldId), cb: cb }); return; }
      cb(gameNow());
    });
  };
  W.cancelAnimationFrame = function (id) {
    if (id < 0) { T.held = T.held.filter(function (h) { return h.id !== id; }); return; }
    cAF(id);
  };

  // Audio: every AudioContext the game makes, and every media element it plays.
  ['AudioContext', 'webkitAudioContext'].forEach(function (k) {
    var A = W[k];
    if (!A) return;
    var B = class extends A { constructor(a) { super(a); T.ctxs.push(this); } };
    try { Object.defineProperty(B, 'name', { value: A.name }); } catch (e) { /* fine */ }
    W[k] = B;
  });
  var play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () { T.media.add(this); return play.apply(this, arguments); };

  // Which file each decoded sound came from: fetch → arrayBuffer → decodeAudioData (three's AudioLoader).
  var bufUrl = new WeakMap(), audioUrl = new WeakMap(), playing = new Set();
  var ab = Response.prototype.arrayBuffer;
  Response.prototype.arrayBuffer = function () {
    var url = this.url;
    return ab.call(this).then(function (b) { try { bufUrl.set(b, url); } catch (e) { /* fine */ } return b; });
  };
  var BAC = W.BaseAudioContext || W.AudioContext;
  if (BAC && BAC.prototype.decodeAudioData) {
    var dec = BAC.prototype.decodeAudioData;
    BAC.prototype.decodeAudioData = function (data, ok, fail) {
      var url = bufUrl.get(data) || '';
      var tag = function (buf) { if (buf && url) audioUrl.set(buf, url); return buf; };
      var p = dec.call(this, data, ok ? function (b) { ok(tag(b)); } : undefined, fail);
      return p && p.then ? p.then(tag) : p;
    };
  }
  if (W.AudioBufferSourceNode) {
    var start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function () {
      var node = this, rec = { node: node, at: pnow() };
      playing.add(rec);
      node.addEventListener('ended', function () { playing.delete(rec); });
      return start.apply(this, arguments);
    };
  }
  T.sounds = function () {
    var out = new Map();
    var add = function (url, loop, dur, since) {
      var name = String(url || '(generated)').replace(location.origin, '');
      var o = out.get(name) || { file: name, loop: false, count: 0, seconds: dur ? Math.round(dur * 10) / 10 : null, playingFor: 0 };
      o.count++; o.loop = o.loop || !!loop; o.playingFor = Math.max(o.playingFor, Math.round(since / 100) / 10);
      out.set(name, o);
    };
    playing.forEach(function (r) {
      var n = r.node, b = n.buffer;
      if (!b) return;
      if (!n.loop && pnow() - r.at > b.duration * 1000 / (n.playbackRate.value || 1) + 250) { playing.delete(r); return; }
      add(audioUrl.get(b), n.loop, b.duration, pnow() - r.at);
    });
    T.media.forEach(function (m) { if (!m.paused && !m.ended) add(m.currentSrc || m.src, m.loop, m.duration, m.currentTime * 1000); });
    return Array.from(out.values()).slice(0, 20);
  };

  T.pause = function () {
    if (T.paused) return;
    T.paused = true; T.since = pnow();
    T.resumeCtx = T.ctxs.filter(function (c) { return c.state === 'running'; });
    T.resumeCtx.forEach(function (c) { try { c.suspend(); } catch (e) { /* fine */ } });
    T.resumeMedia = [];
    T.media.forEach(function (m) { if (!m.paused) { T.resumeMedia.push(m); m.pause(); } });
  };
  T.resume = function () {
    if (!T.paused) return;
    T.lost += pnow() - T.since;
    T.paused = false;
    T.resumeCtx.forEach(function (c) { try { c.resume(); } catch (e) { /* fine */ } });
    T.resumeMedia.forEach(function (m) { try { m.play(); } catch (e) { /* fine */ } });
    var held = T.held; T.held = [];
    held.forEach(function (h) { W.requestAnimationFrame(h.cb); });
  };
  W.__ballastTime = T;
})();

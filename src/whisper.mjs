// Local Whisper (whisper.cpp) for Director Review. Far more accurate than the browser's recognizer,
// and the audio never leaves this PC. Ballast starts whisper-server on demand (the model loads in
// a few seconds) and stops it after a quiet spell so it isn't holding GPU memory while you play.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFile } from 'node:child_process';
import { HOME } from './store.mjs';

const DIR = path.join(HOME, 'whisper');
const PORT = Number(process.env.BALLAST_WHISPER_PORT || 4478);
const IDLE_MS = 15 * 60e3;
// While a game you're playtesting (or a Blender render) keeps the GPU busy, a phrase can wait half a
// minute for it. So a phrase the GPU hasn't answered quickly goes to a second Whisper that runs on the
// processor: a few seconds a phrase whatever the GPU is doing. For a minute after that, phrases go
// straight to the processor, then the GPU gets another try.
const SLOW_MS = 2500;
const SLOW_FOR_MS = 60e3;
let gpuSlowUntil = 0;
let lastError = '';

const servers = {
  gpu: { name: 'gpu', port: PORT, args: [], threads: () => Math.max(4, Math.min(8, os.cpus().length >> 1)), log: 'server.log', proc: null, ready: null, idle: null },
  cpu: { name: 'cpu', port: Number(process.env.BALLAST_WHISPER_CPU_PORT || PORT + 2), args: ['-ng'], threads: () => Math.max(4, Math.min(12, os.cpus().length - 4)), log: 'server-cpu.log', proc: null, ready: null, idle: null },
};
const url = (s) => `http://127.0.0.1:${s.port}`;

function find(dir, test, depth = 3) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const e of entries) if (e.isFile() && test(e.name)) return path.join(dir, e.name);
  if (depth > 0) for (const e of entries) if (e.isDirectory()) { const hit = find(path.join(dir, e.name), test, depth - 1); if (hit) return hit; }
  return null;
}

function locate() {
  const exe = find(path.join(DIR, 'bin'), (n) => /^whisper-server(\.exe)?$/i.test(n));
  const model = find(path.join(DIR, 'models'), (n) => /^ggml-.+\.bin$/i.test(n), 0);
  // Optional voice activity detection (Silero): only stretches with a voice are transcribed, so
  // game audio and music can't be turned into made-up speech.
  const vad = find(path.join(DIR, 'vad'), (n) => /^ggml-silero.+\.bin$/i.test(n), 0);
  return { exe, model, vad };
}

export function info() {
  const { exe, model, vad } = locate();
  return { installed: !!(exe && model), running: !!servers.gpu.proc, onProcessor: !!servers.cpu.proc, gpuBusy: Date.now() < gpuSlowUntil, model: model ? path.basename(model) : null, vad: vad ? path.basename(vad) : null, error: lastError };
}

function start(s = servers.gpu) {
  if (s.ready) return s.ready;
  const { exe, model } = locate();
  if (!exe || !model) return Promise.reject(Object.assign(new Error(`Whisper isn't installed (expected it under ${DIR}).`), { status: 400 }));
  lastError = '';
  const log = fs.createWriteStream(path.join(DIR, s.log));
  // -sns drops non-speech tokens ("[music]", "(laughs)"); the CUDA build uses the GPU unless -ng.
  s.proc = spawn(exe, ['-m', model, '--host', '127.0.0.1', '--port', String(s.port), '-t', String(s.threads()), '-sns', ...s.args], { cwd: path.dirname(exe), windowsHide: true });
  let tail = '';
  const keep = (d) => { log.write(d); tail = (tail + d).slice(-2000); };
  s.proc.stdout.on('data', keep);
  s.proc.stderr.on('data', keep);
  const child = s.proc;
  s.proc.on('exit', (code) => {
    if (s.proc === child) { s.proc = null; s.ready = null; }
    if (code) lastError = `whisper-server${s.name === 'cpu' ? ' (processor)' : ''} exited (${code}): ${tail.trim().split('\n').slice(-3).join(' ')}`;
    log.end();
  });
  s.proc.on('error', (err) => { lastError = err.message; });
  s.ready = (async () => {
    const until = Date.now() + 90e3;
    while (Date.now() < until) {
      if (!s.proc || s.proc !== child) throw new Error(lastError || 'whisper-server stopped while loading.');
      try {
        const res = await fetch(`${url(s)}/health`);
        if (res.status !== 503) return; // 503 means it's still loading the model
      } catch { /* not listening yet */ }
      await new Promise((r) => setTimeout(r, 300));
    }
    halt(s);
    throw new Error('Whisper took too long to load its model.');
  })();
  s.ready.catch(() => { s.ready = null; });
  return s.ready;
}

function halt(s) {
  clearTimeout(s.idle);
  if (s.proc) { try { s.proc.kill(); } catch { /* gone */ } }
  s.proc = null;
  s.ready = null;
}
export function stop() {
  for (const s of Object.values(servers)) halt(s);
}
process.on('exit', stop);

// Each Whisper stops after a quiet spell, so it isn't holding GPU memory (or 1 GB of RAM) while you play.
function touch(s = servers.gpu) {
  clearTimeout(s.idle);
  s.idle = setTimeout(() => halt(s), IDLE_MS);
}

// Loads the model ahead of the first phrase, so the first line doesn't wait on it.
export function warm() {
  touch(servers.gpu);
  start(servers.gpu).catch(() => {});
  if (Date.now() < gpuSlowUntil) { touch(servers.cpu); start(servers.cpu).catch(() => {}); }
  return info();
}

async function infer(s, makeForm) {
  touch(s);
  await start(s);
  s.inflight = (s.inflight || 0) + 1;
  try {
    const res = await fetch(`${url(s)}/inference`, { method: 'POST', body: makeForm() });
    const out = await res.json().catch(() => ({}));
    if (!res.ok || out.error) throw new Error(`Whisper: ${out.error || res.statusText}`);
    touch(s);
    return { out, on: s.name };
  } finally { s.inflight--; }
}

// One phrase: the GPU when it's free, the processor when the GPU is busy, and whichever answers first
// while that's being found out. While the GPU is busy it only gets a phrase when it has nothing queued,
// so its queue can't grow behind a game; a quick answer from it ends the busy spell.
async function phrase(makeForm) {
  const { gpu, cpu } = servers;
  const timed = () => { const t0 = Date.now(); return infer(gpu, makeForm).then((r) => { if (Date.now() - t0 < SLOW_MS) gpuSlowUntil = 0; return r; }); };
  const first = (tries) => Promise.any(tries).catch((e) => { throw e.errors?.[0] || e; });
  if (Date.now() < gpuSlowUntil) return first([infer(cpu, makeForm), ...(gpu.inflight ? [] : [timed()])]);
  touch(gpu);
  await start(gpu); // loading the model isn't the GPU being busy
  const onGpu = timed();
  let timer;
  const late = await Promise.race([onGpu.then(() => false, () => false), new Promise((r) => { timer = setTimeout(() => r(true), SLOW_MS); })]);
  clearTimeout(timer);
  if (!late) return onGpu;
  gpuSlowUntil = Date.now() + SLOW_FOR_MS;
  console.log('[voice] the GPU is busy (a game or a render?), so phrases go to Whisper on the processor too for a minute');
  return first([onGpu, infer(cpu, makeForm)]);
}

// Whisper invents these on breaths, game audio and silence.
const NOISE = /^(?:\[[^\]]*\]|\([^)]*\)|\*[^*]*\*|you|thank you\.?|thanks for watching!?|bye\.?|\.+|…)$/i;

// With the Silero VAD model, recordings go through whisper-cli, which transcribes only the
// stretches with a voice (the server crashes when VAD finds no speech, so it isn't used there).
function transcribeWithVad(file, { lang, prompt, exe, model, vad }) {
  const cli = path.join(path.dirname(exe), process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli');
  const outBase = path.join(path.dirname(file), `vad-${Date.now().toString(36)}`);
  const args = ['-m', model, '-f', file, '-l', lang, '--vad', '-vm', vad, '-vsd', '300', '-vp', '120', '-sns', '-oj', '-of', outBase, '-np'];
  if (prompt) args.push('--prompt', prompt.slice(-400));
  return new Promise((resolve, reject) => {
    execFile(cli, args, { cwd: path.dirname(cli), windowsHide: true, timeout: 30 * 60e3, maxBuffer: 32 * 1024 * 1024 }, (err, _out, stderr) => {
      const json = `${outBase}.json`;
      try {
        if (err && !fs.existsSync(json)) throw new Error(`whisper-cli: ${String(stderr || err.message).trim().split('\n').slice(-2).join(' ')}`);
        const out = JSON.parse(fs.readFileSync(json, 'utf8'));
        resolve((out.transcription || []).map((s) => ({ start: (s.offsets?.from ?? 0) / 1000, end: (s.offsets?.to ?? 0) / 1000, text: String(s.text || '').replace(/\s+/g, ' ').trim() })));
      } catch (e) { reject(e); } finally { fs.rmSync(json, { force: true }); }
    });
  });
}

// A whole recording (a playtest video's commentary): timestamped segments, in seconds.
export async function transcribeFile(file, { lang = 'en', prompt = '' } = {}) {
  const found = locate();
  if (found.vad && found.exe && found.model && fs.existsSync(path.join(path.dirname(found.exe), process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli'))) {
    const segs = await transcribeWithVad(file, { lang, prompt, ...found });
    const kept = segs.filter((s) => s.text && !NOISE.test(s.text));
    kept.vad = true;
    return kept;
  }
  touch(servers.gpu);
  await start(servers.gpu);
  const form = new FormData();
  form.append('file', await fs.openAsBlob(file, { type: 'audio/wav' }), 'audio.wav');
  form.append('response_format', 'verbose_json');
  form.append('temperature', '0.0');
  form.append('language', lang);
  if (prompt) form.append('prompt', prompt.slice(-900));
  const res = await fetch(`${url(servers.gpu)}/inference`, { method: 'POST', body: form });
  const out = await res.json().catch(() => ({}));
  if (!res.ok || out.error) throw new Error(`Whisper: ${out.error || res.statusText}`);
  touch(servers.gpu);
  // whisper.cpp reports start/end in seconds (OpenAI style) or t0/t1 in centiseconds.
  const segs = (out.segments || []).map((s) => ({
    start: s.start ?? (s.t0 ?? 0) / 100,
    end: s.end ?? (s.t1 ?? 0) / 100,
    text: String(s.text || '').replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim(),
  })).filter((s) => s.text && !NOISE.test(s.text));
  // Over music and game audio Whisper hallucinates speech with full confidence (its own
  // no-speech and log-prob scores stay clean), typically one line looping. If a big share of the
  // lines are repeats, the whole transcript is marked unreliable; repeats are dropped either way.
  const seen = new Map();
  let repeats = 0;
  const kept = segs.filter((s) => {
    const key = s.text.toLowerCase().replace(/[^a-z0-9 ]/g, '').trim();
    const n = (seen.get(key) || 0) + 1;
    seen.set(key, n);
    if (n > 1) repeats++;
    return n === 1;
  });
  kept.unreliable = segs.length >= 6 && repeats / segs.length > 0.3;
  return kept;
}

export async function transcribe({ audio, lang = 'en', prompt = '' }) {
  if (!audio) throw Object.assign(new Error('No audio.'), { status: 400 });
  const wav = Buffer.from(audio, 'base64');
  const heard = level(wav);
  // The last phrase stays on disk (overwritten each time), so a voice that comes back empty can be played back.
  try { fs.writeFileSync(path.join(DIR, 'last-phrase.wav'), wav); } catch { /* diagnostics only */ }
  const makeForm = () => {
    const form = new FormData();
    form.append('file', new Blob([wav], { type: 'audio/wav' }), 'phrase.wav');
    form.append('response_format', 'json');
    form.append('temperature', '0.0');
    form.append('temperature_inc', '0.2');
    form.append('language', /^[a-z]{2}$/.test(lang) ? lang : 'en');
    if (prompt) form.append('prompt', prompt.slice(-900));
    return form;
  };
  const t0 = Date.now();
  const { out, on } = await phrase(makeForm);
  const raw = String(out.text || '').replace(/\s+/g, ' ').trim();
  const text = raw.replace(/\[[^\]]*\]|\((?:music|laughs?|applause|silence|inaudible)[^)]*\)/gi, ' ').replace(/\s+/g, ' ').trim();
  const kept = NOISE.test(text) ? '' : text;
  const took = (Date.now() - t0) / 1000;
  console.log(`[voice] ${heard.secs.toFixed(1)}s phrase, loudest ${heard.peak.toFixed(2)}, average ${heard.rms.toFixed(3)} -> ${kept ? `${kept.length} chars` : `nothing kept (Whisper said ${JSON.stringify(raw.slice(0, 60))})`} in ${took.toFixed(1)}s on the ${on === 'cpu' ? 'processor' : 'GPU'}`);
  return { text: kept, raw: kept ? undefined : raw, secs: heard.secs, peak: heard.peak, took, on };
}

// How long and how loud a 16-bit mono WAV is (0..1): tells a silent or muted mic from one Whisper misheard.
function level(wav) {
  const data = wav.length > 44 ? wav.subarray(44) : Buffer.alloc(0);
  const n = Math.floor(data.length / 2);
  let peak = 0, sum = 0;
  for (let i = 0; i < n; i++) { const s = Math.abs(data.readInt16LE(i * 2)) / 32768; if (s > peak) peak = s; sum += s * s; }
  return { secs: n / 16000, peak, rms: n ? Math.sqrt(sum / n) : 0 };
}

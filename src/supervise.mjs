#!/usr/bin/env node
// Keeps Ballast running. Starts the server and starts it again whenever it stops, for any reason,
// and records each stop in ~/.ballast/crash.log: the time, the exit code and the last lines the
// server printed to stderr, so a crash leaves evidence instead of a dead page. The server's own
// output goes to ~/.ballast/server.log and server.err.log, each line stamped with the time.
//   npm start                 (opens the browser on the first start)
//   node src/supervise.mjs --no-open
// Ctrl+C (or closing it) stops the server too.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HOME = path.resolve(process.env.BALLAST_HOME || path.join(os.homedir(), '.ballast'));
fs.mkdirSync(HOME, { recursive: true });
const server = path.join(path.dirname(fileURLToPath(import.meta.url)), 'server.mjs');
const out = fs.createWriteStream(path.join(HOME, 'server.log'), { flags: 'a' });
const err = fs.createWriteStream(path.join(HOME, 'server.err.log'), { flags: 'a' });
const crashLog = path.join(HOME, 'crash.log');
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const args = process.argv.slice(2);

let child = null;
let stopping = false;
let starts = 0;
let recent = []; // stops in the last 10 minutes, for the backoff

function lines(stream, sink, keep) {
  let partial = '';
  stream.on('data', (chunk) => {
    const text = partial + chunk.toString();
    const parts = text.split(/\r?\n/);
    partial = parts.pop();
    for (const l of parts) {
      sink.write(`${stamp()}  ${l}\n`);
      if (keep) { keep.push(l); if (keep.length > 60) keep.shift(); }
    }
  });
}

function start() {
  starts++;
  // Only the first start may open the browser; restarts reuse the tab that's open.
  const a = starts > 1 && !args.includes('--no-open') ? [...args, '--no-open'] : args;
  const tail = [];
  const began = Date.now();
  child = spawn(process.execPath, [server, ...a], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env, windowsHide: true });
  lines(child.stdout, out, null);
  lines(child.stderr, err, tail);
  out.write(`${stamp()}  [supervisor] Ballast started (pid ${child.pid}${starts > 1 ? `, restart ${starts - 1}` : ''})\n`);
  child.on('exit', (code, signal) => {
    if (stopping) return;
    const ranFor = Math.round((Date.now() - began) / 1000);
    fs.appendFileSync(crashLog, `\n=== ${stamp()}  Ballast stopped: exit code ${code ?? '-'}${signal ? `, signal ${signal}` : ''}, after ${ranFor}s ===\n${tail.slice(-40).join('\n') || '(nothing on stderr)'}\n`);
    const now = Date.now();
    recent = recent.filter((t) => now - t < 10 * 60e3);
    recent.push(now);
    // A server that keeps falling over right away (a port in use, a broken file) is retried slowly.
    const wait = recent.length > 5 ? 60e3 : 3e3;
    out.write(`${stamp()}  [supervisor] Ballast stopped (code ${code ?? '-'}); starting it again in ${wait / 1000}s. Details in crash.log.\n`);
    setTimeout(start, wait);
  });
}

function stop() {
  stopping = true;
  if (child && child.exitCode === null) child.kill();
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
process.on('SIGHUP', stop);

// Already running (started at sign-in, or from another window)? Then this copy steps aside, so two
// never fight over the port.
const port = Number(process.env.BALLAST_PORT || args.find((a) => /^\d+$/.test(a)) || 4477);
const req = (await import('node:http')).get({ host: '127.0.0.1', port, path: '/', timeout: 2000 }, (res) => {
  res.resume();
  console.log(`Ballast is already running at http://127.0.0.1:${port}. Nothing to start.`);
  process.exit(0);
});
req.on('timeout', () => req.destroy());
req.on('error', () => {
  console.log(`Ballast supervisor: keeps Ballast running and restarts it if it stops. Logs and crash.log are in ${HOME}`);
  start();
});

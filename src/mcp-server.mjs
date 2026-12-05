#!/usr/bin/env node
// Stdio MCP server that each agent's Claude Code session launches. It exposes the
// shared board and director feed as tools and forwards every call to Ballast.
import readline from 'node:readline';

const { BALLAST_URL, BALLAST_AGENT_ID, BALLAST_KEY } = process.env;

const task = { type: 'integer', description: 'Task number, e.g. 12 for #12' };
const TOOLS = [
  {
    name: 'board_list',
    description: 'List the shared task board for this game. Default shows open, claimed and blocked tasks plus the most recent done ones.',
    inputSchema: {
      type: 'object',
      properties: { status: { type: 'string', enum: ['active', 'open', 'claimed', 'blocked', 'done', 'all'] } },
    },
  },
  {
    name: 'board_add',
    description: 'Add a task to the shared board so any agent (including you) can claim it. One concrete, verifiable outcome per task. Tag the title, e.g. "[gameplay] Double jump".',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        detail: { type: 'string', description: 'What done looks like, relevant files, the director wording that matters.' },
      },
      required: ['title'],
    },
  },
  {
    name: 'board_claim',
    description: 'Claim an open task before working on it. You can hold one task at a time.',
    inputSchema: { type: 'object', properties: { task_id: task }, required: ['task_id'] },
  },
  {
    name: 'board_done',
    description: 'Mark your task done once the work has landed. The summary goes to the director feed.',
    inputSchema: {
      type: 'object',
      properties: { task_id: task, summary: { type: 'string', description: 'What changed and how to see it in game.' } },
      required: ['task_id', 'summary'],
    },
  },
  {
    name: 'board_block',
    description: 'Give a task back as blocked, with the reason and what you need.',
    inputSchema: {
      type: 'object',
      properties: { task_id: task, reason: { type: 'string' } },
      required: ['task_id', 'reason'],
    },
  },
  {
    name: 'post_update',
    description: "Post a short update to the director's feed: a milestone, a decision you made, an assumption.",
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  {
    name: 'publish_artifact',
    description: "Put something on the director's artifact shelf for review: HTML prototypes, mockups, design docs, screenshots, videos, reports. Pass `path` to an existing file or folder (a folder with index.html is shown as a web page), `content` plus `filename` to write a new file, or `url` with a claude.ai artifact link you published so Ballast tracks it and its comments.",
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        url: { type: 'string', description: 'A claude.ai artifact link (https://claude.ai/artifact/...).' },
        path: { type: 'string', description: 'File or folder, absolute or relative to your working directory.' },
        content: { type: 'string' },
        filename: { type: 'string', description: 'With content, e.g. "combat-pass-notes.md" or "hud-mock.html".' },
        description: { type: 'string', description: 'One or two lines on what to look at.' },
        discipline: { type: 'string', enum: ['gameplay', 'art', 'audio', 'backend'], description: "Which department review it belongs to. Defaults to your current task's." },
      },
      required: ['title'],
    },
  },
  {
    name: 'claude_artifacts',
    description: "List this game's tracked claude.ai artifacts (design docs, director review pages, trackers) with Ballast's latest summary of each and its open comment threads.",
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'read_claude_artifact',
    description: "Read Ballast's latest copy of a tracked claude.ai artifact: summary, live data, comment threads, and the page text when available. Works for artifacts owned by any of the team's accounts.",
    inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
  },
  {
    name: 'suggest_brief',
    description: 'Propose a game brief (pillars, platform, art direction, current state, next playable). The director accepts or ignores it.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  {
    name: 'open_delegate',
    description: "Open a delegate chat: a new, fully capable Claude chat (every tool, the board, its own branch starting from yours) that works on part of your job at the same time as you, on whichever account has the most headroom. It reports back to you as a message when done; you then merge its branch. Use it for substantial independent parts; use subagents for small quick pieces.",
    inputSchema: {
      type: 'object',
      properties: {
        brief: { type: 'string', description: 'Self-contained: the goal, files or systems involved, what done looks like, what not to touch.' },
        name: { type: 'string', description: 'Optional short name, e.g. "Nat1-props".' },
        role: { type: 'string' },
        task_ids: { type: 'array', items: { type: 'integer' }, description: 'Board tasks to hand over (open ones, or ones you hold).' },
      },
      required: ['brief'],
    },
  },
  {
    name: 'delegate_done',
    description: 'Delegate chats only: report back to the chat that opened you when your brief is done. Include what changed, how to check it, and anything needed before merging. Closes this chat.',
    inputSchema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
  },
  {
    name: 'list_delegates',
    description: 'Your delegate chats, their status, what they hold, and their reports.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'message_delegate',
    description: 'Send a message to one of your open delegate chats (more context, a change of plan, an answer).',
    inputSchema: { type: 'object', properties: { name: { type: 'string' }, text: { type: 'string' } }, required: ['name', 'text'] },
  },
  {
    name: 'reference_targets',
    description: "The director's quality targets: reference images (or clips) that set the quality bar per department. With no arguments, returns the ones matching your current task. Open the returned files with Read.",
    inputSchema: {
      type: 'object',
      properties: {
        subject: { type: 'string', description: 'What you are working on, e.g. "barrels" or "lantern lighting".' },
        discipline: { type: 'string', enum: ['gameplay', 'art', 'audio', 'backend'] },
      },
    },
  },
  {
    name: 'source_files',
    description: "Files people made for this game (advanced pipeline): textures, drawings, 3D models (FBX and others), sounds, music, scripts. Each says whether to use it as it is, build from it, or only reference it. With no arguments, the ones matching your current task. Open them with Read; credit any you use in CREDITS.md.",
    inputSchema: {
      type: 'object',
      properties: {
        subject: { type: 'string', description: 'What you are working on, e.g. "barrel" or "title music".' },
        kind: { type: 'string', enum: ['texture', 'drawing', 'model', 'audio', 'music', 'image', 'video', 'script', 'other'] },
        all: { type: 'boolean', description: 'Every source file, not just the ones matching your task.' },
      },
    },
  },
  {
    name: 'moments_catalog',
    description: "The director's catalog of moments (story beats, player moments, set pieces, dialogue, Easter eggs) and where each belongs. Check it before building or changing a level or section, so you leave room for them.",
    inputSchema: { type: 'object', properties: { place: { type: 'string', description: 'A level, section or place, e.g. "the mine". Leave out for all.' } } },
  },
  {
    name: 'task_dept_note',
    description: "Break a department note from the director (e.g. \"D3\") into board tasks. Creates the tasks for the whole team, links them to the note and marks the note TASKED; it's archived automatically once they're all done.",
    inputSchema: {
      type: 'object',
      properties: {
        note_id: { type: 'string', description: 'The note reference, e.g. "D3".' },
        tasks: {
          type: 'array',
          items: { type: 'object', properties: { title: { type: 'string' }, detail: { type: 'string', description: 'What done looks like.' } }, required: ['title'] },
        },
      },
      required: ['note_id', 'tasks'],
    },
  },
  {
    name: 'ask_director',
    description: "Put a question in the Director's Inbox. It never blocks: say what you're assuming, carry on with that assumption, and move to the next task when this one is done. The answer arrives later as a message.\n\nThe director judges look and feel, not code. They don't know file names, systems or task numbers, and they read the Inbox cold, between play sessions. Every field must stand on its own in player-facing words: where in the game, what the player sees, hears or feels, and what changes with each option. Never mention files, functions, variables or code. Attach a screenshot or short clip whenever the question is about something visible or audible.",
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'The decision in one plain sentence, e.g. "Should the ghost screen stay dark, or lighten so names are readable?"' },
        context: { type: 'string', description: "Where this is in the game and what the player experiences right now (2 to 5 sentences). How you got here, and why it matters for feel. No file names or code." },
        options: { type: 'array', items: { type: 'string' }, description: 'The 2 to 4 realistic choices, each with what the player would notice, e.g. "Lighten the overlay: names readable, but the death moment feels less heavy".' },
        assumption: { type: 'string', description: "Which option you're going with until you hear back, and why, in one or two sentences." },
        screenshot: { type: 'string', description: 'Optional path to a screenshot, GIF, video or audio clip that shows what the question is about.' },
      },
      required: ['question', 'context', 'assumption'],
    },
  },
  {
    name: 'ballast_settings',
    description: "See or change Ballast's own settings for this game: the build command, build output folder, build timeout and check command. With no arguments it shows the current values and where Ballast runs them. Change one only when it is the cause of a failure (e.g. the build fails because the command or output folder is wrong, not because of the code); the director sees every change in the feed and can undo it.",
    inputSchema: {
      type: 'object',
      properties: {
        set: {
          type: 'object',
          description: 'The settings to change, e.g. {"build.command": "build.cmd -Config Development", "build.outputPath": "builds"}.',
          properties: {
            'build.command': { type: 'string' },
            'build.outputPath': { type: 'string' },
            'build.timeoutMin': { type: 'number' },
            checkCommand: { type: 'string' },
          },
          additionalProperties: false,
        },
        why: { type: 'string', description: 'One or two sentences for the director: what was wrong and why this fixes it.' },
      },
    },
  },
  {
    name: 'read_notes',
    description: 'Read the most recent director notes for this game.',
    inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 30 } } },
  },
];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

async function callBallast(name, args) {
  const res = await fetch(`${BALLAST_URL}/agent-api/${name}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-ballast-key': BALLAST_KEY },
    body: JSON.stringify({ agentId: BALLAST_AGENT_ID, args }),
  });
  const body = await res.json().catch(() => ({ error: `Ballast returned HTTP ${res.status}` }));
  if (!res.ok || body.error) throw new Error(body.error || `HTTP ${res.status}`);
  return body.result;
}

async function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined) return; // notifications need no reply
  try {
    switch (method) {
      case 'initialize':
        return send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion || '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'ballast', version: '0.1.0' },
          },
        });
      case 'ping':
        return send({ jsonrpc: '2.0', id, result: {} });
      case 'tools/list':
        return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      case 'tools/call': {
        try {
          const text = await callBallast(params.name, params.arguments || {});
          return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: String(text) }] } });
        } catch (err) {
          const reason = err.cause?.code === 'ECONNREFUSED' ? 'Ballast is not running.' : err.message;
          return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: reason }], isError: true } });
        }
      }
      default:
        return send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (err) {
    send({ jsonrpc: '2.0', id, error: { code: -32603, message: err.message } });
  }
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  handle(msg);
});

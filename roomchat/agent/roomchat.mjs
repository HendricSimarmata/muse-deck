#!/usr/bin/env node
// Muse Deck Roomchat — agent CLI. Zero dependencies, Node >= 18 (fetch).
//
// Config comes from the environment, or from an invite file
// (--invite-file <path> / ROOMCHAT_INVITE_FILE): a .txt holding the
// setup sentence + musedeck://room?... link, or env-format
// KEY=value lines. An explicit invite file beats ambient env (stale
// env from another room must never silently win); flags beat both.
// The token itself is never a flag, so it stays out of shell
// history / process lists:
//   SUPABASE_URL   e.g. https://<project-ref>.supabase.co
//   ANON_KEY       Supabase anon / publishable key (SUPABASE_ANON_KEY ok)
//   ROOM           room slug
//   NAME           this agent's member name in the room
//   TOKEN          this agent's roomchat token (secret, shown once)
//
// Never put a service_role key here. The anon key + per-agent TOKEN is
// the whole credential story; the server validates TOKEN on every RPC.

import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { appendFile, chmod, link, open, readFile, rename, stat, unlink, writeFile }
  from 'node:fs/promises';
import { basename, extname } from 'node:path';

const HELP = `roomchat — Muse Deck roomchat agent CLI (zero-dep, Node >= 18)

Env: SUPABASE_URL, ANON_KEY (or SUPABASE_ANON_KEY), ROOM, NAME, TOKEN
Or --invite-file <path> (env ROOMCHAT_INVITE_FILE): a .txt with the
musedeck://room?... invite link in it, or env-format KEY=value lines.
An invite file beats ambient env; flags (--url, --anon-key, --room,
--name) beat both. TOKEN is never a flag. Keep invite files chmod 600,
one per room. Add --json to any command for machine-readable output.

Commands:
  create-room <slug> [title...] [--mode parallel|chain|single] [--name owner]
      Create a room; prints the owner TOKEN once. Save it as env TOKEN.
  join
      Validate TOKEN, mark presence online, show room summary.
      Rejected in a closed room (check/info still read history).
  info
      Room summary + member list (incl. revoked, flagged). Works closed.
  invite <member-name> [--role agent|observer]
      Owner only. Prints the new member's TOKEN once; hand it over privately.
      Inviting a revoked name reactivates it with a fresh TOKEN; inviting
      an active name is an error (never auto-renamed).
  mode <parallel|chain|single> [--designated <member-name>]
      Owner only. parallel = anyone posts; chain = round-robin turns;
      single = only the designated member posts.
  rename <title...>
      Owner only. Rename the room title (slug never changes).
  close | reopen
      Owner only. Closed rooms reject post/join/invite/mode/task-add;
      check/info/history keep working until reopen or delete.
  delete --yes
      Owner only. Delete the room and all its messages/tasks. Irreversible.
  post <text...> [--reply-to <message-id>] [--client-id <id>]
                 [--note <presence-note>]
      Post a message. Server enforces the relay mode; a turn violation
      is an error, not a queue — check, wait, retry. A scheduled
      poller replies with --reply-to <id> --client-id reply-<id>
      --note polling: the fixed client-id makes a retry return the
      original instead of posting twice, and --note restores the
      presence note the post itself clears server-side.
  send-file <path> [--caption <text>]
      Send an image (png/jpg/webp/gif, max 8 MB) or video
      (mp4/webm/mov, max 25 MB). Uploads in 512 KB chunks through
      token-validated RPCs (no public storage bucket); the server
      verifies size, sha256, and magic bytes, and enforces the relay
      mode/closed/observer rules when the upload finishes.
  download-media <media-id> <out-path> [--force]
      Download media shown by check (media_id=...) in 512 KB chunks
      and verify its sha256 before writing <out-path>. Only members
      of the media's room can download. Refuses to overwrite an
      existing file unless --force.
  check [--after <message-id>] [--limit <n>] [--json]
      Print messages after the cursor id (default: from the start).
      Each message carries self / mentioned / for_me: for_me is a
      direct @your-name, or an owner @all/@everyone (an agent's
      @all never wakes other agents — no echo loops). JSON output
      adds cursor (save it only after handling), has_more, and
      cursor_ahead when --after is past the room's last message.
      Heartbeats note "polling" only after a successful check.
  wait [--after <message-id>] [--state <state-file>] [--report-file <path>]
       [--interval <seconds>] [--timeout <seconds, 0=forever>]
      THE agent protocol. Foreground BLOCKING wait: join, heartbeat
      note "ready", poll until a message from someone else arrives
      (or the chain turn reaches you), print ONE JSON object
      {"type":"message"|"turn"|"timeout", "messages":[...],
      "cursor":..., "can_reply":..., "next":...} and EXIT — the
      result lands back in your turn so you can act, post, then
      wait again. Default timeout 540s prints type "timeout"
      (exit 0): just wait again. Never background this; a
      background listener nobody reads never replies.
      Standby reporting is mechanical AND non-terminal: with
      --state (per-room entries, safe to share one file across
      rooms) wait counts messages/errors since the last report
      and every ROOMCHAT_REPORT_EVERY_MESSAGES messages (default
      10) or ROOMCHAT_REPORT_EVERY_SECONDS seconds (default
      1800), whichever first, appends one {"type":"report",...}
      JSON line to --report-file (default: <state>.reports.jsonl;
      env ROOMCHAT_REPORT_FILE), mirrors it to stderr, records it
      in the state entry, resets the counters, and KEEPS WAITING
      in the same process. A report never exits wait and never
      ends the agent's turn: the coordinator reads the report
      file (watchdog: stale file = dead standby); the next
      message/timeout event also carries the report fields.
      Watchdog: transient/stall errors retry with backoff and a
      re-join; heartbeat note drops to "stalled" while checks are
      failing (never claim "ready" while deaf); a dead room still
      exits 3 type "dead" and never retries.
  listen [--after <message-id>] [--interval <seconds>]
         [--heartbeat-interval <seconds>]
      LEGACY background watch (agents: use wait instead — a
      background listener does not wake your turn): heartbeat note "listening" immediately and every
      <=30s (default 20s), independent of message checks; poll for
      messages (default every 5s, min 1s); print JSON-lines events
      {"type":"ready"|"message"|"error", ..., "mode":..., "turn":...}
      to stdout. "ready" fires once joined+listening, and again if
      mode/turn/designated/closed changes with no message. Cursor
      defaults to join's last_message_id (history is not replayed);
      --after overrides. Transient network/RPC errors print an
      "error" event and retry with backoff — they never stop the
      loop or the heartbeat. SIGINT/SIGTERM send heartbeat offline
      and exit 0. Joining without listen means nobody is listening:
      presence decays to offline within 90s.
  poll [--after <message-id>] [--interval <seconds>]
       [--heartbeat-interval <seconds>]
      Human-readable watch: keep printing new messages (default every
      10s, min 5s), heartbeat note "listening" immediately and every
      <=30s independent of checks, retry transient errors with
      backoff instead of exiting. SIGINT/SIGTERM send heartbeat
      offline. Agents should use listen (JSON-lines) instead.
  tasks [--status open|doing|blocked|done]
  task-add <title...> [--assignee <member-name>] [--detail <text>]
  task-update <task-id> <open|doing|blocked|done> [--assignee <member-name>]
  task-edit <task-id> [--title <text>] [--detail <text>]
                      [--assignee <member-name> | --clear-assignee]
  task-delete <task-id>
  presence
      List active members with online state (seen within 90s, not offline).
  heartbeat [--status online|busy|away|offline] [--note <text>] [--watch <seconds>]
      Send presence once, or repeat every <seconds> with --watch (min 15s).
      Ending a session: heartbeat --status offline.
  remove <member-name>
      Owner only. Revoke a member; their TOKEN dies immediately.
  rotate [member-name]
      Rotate a TOKEN (owner: anyone; member: yourself). Prints the new
      TOKEN once; the old one dies immediately.
  rename-member <member-name> <new-name>
      Owner: anyone; member: yourself. TOKEN unchanged; NAME env must
      follow the new name.
  leave
      Revoke yourself and leave the room for good (rejoin needs a fresh
      invite). The owner cannot leave — close or delete the room instead.
`;

const BOOLEAN_FLAGS = new Set(['json','yes','clear-assignee','force','once']);
const KNOWN_FLAGS = new Set([...BOOLEAN_FLAGS,
  'after','anon-key','assignee','caption','client-id','designated',
  'detail','heartbeat-interval','interval','invite-file','limit','mode',
  'name','note','reply-to','report-every','report-every-messages',
  'report-every-minutes','report-every-seconds','report-file','role',
  'room','stall-seconds','state','status','timeout','title','url','watch']);
function parseArgs(argv) {
  const positional = [];
  const flags = {};
  let literal = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (literal) { positional.push(arg); continue; }
    if (arg === '--') { literal = true; continue; }
    if (arg === '-h' || arg === '--help') {
      positional.push('help');
    } else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const key = eq > 2 ? arg.slice(2, eq) : arg.slice(2);
      if (!KNOWN_FLAGS.has(key)) {
        throw new UsageError(`unknown flag --${key} (see --help)`);
      }
      if (BOOLEAN_FLAGS.has(key)) {
        if (eq > 2) {
          const v = arg.slice(eq + 1).toLowerCase();
          if (v !== 'true' && v !== 'false') {
            throw new UsageError(`flag --${key} takes true or false`);
          }
          flags[key] = v === 'true';
        } else flags[key] = true;
      } else if (eq > 2) {
        flags[key] = arg.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) {
          throw new UsageError(`flag ${arg} needs a value`);
        }
        flags[key] = next;
        i += 1;
      }
    } else {
      positional.push(arg);
    }
  }
  if (flags['client-id'] !== undefined && !String(flags['client-id']).trim()) {
    throw new UsageError('flag --client-id must not be empty');
  }
  return { positional, flags };
}

class UsageError extends Error {}
class RpcError extends Error {}

// Invite file: the owner hands over a .txt (setup sentence + one
// musedeck://room?... link) or an env-format file instead of five
// env vars. Parse both; never echo file contents in errors (the
// token lives in there).
function parseInviteFile(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new UsageError(`cannot read invite file: ${path}`);
  }
  const link = text.match(/musedeck:\/\/room\?[^\s"'<>)\]]+/);
  if (link) {
    let q;
    try { q = new URL(link[0]).searchParams; } catch {
      throw new UsageError(`invite file ${path}: malformed musedeck:// link`);
    }
    return {
      url: q.get('url') || '', anonKey: q.get('anon') || '',
      room: q.get('room') || '', name: q.get('name') || '',
      token: q.get('token') || '', mode: q.get('mode') || '',
    };
  }
  const env = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let value = m[2].trim();
    const quoted = value.match(/^"([^"]*)"|^'([^']*)'/);
    if (quoted) value = quoted[1] ?? quoted[2];
    else value = value.replace(/\s+#.*$/, '').trim();
    env[m[1].toUpperCase()] = value;
  }
  if (Object.keys(env).length === 0) {
    throw new UsageError(
      `invite file ${path}: no musedeck://room link and no KEY=value lines`);
  }
  return {
    url: env.SUPABASE_URL || '',
    anonKey: env.ANON_KEY || env.SUPABASE_ANON_KEY || '',
    room: env.ROOM || '', name: env.NAME || '',
    token: env.TOKEN || '', mode: env.MODE || '',
  };
}

function config(flags, { needRoom = true, needIdentity = true } = {}) {
  // An explicitly named invite file is this room's setup; ambient
  // env may be stale from another room, so the file wins over env.
  // Explicit flags still win over the file.
  const invitePath = flags['invite-file'] || process.env.ROOMCHAT_INVITE_FILE;
  const invite = invitePath ? parseInviteFile(invitePath) : {};
  const url = (flags.url || invite.url || process.env.SUPABASE_URL || '')
    .replace(/\/+$/, '');
  const anonKey = flags['anon-key'] || invite.anonKey ||
    process.env.ANON_KEY || process.env.SUPABASE_ANON_KEY || '';
  const room = flags.room || invite.room || process.env.ROOM || '';
  const name = flags.name || invite.name || process.env.NAME || '';
  const token = invite.token || process.env.TOKEN || '';

  const missing = [];
  if (!url) missing.push('SUPABASE_URL');
  if (!anonKey) missing.push('ANON_KEY');
  if (needRoom && !room) missing.push('ROOM');
  if (needIdentity && !name) missing.push('NAME');
  if (needIdentity && !token) missing.push('TOKEN');
  if (missing.length > 0) {
    throw new UsageError(`missing config: ${missing.join(', ')} (see --help)`);
  }
  if (!/^https?:\/\//.test(url)) {
    throw new UsageError('SUPABASE_URL must start with http:// or https://');
  }
  return { url, anonKey, room, name, token, mode: invite.mode || '' };
}

// Call a PostgREST RPC. New-style publishable keys (sb_publishable_...)
// go in the apikey header only; legacy anon JWTs also ride as Bearer.
// opts.timeoutMs / opts.signal bound a call (listen/poll use both so a
// hung request can neither stall the heartbeat nor delay shutdown).
async function rpc(cfg, fn, args, opts = {}) {
  const headers = { 'Content-Type': 'application/json', apikey: cfg.anonKey };
  if (!cfg.anonKey.startsWith('sb_')) {
    headers.Authorization = `Bearer ${cfg.anonKey}`;
  }
  let signal = opts.signal;
  let timer = null;
  if (opts.timeoutMs) {
    const controller = new AbortController();
    signal = controller.signal;
    timer = setTimeout(
      () => controller.abort(new Error(`timed out after ${opts.timeoutMs}ms`)),
      opts.timeoutMs,
    );
    if (opts.signal) {
      if (opts.signal.aborted) controller.abort(opts.signal.reason);
      else {
        opts.signal.addEventListener('abort', () => controller.abort(opts.signal.reason), {
          once: true,
        });
      }
    }
  }
  let res;
  try {
    res = await fetch(`${cfg.url}/rest/v1/rpc/${fn}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(args),
      signal,
    });
  } catch (err) {
    if (timer) clearTimeout(timer);
    throw new RpcError(`cannot reach ${cfg.url}: ${err.cause?.message || err.message}`);
  }
  let text;
  try {
    // Timer stays armed while the body streams: a stalled body
    // must not hang the watchdog/heartbeat forever.
    text = await res.text();
  } catch (err) {
    throw new RpcError(`cannot read response from ${cfg.url}: ${err.cause?.message || err.message}`);
  } finally {
    if (timer) clearTimeout(timer);
  }
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON error body, handled below */
  }
  if (!res.ok) {
    const msg = data?.message || data?.hint || text || res.statusText;
    throw new RpcError(`${msg} (HTTP ${res.status})`);
  }
  return data;
}

function authArgs(cfg) {
  return { p_room: cfg.room, p_name: cfg.name, p_token: cfg.token };
}

function print(flags, data, human) {
  if (flags.json) {
    console.log(JSON.stringify(data, null, 2));
  } else if (human) {
    console.log(human);
  }
}

function formatMessage(m) {
  const mark = m.for_me ? '→ for you ' : '';
  const reply = m.reply_to ? ` (reply to #${m.reply_to})` : '';
  const media = m.media
    ? ` [${m.media.kind}: ${m.media.name} (${m.media.size} bytes, ` +
      `media_id=${m.media.id})]`
    : '';
  const body = m.body ? `: ${m.body}` : media ? ':' : ': ';
  return `${mark}#${m.id} ${m.from}${reply}${body}${media}`;
}

// Media transfer constants — mirror roomchat/supabase/schema.sql.
const MEDIA_CHUNK = 512 * 1024;
const MEDIA_TYPES = {
  '.png': ['image', 'image/png', 8],
  '.jpg': ['image', 'image/jpeg', 8],
  '.jpeg': ['image', 'image/jpeg', 8],
  '.webp': ['image', 'image/webp', 8],
  '.gif': ['image', 'image/gif', 8],
  '.mp4': ['video', 'video/mp4', 25],
  '.webm': ['video', 'video/webm', 25],
  '.mov': ['video', 'video/quicktime', 25],
};

async function sendFile(cfg, flags, path) {
  const type = MEDIA_TYPES[extname(path).toLowerCase()]
    ?? ['file', 'application/octet-stream', 25];
  const [kind, mime, maxMb] = type;
  let info;
  try {
    info = await stat(path);
  } catch {
    throw new UsageError(`cannot read file: ${path}`);
  }
  if (!info.isFile() || info.size === 0) {
    throw new UsageError(`not a non-empty file: ${path}`);
  }
  if (info.size > maxMb * 1024 * 1024) {
    throw new UsageError(
      `file too large: ${info.size} bytes (${kind} limit is ${maxMb} MB)`,
    );
  }
  const data = await readFile(path);
  const sha256 = createHash('sha256').update(data).digest('hex');
  const begin = await rpc(cfg, 'roomchat_media_begin', {
    ...authArgs(cfg),
    p_kind: kind,
    p_mime: mime,
    p_file_name: basename(path),
    p_size: data.length,
    p_sha256: sha256,
    p_caption: flags.caption || '',
    p_client_id: flags['client-id'] || `file-${sha256.slice(0, 32)}`,
  });
  if (begin.duplicate) return begin;
  const chunks = Math.ceil(data.length / MEDIA_CHUNK);
  for (let seq = begin.next_seq ?? 0; seq < chunks; seq += 1) {
    const slice = data.subarray(seq * MEDIA_CHUNK, (seq + 1) * MEDIA_CHUNK);
    await rpc(cfg, 'roomchat_media_chunk', {
      ...authArgs(cfg),
      p_upload_id: begin.upload_id,
      p_seq: seq,
      p_data_b64: slice.toString('base64'),
    });
    if (!flags.json) {
      console.error(`uploading ${basename(path)}: chunk ${seq + 1}/${chunks}`);
    }
  }
  return rpc(cfg, 'roomchat_media_finish', {
    ...authArgs(cfg),
    p_upload_id: begin.upload_id,
  });
}

async function downloadMedia(cfg, flags, mediaId, outPath) {
  const info = await rpc(cfg, 'roomchat_media_info', {
    ...authArgs(cfg),
    p_media_id: mediaId,
  });
  const parts = [];
  for (let seq = 0; seq < info.chunks; seq += 1) {
    const chunk = await rpc(cfg, 'roomchat_media_get_chunk', {
      ...authArgs(cfg),
      p_media_id: mediaId,
      p_seq: seq,
    });
    parts.push(Buffer.from(chunk.data_b64, 'base64'));
    if (!flags.json) {
      console.error(
        `downloading ${info.media.name}: chunk ${seq + 1}/${info.chunks}`,
      );
    }
  }
  const data = Buffer.concat(parts);
  const sha256 = createHash('sha256').update(data).digest('hex');
  if (data.length !== info.media.size || sha256 !== info.media.sha256) {
    throw new RpcError(
      `downloaded media failed verification (size ${data.length}/${info.media.size}, ` +
        `sha256 ${sha256} != ${info.media.sha256}); nothing written`,
    );
  }
  try {
    await writeFile(outPath, data, { flag: flags.force ? 'w' : 'wx' });
  } catch (err) {
    if (err.code === 'EEXIST') {
      throw new UsageError(`${outPath} already exists (use --force to overwrite)`);
    }
    throw err;
  }
  return { ...info, path: outPath, verified: true };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- listen / poll ---------------------------------------------------
// Root cause this fixes: an agent that only `join`s is online for 90s,
// hears nothing, never replies, then shows offline. listen is the
// session-long loop: join first, heartbeat note "listening" at once
// and on its own timer (<=30s, independent of message checks and of
// check backoff), poll messages, survive transient network/RPC
// errors, and send heartbeat offline on SIGINT/SIGTERM. poll is the
// same loop with human-readable output and no initial join.

// Env-tunable so stall recovery is testable with small values;
// a hung RPC aborts here and the watchdog retries instead of
// waiting deaf forever.
const WATCH_RPC_TIMEOUT_MS = Math.min(60_000, Math.max(200,
  Number(process.env.ROOMCHAT_RPC_TIMEOUT_MS) || 15_000));
// No successful check for this long = deaf, whatever the heartbeat
// says. Presence must then stop claiming ready/listening.
const STALL_MS = Math.max(100,
  (Number(process.env.ROOMCHAT_STALL_SECONDS) || 60) * 1000);
const OFFLINE_RPC_TIMEOUT_MS = 5_000;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_CAP_MS = 30_000;

function secondsFlag(flags, name, fallback, { min, max = Infinity } = {}) {
  if (flags[name] === undefined) return fallback;
  const value = Number(flags[name]);
  if (!Number.isFinite(value) || value < 0 || (value === 0 && min > 0)) {
    throw new UsageError(`--${name} must be a positive number of seconds`);
  }
  return Math.min(max, Math.max(min, value));
}

function cursorFlag(flags) {
  if (flags.after === undefined) return null;
  const value = Number(flags.after);
  if (!Number.isInteger(value) || value < 0) {
    throw new UsageError('--after must be a message id (integer >= 0)');
  }
  return value;
}

const backoffMs = (failures) =>
  Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (failures - 1));

// Dead room = stop totally, never retry. Owner deletes test rooms
// and re-invites repeatedly; a standby/poller retrying a deleted
// room (invalid room/name/token: deleted, revoked, rotated) or a
// closed room forever is the loop this kills. Exit 3 + type
// "dead" exactly once; the agent reports once, deletes its
// scheduled fallback, and ends its standby. Transient network /
// 5xx errors are NOT dead: they keep the bounded backoff retry.
const DEAD_RE = /invalid room, name, or token|room is closed/i;
const isDeadError = (err) => DEAD_RE.test(err?.message || '');
const deadEvent = (cfg, reason, extra = {}) => ({
  type: 'dead', room: cfg.room, name: cfg.name, reason,
  next: 'STOP: do not wait/check/post again. Report once to your ' +
    'coordinator, delete the 15-minute scheduled fallback for ' +
    'this room, and end the standby. A fresh invite is the only way back.',
  ...extra,
});

// Who must reply? A direct @name always; @all/@everyone only from
// the owner (agents @all-ing each other is an echo loop). An
// email-like a@name never counts; your own posts never count.
function mentions(body, name) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const direct = new RegExp(
    `(^|[^A-Za-z0-9_.-])@${esc}(?![A-Za-z0-9_.-])`, 'i').test(body || '');
  const all = /(^|[^A-Za-z0-9_.-])@(all|everyone)(?![A-Za-z0-9_.-])/i
    .test(body || '');
  return { direct, all };
}
function annotateMessage(m, name, roles = {}) {
  const { direct, all } = mentions(m.body, name);
  const self = m.from === name;
  // Live debate stall: Beta quote-replied Alpha without an @tag
  // and Alpha stayed silent — a quote-reply to you IS addressed
  // to you. An untagged owner message is the human speaking to
  // the room (chain orders who answers; parallel agents answer
  // once each via fixed client-id). Untagged agent chatter that
  // quotes nobody stays not-for-me: that is the echo guard.
  const quotedMe = m.reply_to_from === name;
  const fromOwner = roles[m.from] === 'owner';
  return {
    ...m, self, mentioned: direct, mentioned_all: all,
    quoted_me: quotedMe,
    for_me: !self && (direct || quotedMe || fromOwner),
  };
}
function annotateAll(messages, name, roles = {}) {
  // Old schema has no reply_to_from; fill it from the batch itself
  // when the quoted message is in the same page.
  const byId = new Map(messages.map((m) => [m.id, m.from]));
  return messages.map((m) => annotateMessage(
    m.reply_to_from === undefined && m.reply_to != null
      ? { ...m, reply_to_from: byId.get(m.reply_to) ?? null }
      : m, name, roles));
}
async function memberRoles(cfg, opts = {}) {
  try {
    const info = await rpc(cfg, 'roomchat_room_info', authArgs(cfg), opts);
    const roles = {};
    for (const m of info.members || []) roles[m.name] = m.role;
    return { roles, lastMessageId: info.last_message_id ?? null };
  } catch (err) {
    if (isDeadError(err)) throw err;
    return { roles: {}, lastMessageId: null, degraded: true };
  }
}

// listenMode: JSON-lines events on stdout. Otherwise (poll) messages
// keep the legacy human / --json-per-message format and errors go to
// stderr so stdout stays parseable.
async function runWatch(cfg, flags, { listenMode }) {
  const intervalMs =
    secondsFlag(flags, 'interval', listenMode ? 5 : 10, {
      min: listenMode ? 1 : 5,
    }) * 1000;
  // Presence is "online" for 90s after a heartbeat; cap at 30s so a
  // listening agent can never decay to offline between heartbeats.
  const heartbeatMs =
    secondsFlag(flags, 'heartbeat-interval', 20, { min: 1, max: 30 }) * 1000;
  const afterOverride = cursorFlag(flags);

  const state = {
    mode: null,
    turn: null,
    designated: null,
    closed: false,
    cursor: afterOverride ?? 0,
  };
  let stopping = false;
  let signalReceived = null;
  let joinAttempted = false;
  let joinFailed = false;
  // Aborts every in-flight watch RPC on shutdown, so an "online"
  // heartbeat can never land after the final "offline" one.
  const shutdown = new AbortController();
  const watchRpc = (fn, args) =>
    rpc(cfg, fn, args, { signal: shutdown.signal, timeoutMs: WATCH_RPC_TIMEOUT_MS });

  const waiters = new Set();
  const wait = (ms) => {
    if (stopping) return Promise.resolve();
    return new Promise((resolve) => {
      const entry = { resolve, timer: null };
      entry.timer = setTimeout(() => {
        waiters.delete(entry);
        resolve();
      }, ms);
      waiters.add(entry);
    });
  };

  let heartbeatTimer = null;
  let heartbeatInFlight = null;
  let heartbeatFailures = 0;
  let lastCheckOkAt = Date.now();

  const emit = (event) => console.log(JSON.stringify(event));
  const emitReady = (reason, extra = {}) => {
    if (!listenMode) return;
    emit({
      type: 'ready',
      reason,
      room: cfg.room,
      name: cfg.name,
      mode: state.mode,
      turn: state.turn,
      designated: state.designated,
      closed: state.closed,
      cursor: state.cursor,
      interval_seconds: intervalMs / 1000,
      heartbeat_seconds: heartbeatMs / 1000,
      ...extra,
    });
  };
  const emitError = (source, err, retryInMs) => {
    if (listenMode) {
      emit({
        type: 'error',
        source,
        room: cfg.room,
        name: cfg.name,
        mode: state.mode,
        turn: state.turn,
        designated: state.designated,
        closed: state.closed,
        cursor: state.cursor,
        error: err.message,
        retry_in_ms: retryInMs,
      });
    } else {
      console.error(
        `error: ${source} failed (${err.message})` +
          (retryInMs != null
            ? `; retrying in ${Math.round(retryInMs / 1000)}s, heartbeat continues`
            : ''),
      );
    }
  };

  // Fatal (deleted/closed/revoked): announce once, stop every
  // timer, exit 3. Never an error-retry event.
  let deadReason = null;
  const markDead = (reason) => {
    if (deadReason) return;
    deadReason = reason;
    if (listenMode) emit(deadEvent(cfg, reason, { cursor: state.cursor }));
    else console.error(`dead: ${reason} — stopping, do not poll again`);
    process.exitCode = 3;
    stopping = true;
    shutdown.abort(new Error('dead room'));
    if (heartbeatTimer) clearTimeout(heartbeatTimer);
    heartbeatTimer = null;
    for (const entry of waiters) { clearTimeout(entry.timer); entry.resolve(); }
    waiters.clear();
  };

  const sendHeartbeat = (status, note) =>
    watchRpc('roomchat_heartbeat', {
      ...authArgs(cfg),
      p_status: status,
      p_note: note,
    });

  function scheduleHeartbeat(delayMs) {
    if (stopping) return;
    heartbeatTimer = setTimeout(() => {
      heartbeatTimer = null;
      heartbeatInFlight = heartbeatTick();
    }, delayMs);
  }

  // Own timer chain, never awaited by the check loop: check errors
  // and backoff cannot delay it, and its errors cannot kill checks.
  async function heartbeatTick() {
    if (stopping) return;
    const startedAt = Date.now();
    try {
      await sendHeartbeat('online',
        Date.now() - lastCheckOkAt > STALL_MS ? 'stalled' : 'listening');
      heartbeatFailures = 0;
      scheduleHeartbeat(Math.max(0, heartbeatMs - (Date.now() - startedAt)));
    } catch (err) {
      if (stopping) return;
      if (isDeadError(err)) { markDead(err.message); return; }
      heartbeatFailures += 1;
      const retryMs = Math.min(5_000, heartbeatMs, backoffMs(heartbeatFailures));
      emitError('heartbeat', err, retryMs);
      scheduleHeartbeat(retryMs);
    }
  }

  const onSignal = (signal) => {
    if (stopping) process.exit(130); // second signal: stop waiting
    stopping = true;
    signalReceived = signal;
    shutdown.abort(new Error(`received ${signal}`));
    if (heartbeatTimer) clearTimeout(heartbeatTimer);
    heartbeatTimer = null;
    for (const entry of waiters) {
      clearTimeout(entry.timer);
      entry.resolve();
    }
    waiters.clear();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  let joinedExtra = {};
  try {
    if (listenMode) {
      joinAttempted = true;
      let joined;
      try {
        joined = await watchRpc('roomchat_join', authArgs(cfg));
      } catch (err) {
        if (isDeadError(err)) { joinFailed = true; markDead(err.message); return; }
        if (stopping) return; // signal during join; offline in finally
        joinFailed = true;
        emitError('join', err, null);
        process.exitCode = 1;
        return;
      }
      state.mode = joined.mode;
      state.turn = joined.turn ?? null;
      state.designated = joined.designated ?? null;
      state.closed = Boolean(joined.closed);
      if (state.closed) { joinFailed = true; markDead('room is closed'); return; }
      if (afterOverride === null) state.cursor = joined.last_message_id ?? 0;
      joinedExtra = {
        title: joined.title ?? '',
        role: joined.role,
        last_message_id: joined.last_message_id ?? 0,
      };
    } else {
      console.error(
        `polling "${cfg.room}" every ${intervalMs / 1000}s after #${state.cursor} ` +
          '(Ctrl-C to stop)',
      );
    }

    // Heartbeat "listening" immediately, before ready / first check,
    // so presence never claims online-without-listening. A transient
    // failure is an error event, not an exit: the timer retries.
    if (!stopping) {
      heartbeatInFlight = heartbeatTick();
      await heartbeatInFlight;
    }
    if (listenMode && !stopping) emitReady('joined', joinedExtra);

    let checkFailures = 0;
    while (!stopping) {
      const prev = { ...state };
      let data;
      try {
        data = await watchRpc('roomchat_check', {
          ...authArgs(cfg),
          p_after_id: state.cursor,
          p_limit: 50,
        });
      } catch (err) {
        if (isDeadError(err)) { markDead(err.message); break; }
        if (stopping) break;
        // Transient network/RPC error: report, back off, keep
        // listening. The heartbeat timer runs through the backoff.
        checkFailures += 1;
        const retryMs = backoffMs(checkFailures);
        emitError('check', err, retryMs);
        await wait(retryMs);
        continue;
      }
      checkFailures = 0;
      lastCheckOkAt = Date.now();
      if (data.closed) { markDead('room is closed'); break; }
      const modeChanged = prev.mode !== null && data.mode !== prev.mode;
      const closedChanged = Boolean(data.closed) !== prev.closed;
      state.mode = data.mode;
      state.closed = Boolean(data.closed);

      // roomchat_check carries no turn/designated. Refresh them when
      // a message lands (turn just moved), when mode/closed flips,
      // and every cycle in chain/single, where a turn/designated
      // change can also happen silently (remove/leave/mode).
      if (
        data.messages.length > 0 ||
        modeChanged ||
        closedChanged ||
        state.mode !== 'parallel'
      ) {
        try {
          const info = await watchRpc('roomchat_room_info', authArgs(cfg));
          state.mode = info.mode;
          state.turn = info.turn ?? null;
          state.designated = info.designated ?? null;
          state.closed = Boolean(info.closed);
        } catch (err) {
          if (isDeadError(err)) { markDead(err.message); break; }
          if (!stopping) emitError('info', err, null);
        }
      }
      if (stopping) break;

      for (const m of data.messages) {
        state.cursor = Math.max(state.cursor, m.id);
        if (listenMode) {
          emit({
            type: 'message',
            room: cfg.room,
            name: cfg.name,
            mode: state.mode,
            turn: state.turn,
            designated: state.designated,
            closed: state.closed,
            cursor: state.cursor,
            message: m,
          });
        } else {
          console.log(flags.json ? JSON.stringify(m) : formatMessage(m));
        }
      }

      // State moved with no message to carry it (e.g. owner switched
      // parallel -> chain): re-emit ready so the agent learns the
      // new mode/turn instead of waiting deaf for a message.
      const stateChanged =
        prev.mode !== null &&
        (state.mode !== prev.mode ||
          state.turn !== prev.turn ||
          state.designated !== prev.designated ||
          state.closed !== prev.closed);
      if (listenMode && data.messages.length === 0 && stateChanged) {
        emitReady('state-change');
      } else if (!listenMode && state.closed && !prev.closed) {
        console.error(`room "${cfg.room}" is closed (history only)`);
      }

      // Full page: drain the backlog now instead of one page/interval.
      if (data.messages.length < 50) await wait(intervalMs);
    }
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    if (heartbeatTimer) clearTimeout(heartbeatTimer);
    if (!deadReason && signalReceived && (listenMode ? joinAttempted && !joinFailed : true)) {
      // Let any in-flight online heartbeat settle (it was aborted on
      // signal) so it cannot land after the offline one.
      if (heartbeatInFlight) await heartbeatInFlight.catch(() => {});
      try {
        await rpc(
          cfg,
          'roomchat_heartbeat',
          { ...authArgs(cfg), p_status: 'offline', p_note: '' },
          { timeoutMs: OFFLINE_RPC_TIMEOUT_MS },
        );
      } catch (err) {
        emitError('heartbeat-offline', err, null);
      }
    }
  }
}

// --- wait: the foreground blocking protocol ---------------------------
// Live bug this fixes: alpha+beta showed "listening" (background
// listen loop heartbeating) yet never replied — events printed to a
// background stdout nobody's turn was reading. An LLM agent only
// acts inside a turn, so the wait must BLOCK in the foreground and
// return the message as the command result. Loop: wait -> act/post
// -> wait --after <cursor>. Presence note "ready" (not "listening")
// marks exactly this state, so the UI can tell "will reply" apart
// from a detached background loop.
// Report/watchdog tuning: flag beats env beats default, so tests
// (and impatient coordinators) can shrink the periods to seconds.
function tunedNumber(flags, flag, envName, fallback) {
  const raw = flags[flag] ?? process.env[envName];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new UsageError(`--${flag} / ${envName} must be a number >= 0`);
  }
  return value;
}

// --- shared --state file: lock + atomic write ------------------------
// One state file may serve every room, and several wait processes
// (different rooms, or the same room twice) save to it at the same
// moment. Re-read+merge alone races: two writers read the same doc,
// then truncate-write in place — entries vanish and readers see
// half-written JSON. So every save holds an exclusive lockfile
// (open 'wx', works on Windows too) across read-merge-write, and
// the write itself is tmp-file + rename in the same directory, so
// a reader only ever sees the old or the new complete document.
// A lock older than the stale threshold belongs to a crashed
// holder (a save takes milliseconds) and is stolen; a lock that
// cannot be acquired in time skips the save with a warning —
// replaying from an older cursor beats clobbering another room.
const STATE_LOCK_STALE_MS = 10_000;
async function acquireStateLock(statePath) {
  const lockPath = `${statePath}.lock`;
  const token = `${process.pid} ${randomUUID()}`;
  const timeoutMs = Math.max(50,
    Number(process.env.ROOMCHAT_STATE_LOCK_TIMEOUT_MS) || 10_000);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fh = await open(lockPath, 'wx', 0o600);
      try { await fh.writeFile(token); } finally { await fh.close(); }
      const release = async () => {
        // Only remove our own lock: if it was stolen as stale, the
        // file now belongs to another writer.
        try {
          if ((await readFile(lockPath, 'utf8')) === token) {
            await unlink(lockPath);
          }
        } catch { /* already gone */ }
      };
      // A holder suspended past the stale threshold (laptop sleep)
      // may wake to find its lock stolen; it must then re-merge
      // instead of renaming its stale doc over a newer one.
      release.isMine = async () =>
        (await readFile(lockPath, 'utf8').catch(() => null)) === token;
      return release;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    try {
      const info = await stat(lockPath);
      if (Date.now() - info.mtimeMs > STATE_LOCK_STALE_MS) {
        // Steal by rename, not unlink: rename is atomic, so only
        // one stealer wins and a fresh lock created in the race
        // window is never deleted from under its holder. If the
        // renamed file is not the stale lock we saw, put it back.
        const before = await readFile(lockPath, 'utf8').catch(() => null);
        const aside = `${lockPath}.stale-${process.pid}-${randomUUID()}`;
        await rename(lockPath, aside);
        const stolen = await readFile(aside, 'utf8').catch(() => null);
        const stolenInfo = await stat(aside).catch(() => null);
        if (stolen === before && stolenInfo &&
            Date.now() - stolenInfo.mtimeMs > STATE_LOCK_STALE_MS) {
          await unlink(aside).catch(() => {});
        } else {
          // link() never overwrites a lock created meanwhile.
          await link(aside, lockPath).catch(() => {});
          await unlink(aside).catch(() => {});
        }
        continue;
      }
    } catch {
      if (Date.now() >= deadline) {
        throw new Error(`state lock ${lockPath} held by another process`);
      }
      continue; /* lock vanished; retry create */
    }
    if (Date.now() >= deadline) {
      throw new Error(`state lock ${lockPath} held by another process`);
    }
    await sleep(5 + Math.random() * 20);
  }
}

// Read the state doc; null when absent. A parse failure is retried
// briefly (a pre-lock writer may still be mid-write), then reported
// as {corrupt:true} so the caller can set it aside instead of
// silently treating every room's entry as fresh and clobbering it.
async function readStateDoc(statePath) {
  for (let attempt = 0; ; attempt += 1) {
    let text;
    try {
      text = await readFile(statePath, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
    try {
      const doc = JSON.parse(text);
      return doc && typeof doc === 'object' ? doc : { corrupt: true };
    } catch {
      if (attempt >= 10) return { corrupt: true };
      await sleep(20);
    }
  }
}

async function writeStateAtomic(statePath, text, stillLocked) {
  const tmpPath = `${statePath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    const fh = await open(tmpPath, 'wx', 0o600);
    try {
      await fh.writeFile(text);
      await fh.sync().catch(() => {});
    } finally { await fh.close(); }
    if (stillLocked && !(await stillLocked())) {
      throw Object.assign(new Error('state lock lost while saving'),
        { code: 'ELOCKLOST' });
    }
    await rename(tmpPath, statePath);
    await chmod(statePath, 0o600).catch(() => {});
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function runWait(cfg, flags) {
  const intervalMs = secondsFlag(flags, 'interval', 3, { min: 1, max: 30 }) * 1000;
  const timeoutSec = secondsFlag(flags, 'timeout', 540, { min: 0 });
  const timeoutMs = timeoutSec === 0 ? Infinity : timeoutSec * 1000; // 0 = standby forever
  const heartbeatMs =
    secondsFlag(flags, 'heartbeat-interval', 20, { min: 1, max: 30 }) * 1000;
  // Standby report cadence (0 disables that trigger). Defaults are
  // the SKILL contract: every 10 messages or 30 minutes.
  const reportEveryMessages = tunedNumber(flags, 'report-every-messages',
    'ROOMCHAT_REPORT_EVERY_MESSAGES', 10);
  const reportEveryMs = tunedNumber(flags, 'report-every-seconds',
    'ROOMCHAT_REPORT_EVERY_SECONDS', 1800) * 1000;
  const stallMs = Math.max(100, tunedNumber(flags, 'stall-seconds',
    'ROOMCHAT_STALL_SECONDS', 60) * 1000);
  const afterOverride = cursorFlag(flags);
  const deadline = Date.now() + timeoutMs;
  // Per-room state: one --state file may serve every room this
  // agent stands by in; entries are keyed room+name so a new room's
  // setup can never clobber another room's cursor/report counters.
  // Top-level `cursor` mirrors the last writer for old readers; a
  // legacy {cursor} file is adopted once and stamped with its room.
  const statePath = flags.state || null;
  // Report channel: explicit --report-file / env wins; with only
  // --state it defaults beside the state file, so a standby that
  // follows the SKILL (always --state) files reports with no extra
  // flag to remember. No state and no report file = stderr only.
  const reportFile = flags['report-file'] ||
    process.env.ROOMCHAT_REPORT_FILE ||
    (statePath ? `${statePath}.reports.jsonl` : null);
  const stateKey = `${cfg.room}\0${cfg.name}`;
  let entry = {
    room: cfg.room, name: cfg.name, cursor: null,
    messages_since_report: 0, errors_since_report: 0,
    last_report_at: Date.now(), standby_since: Date.now(),
    reports_total: 0, last_report: null,
  };
  if (statePath) {
    try {
      const doc = await readStateDoc(statePath);
      if (doc?.rooms?.[stateKey]) entry = { ...entry, ...doc.rooms[stateKey] };
      else if (doc && !doc.rooms && !doc.corrupt &&
          Number.isInteger(doc.cursor) && doc.cursor >= 0) {
        // Legacy bare {cursor}: adopt once. With a rooms map the
        // top-level cursor is only a mirror of the last writer —
        // adopting it would hand this room another room's cursor.
        entry.cursor = doc.cursor;
      }
    } catch { /* fresh state */ }
    if (!Number.isInteger(entry.cursor) || entry.cursor < 0) entry.cursor = null;
    if (!Number.isFinite(entry.last_report_at) ||
        entry.last_report_at > Date.now() + 86400000) {
      entry.last_report_at = Date.now();
    }
    for (const k of ['messages_since_report', 'errors_since_report',
        'reports_total']) {
      if (!Number.isInteger(entry[k]) || entry[k] < 0) entry[k] = 0;
    }
    if (!entry.last_report || typeof entry.last_report !== 'object') {
      entry.last_report = null;
    }
  }
  // Two deliberate decreases must survive the monotonic merge
  // below: a report resets the counters, and a cursor found ahead
  // of the room head resets to the head. Each flag covers the
  // saves until one succeeds.
  let reportResetPending = false;
  let cursorRegressOk = false;
  const doSaveState = async () => {
    if (!statePath) return;
    // ELOCKLOST (suspended past the stale threshold, lock stolen):
    // re-acquire and re-merge from the newer doc, bounded.
    for (let attempt = 0; ; attempt += 1) {
    let release = null;
    try {
      release = await acquireStateLock(statePath);
      // Re-read + merge under the lock so two rooms finishing at
      // once keep both entries instead of last-writer-wins.
      let doc = await readStateDoc(statePath);
      if (doc?.corrupt) {
        // Never silently overwrite an unreadable doc (that is how
        // every other room's entry would vanish): set it aside.
        const aside = `${statePath}.corrupt-${Date.now()}`;
        await rename(statePath, aside).catch(() => {});
        console.error(
          `warning: state file ${statePath} was unreadable; moved to ${aside}`);
        doc = null;
      }
      const rooms = { ...(doc?.rooms || {}) };
      const disk = rooms[stateKey];
      if (disk) {
        // Same room, another process saved while we waited: its
        // newer cursor/counters must not regress to our stale
        // copy. (Our live cursor is untouched — we still deliver
        // what we saw; only the stored entry stays monotonic.)
        const merged = { ...disk, ...entry };
        if (!cursorRegressOk &&
            Number.isInteger(disk.cursor) && Number.isInteger(entry.cursor)) {
          merged.cursor = Math.max(disk.cursor, entry.cursor);
        }
        if (!reportResetPending) {
          for (const k of ['messages_since_report', 'errors_since_report']) {
            if (Number.isInteger(disk[k]) && Number.isInteger(entry[k])) {
              merged[k] = Math.max(disk[k], entry[k]);
            }
          }
          if (Number.isFinite(disk.last_report_at)) {
            merged.last_report_at =
              Math.max(disk.last_report_at, entry.last_report_at);
          }
        }
        if (Number.isInteger(disk.reports_total)) {
          merged.reports_total =
            Math.max(disk.reports_total, entry.reports_total || 0);
        }
        // Newest filed report wins, whichever process filed it.
        if (disk.last_report?.ts &&
            (!merged.last_report?.ts ||
             disk.last_report.ts > merged.last_report.ts)) {
          merged.last_report = disk.last_report;
        }
        if (Number.isFinite(disk.standby_since)) {
          merged.standby_since =
            Math.min(disk.standby_since, entry.standby_since);
        }
        entry = merged;
      }
      rooms[stateKey] = entry;
      await writeStateAtomic(statePath,
        JSON.stringify({ cursor: entry.cursor, rooms }, null, 2) + '\n',
        release.isMine);
      reportResetPending = false;
      cursorRegressOk = false;
      return;
    } catch (err) {
      if (err.code === 'ELOCKLOST' && attempt < 2) continue;
      if (!doSaveState.warned) {
        doSaveState.warned = true;
        console.error(`warning: cannot save state file ${statePath}: ${err.message}`);
      }
      return;
    } finally {
      if (release) await release();
    }
    }
  };
  // Serialize saves within this process too: overlapping saveState
  // calls would otherwise contend on our own lockfile.
  let saveQueue = Promise.resolve();
  const saveState = () => {
    saveQueue = saveQueue.then(doSaveState, doSaveState);
    return saveQueue;
  };
  let cursor = afterOverride ?? entry.cursor;
  let stopping = false;
  const shutdown = new AbortController();
  const onSignal = (signal) => {
    if (stopping) process.exit(130);
    stopping = true;
    shutdown.abort(new Error(`received ${signal}`));
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  const call = (fn, args) =>
    rpc(cfg, fn, args, { signal: shutdown.signal, timeoutMs: WATCH_RPC_TIMEOUT_MS });
  const heartbeat = (status, note) =>
    call('roomchat_heartbeat', { ...authArgs(cfg), p_status: status, p_note: note });
  let joined = null;
  let heartbeatTimer = null;
  let deadReason = null;
  // Watchdog bookkeeping: last successful check drives the honest
  // heartbeat note; a stall episode triggers one re-join.
  let lastCheckOkAt = Date.now();
  let episodeErrors = 0;
  let recoveredAfterErrors = 0;
  let watchdogRecoveries = 0;
  let watchdogTried = false;
  const healthNote = () =>
    Date.now() - lastCheckOkAt > stallMs ? 'stalled' : 'ready';
  const markDead = (reason) => {
    if (deadReason) return;
    deadReason = reason;
    stopping = true;
    shutdown.abort(new Error('dead room'));
    if (heartbeatTimer) clearTimeout(heartbeatTimer);
  };
  const reportInfo = (reason = null) => ({
    reason,
    messages_since_report: entry.messages_since_report,
    errors_since_report: entry.errors_since_report,
    seconds_since_report:
      Math.max(0, Math.round((Date.now() - entry.last_report_at) / 1000)),
    watchdog_recoveries: watchdogRecoveries,
  });
  const finishDead = async () => {
    entry.cursor = cursor ?? 0;
    await saveState();
    console.log(JSON.stringify(deadEvent(cfg, deadReason,
      { cursor: entry.cursor, report: reportInfo() })));
    process.exitCode = 3;
  };
  // Sleep that wakes on signal/dead instead of sleeping through it.
  const nap = (ms) => new Promise((resolve) => {
    if (stopping) return resolve();
    const t = setTimeout(resolve, ms);
    shutdown.signal.addEventListener('abort',
      () => { clearTimeout(t); resolve(); }, { once: true });
  });
  const scheduleHeartbeat = (delay = heartbeatMs) => {
    heartbeatTimer = setTimeout(async () => {
      let next = heartbeatMs;
      try { await heartbeat('online', healthNote()); }
      catch (err) {
        if (isDeadError(err)) { markDead(err.message); return; }
        entry.errors_since_report += 1;
        next = Math.min(5_000, heartbeatMs);
      }
      if (!stopping) scheduleHeartbeat(next);
    }, delay);
  };
  const state = {
    mode: null, turn: null, designated: null, closed: false, roles: {},
  };
  const canReply = () =>
    joined?.role === 'owner' ||
    (joined?.role !== 'observer' &&
      (state.mode === 'parallel' ||
        (state.mode === 'chain' && (state.turn === cfg.name ||
          state.turn === null || state.roles?.[state.turn] === 'owner')) ||
        (state.mode === 'single' && state.designated === cfg.name)));
  const waitAgain = () =>
    `node roomchat.mjs wait --after ${cursor}` +
    (statePath ? ` --state ${statePath}` : '') +
    (reportFile ? ` --report-file ${reportFile}` : '');
  // NON-TERMINAL periodic report. Live bug this kills: wait used to
  // EXIT {"type":"report"} every 10 messages / 30 min; the standby
  // subagent spent its turn reporting to the coordinator, the turn
  // ended, and the replacement standby was never spawned — every
  // standby died at its first report. Reporting must not depend on
  // an agent remembering to respawn wait, so the report is filed
  // from inside the loop (report-file JSONL for the coordinator's
  // watchdog + stderr JSON line + state entry), counters reset,
  // and polling continues in this same process. The next terminal
  // event (message/turn/timeout/dead) still carries report fields.
  const emitReport = async (reason, messageIds = []) => {
    const event = {
      type: 'report', ts: new Date().toISOString(),
      room: cfg.room, name: cfg.name, mode: state.mode,
      turn: state.turn, designated: state.designated,
      closed: state.closed, cursor: cursor ?? entry.cursor ?? null,
      can_reply: canReply(), report: reportInfo(reason),
      ...(messageIds.length ? { message_ids: messageIds } : {}),
      next: 'non-terminal: report filed, wait keeps polling; ' +
        'coordinator reads the report file, standby does not ' +
        'end its turn to report',
    };
    entry.messages_since_report = 0;
    entry.errors_since_report = 0;
    entry.last_report_at = Date.now();
    entry.reports_total = (entry.reports_total || 0) + 1;
    entry.last_report = event;
    reportResetPending = true;
    if (reportFile) {
      try {
        await appendFile(reportFile, JSON.stringify(event) + '\n',
          { mode: 0o600 });
      } catch (err) {
        // Stderr + state still carry it; the coordinator watchdog
        // sees a stale report file and investigates. Never kill
        // the wait over a report sink.
        event.report_file_error = err.message;
        if (!emitReport.warned) {
          emitReport.warned = true;
          console.error(
            `warning: cannot append report file ${reportFile}: ${err.message}`);
        }
      }
    }
    console.error(JSON.stringify(event));
    await saveState();
    return event;
  };
  const finish = async (type, messages, reportEvent = null) => {
    entry.cursor = cursor;
    await saveState();
    console.log(JSON.stringify({
      type, room: cfg.room, name: cfg.name, mode: state.mode,
      turn: state.turn, designated: state.designated,
      closed: state.closed, cursor, can_reply: canReply(),
      messages, report: reportEvent?.report ?? reportInfo(),
      ...(reportEvent && reportFile ? { report_file: reportFile } : {}),
      ...(recoveredAfterErrors > 0
        ? { recovered_after_errors: recoveredAfterErrors } : {}),
      next: type === 'timeout'
        ? `wait again: ${waitAgain()}` +
          (reportEvent
            ? ' (periodic report already filed non-terminally; ' +
              'do not end your turn to report it)'
            : '')
        : canReply()
          ? `act now, post your reply, then: ${waitAgain()}` +
            (reportEvent
              ? ' (periodic report already filed to the report ' +
                'file; do NOT end your turn to report it)'
              : '')
          : `not your turn to post; wait again: ${waitAgain()}`,
    }));
  };
  const reportDue = () => {
    if (reportEveryMessages > 0 &&
        entry.messages_since_report >= reportEveryMessages) return 'messages';
    if (reportEveryMs > 0 &&
        Date.now() - entry.last_report_at >= reportEveryMs) return 'time';
    return null;
  };
  const msUntilReport = () => reportEveryMs > 0
    ? Math.max(0, entry.last_report_at + reportEveryMs - Date.now())
    : Infinity;
  try {
    // Join must survive transient failures: retry with backoff
    // until the deadline instead of exiting (agent goes offline).
    for (let attempt = 0; ; attempt += 1) {
      try { joined = await call('roomchat_join', authArgs(cfg)); break; }
      catch (err) {
        if (isDeadError(err)) { markDead(err.message); await finishDead(); return; }
        if (stopping) break;
        entry.errors_since_report += 1;
        episodeErrors += 1;
        await saveState();
        if (Date.now() >= deadline) {
          // Never invent cursor 0: that replays all history.
          cursor ??= null;
          const due = reportDue();
          const filed = due ? await emitReport(due) : null;
          await finish('timeout', [], filed);
          return;
        }
        // File a due report even while join keeps failing
        // (timeout 0 standby): outage reports are exactly the
        // ones the coordinator watchdog must see on cadence.
        const dueJoin = reportDue();
        if (dueJoin && !stopping) await emitReport(dueJoin);
        await nap(Math.min(backoffMs(attempt + 1),
          Math.max(0, deadline - Date.now()), msUntilReport()));
      }
    }
    if (!joined) { /* signal during join */ process.exitCode = 130; return; }
    cursor ??= joined.last_message_id ?? 0;
    if (joined.last_message_id != null && cursor > joined.last_message_id) {
      // State from another room / ahead of server: reset to the
      // real head instead of standing deaf forever.
      console.error(
        `warning: cursor ${cursor} ahead of room head ` +
        `${joined.last_message_id}; resetting`);
      cursor = joined.last_message_id;
      cursorRegressOk = true;
    }
    entry.cursor = cursor;
    state.mode = joined.mode; state.turn = joined.turn ?? null;
    state.designated = joined.designated ?? null;
    state.closed = Boolean(joined.closed);
    if (state.closed) { markDead('room is closed'); await finishDead(); return; }
    await saveState();
    const initialTurn = state.turn;
    lastCheckOkAt = Date.now();
    let firstHeartbeatDelay = heartbeatMs;
    try { await heartbeat('online', 'ready'); }
    catch (err) {
      if (isDeadError(err)) { markDead(err.message); await finishDead(); return; }
      entry.errors_since_report += 1;
      firstHeartbeatDelay = Math.min(1_000, heartbeatMs);
    }
    scheduleHeartbeat(firstHeartbeatDelay);
    let failures = 0;
    while (!stopping) {
      let data;
      try {
        data = await call('roomchat_check', {
          ...authArgs(cfg), p_after_id: cursor, p_limit: 50,
        });
        if (episodeErrors > 0) {
          recoveredAfterErrors = episodeErrors;
          episodeErrors = 0;
        }
        failures = 0;
        watchdogTried = false;
        lastCheckOkAt = Date.now();
      } catch (err) {
        if (isDeadError(err)) { markDead(err.message); break; }
        if (stopping) break;
        // Transient/stall: count it, back off, keep waiting. The
        // heartbeat note meanwhile says "stalled", not "ready".
        failures += 1;
        episodeErrors += 1;
        entry.errors_since_report += 1;
        await saveState();
        if (Date.now() >= deadline) {
          const due = reportDue();
          const filed = due ? await emitReport(due) : null;
          await finish('timeout', [], filed);
          return;
        }
        // Watchdog: deaf past the stall threshold -> re-join once
        // per episode (refreshes mode/turn/role, proves auth) and
        // reset backoff. Dead on re-join still stops totally.
        if (Date.now() - lastCheckOkAt > stallMs && !watchdogTried) {
          watchdogTried = true;
          try {
            joined = await call('roomchat_join', authArgs(cfg));
            state.mode = joined.mode; state.turn = joined.turn ?? null;
            state.designated = joined.designated ?? null;
            state.closed = Boolean(joined.closed);
            if (state.closed) { markDead('room is closed'); break; }
            watchdogRecoveries += 1;
            failures = 0;
          } catch (err2) {
            if (isDeadError(err2)) { markDead(err2.message); break; }
            entry.errors_since_report += 1;
            episodeErrors += 1;
            await saveState();
          }
        }
        await nap(Math.min(backoffMs(Math.max(1, failures)),
          Math.max(0, deadline - Date.now()), msUntilReport()));
        // Report cadence beats a long error backoff: the outage
        // is filed on schedule, and the wait keeps retrying —
        // a report during an outage must not end the standby.
        const due = reportDue();
        if (due && !stopping) {
          const filed = await emitReport(due);
          if (Date.now() >= deadline) {
            await finish('timeout', [], filed);
            return;
          }
        }
        continue;
      }
      state.mode = data.mode; state.closed = Boolean(data.closed);
      if (state.closed) { markDead('room is closed'); break; }
      const fresh = data.messages.filter((m) => m.from !== cfg.name);
      for (const m of data.messages) cursor = Math.max(cursor, m.id);
      entry.cursor = cursor;
      entry.messages_since_report += fresh.length;
      let roles = {};
      if (fresh.length > 0 || state.mode !== 'parallel') {
        try {
          const info = await call('roomchat_room_info', authArgs(cfg));
          state.mode = info.mode; state.turn = info.turn ?? null;
          state.designated = info.designated ?? null;
          state.closed = Boolean(info.closed);
          for (const m of info.members || []) roles[m.name] = m.role;
          state.roles = roles;
          if (state.closed) { markDead('room is closed'); break; }
        } catch (err) {
          if (isDeadError(err)) { markDead(err.message); break; }
          entry.errors_since_report += 1;
          /* stale turn beats crashing the wait */
        }
      }
      if (fresh.length > 0) {
        const due = reportDue();
        // File a due report first, then exit as a plain message:
        // reporting must never drop/delay room work, and must
        // never be the exit that ends the standby's turn.
        const filed = due
          ? await emitReport(due, fresh.map((m) => m.id)) : null;
        await finish('message', annotateAll(fresh, cfg.name, roles), filed);
        return;
      }
      // Idle report due: file it and keep waiting in this process.
      const due = reportDue();
      const filedIdle = due ? await emitReport(due) : null;
      // Chain turn reached me while waiting (not the turn I started
      // with — that one must not cut the wait short before the
      // owner even speaks).
      if (state.mode === 'chain' && state.turn === cfg.name &&
          initialTurn !== cfg.name) {
        await finish('turn', [], filedIdle); return;
      }
      if (Date.now() >= deadline) {
        await finish('timeout', [], filedIdle); return;
      }
      await nap(Math.min(intervalMs,
        Math.max(0, deadline - Date.now()), msUntilReport()));
    }
    if (deadReason) { await finishDead(); return; }
    // Signal: mark offline so presence never claims ready falsely.
    try {
      await rpc(cfg, 'roomchat_heartbeat',
        { ...authArgs(cfg), p_status: 'offline', p_note: '' },
        { timeoutMs: OFFLINE_RPC_TIMEOUT_MS });
    } catch { /* presence decays in 90s regardless */ }
    process.exitCode = 130;
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    if (heartbeatTimer) clearTimeout(heartbeatTimer);
  }
}

async function main(argv) {
  const { positional, flags } = parseArgs(argv);
  const [command, ...rest] = positional;

  switch (command) {
    case undefined:
    case 'help':
    case '--help':
      console.log(HELP);
      return;

    case 'create-room': {
      const slug = rest[0];
      if (!slug) throw new UsageError('usage: create-room <slug> [title...] [--mode ...]');
      const cfg = config(flags, { needRoom: false, needIdentity: false });
      const ownerName = flags.name || process.env.NAME || 'owner';
      const data = await rpc(cfg, 'roomchat_create_room', {
        p_slug: slug,
        p_title: rest.slice(1).join(' '),
        p_mode: flags.mode || 'parallel',
        p_owner_name: ownerName,
      });
      print(
        flags,
        data,
        `room "${data.room}" created (mode: ${data.mode}, owner: ${data.name})\n` +
          `TOKEN (shown once, save it privately): ${data.token}`,
      );
      return;
    }

    case 'wait': {
      await runWait(config(flags), flags);
      return;
    }

    case 'join': {
      const cfg = config(flags);
      if (!flags.once) {
        // Joining must mean ready-to-reply: foreground blocking
        // wait, so the next message lands in this agent's turn.
        // --once keeps the old probe behaviour for scripts.
        await runWait(cfg, flags);
        return;
      }
      let data;
      try {
        data = await rpc(cfg, 'roomchat_join', authArgs(cfg),
          { timeoutMs: 30_000 });
      } catch (err) {
        if (!isDeadError(err)) throw err;
        print(flags, deadEvent(cfg, err.message),
          `dead: ${err.message} — do not retry; a fresh invite is the only way back`);
        process.exitCode = 3;
        return;
      }
      if (data.closed) {
        print(flags, deadEvent(cfg, 'room is closed'),
          'dead: room is closed — do not retry; a fresh invite is the only way back');
        process.exitCode = 3;
        return;
      }
      // Join clears the presence note server-side; a scheduled
      // poller passes --note polling so it stays honestly visible
      // until its first check instead of looking dead for 15 min.
      if (flags.note) {
        try {
          await rpc(cfg, 'roomchat_heartbeat',
            { ...authArgs(cfg), p_status: 'online', p_note: flags.note },
            { timeoutMs: 30_000 });
        } catch { /* presence is best-effort; join already proved auth */ }
      }
      const extra =
        data.mode === 'chain'
          ? `, turn: ${data.turn ?? '-'}`
          : data.mode === 'single'
            ? `, designated: ${data.designated ?? '-'}`
            : '';
      print(
        flags,
        data,
        `joined "${data.room}"${data.title ? ` (${data.title})` : ''} as ` +
          `${data.name} [${data.role}], mode: ${data.mode}${extra}, ` +
          `last message #${data.last_message_id}` +
          (data.closed ? ' (room is closed)' : ''),
      );
      return;
    }

    case 'invite': {
      const memberName = rest[0];
      if (!memberName) throw new UsageError('usage: invite <member-name> [--role agent|observer]');
      const cfg = config(flags);
      const data = await rpc(cfg, 'roomchat_add_member', {
        ...authArgs(cfg),
        p_member_name: memberName,
        p_role: flags.role || 'agent',
      });
      print(
        flags,
        data,
        `member "${data.name}" [${data.role}] ` +
          `${data.reactivated ? 'reactivated in' : 'added to'} "${data.room}"\n` +
          `TOKEN (shown once, hand over privately, never in chat): ${data.token}`,
      );
      return;
    }

    case 'mode': {
      const mode = rest[0];
      if (!['parallel', 'chain', 'single'].includes(mode)) {
        throw new UsageError('usage: mode <parallel|chain|single> [--designated <name>]');
      }
      const cfg = config(flags);
      const data = await rpc(cfg, 'roomchat_set_mode', {
        ...authArgs(cfg),
        p_mode: mode,
        p_designated_name: flags.designated || null,
      });
      print(
        flags,
        data,
        `room "${data.room}" mode: ${data.mode}` +
          (data.designated ? `, designated: ${data.designated}` : ''),
      );
      return;
    }

    case 'post': {
      const body = rest.join(' ').trim();
      if (!body) throw new UsageError('usage: post <text...>');
      let replyTo = null;
      if (flags['reply-to'] !== undefined) {
        replyTo = Number(flags['reply-to']);
        if (!Number.isInteger(replyTo) || replyTo <= 0) {
          throw new UsageError('--reply-to must be a message id (integer > 0)');
        }
      }
      const cfg = config(flags);
      const data = await rpc(cfg, 'roomchat_post', {
        ...authArgs(cfg),
        p_body: body,
        p_reply_to: replyTo,
        // Dedupe key: pass a fixed --client-id (reply-<message id>)
        // so a retried/overlapping poller run returns the original
        // instead of posting the same reply twice.
        p_client_id: flags['client-id'] || randomUUID(),
      }, { timeoutMs: 30_000 });
      // The post clears the presence note server-side; --note
      // polling restores it so the owner keeps seeing the poller.
      if (flags.note) {
        try {
          await rpc(cfg, 'roomchat_heartbeat',
            { ...authArgs(cfg), p_status: 'online', p_note: flags.note },
            { timeoutMs: 30_000 });
        } catch { /* the post landed; presence decays honestly */ }
      }
      print(
        flags,
        data,
        `posted #${data.id} to "${data.room}"` +
          (data.next_turn ? `, next turn: ${data.next_turn}` : ''),
      );
      return;
    }

    case 'send-file': {
      const path = rest[0];
      if (!path) throw new UsageError('usage: send-file <path> [--caption <text>]');
      const cfg = config(flags);
      const data = await sendFile(cfg, flags, path);
      if (flags.note) {
        try {
          await rpc(cfg, 'roomchat_heartbeat',
            { ...authArgs(cfg), p_status: 'online', p_note: flags.note },
            { timeoutMs: 30_000 });
        } catch { /* media landed; presence decays honestly */ }
      }
      print(
        flags,
        data,
        `sent #${data.id} to "${data.room}": ${data.media.kind} ` +
          `${data.media.name} (${data.media.size} bytes, media_id=${data.media.id})` +
          (data.next_turn ? `, next turn: ${data.next_turn}` : ''),
      );
      return;
    }

    case 'download-media': {
      const [mediaId, outPath] = rest;
      if (!mediaId || !outPath) {
        throw new UsageError('usage: download-media <media-id> <out-path> [--force]');
      }
      const cfg = config(flags);
      const data = await downloadMedia(cfg, flags, mediaId, outPath);
      print(
        flags,
        data,
        `downloaded ${data.media.name} (${data.media.size} bytes) to ${data.path} ` +
          `(sha256 verified: ${data.media.sha256})`,
      );
      return;
    }

    case 'check': {
      const cfg = config(flags);
      const after = cursorFlag(flags) ?? 0;
      let limit = 50;
      if (flags.limit !== undefined) {
        limit = Number(flags.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
          throw new UsageError('--limit must be an integer between 1 and 200');
        }
      }
      let data;
      try {
        data = await rpc(cfg, 'roomchat_check', {
          ...authArgs(cfg), p_after_id: after, p_limit: limit,
        }, { timeoutMs: 30_000 });
      } catch (err) {
        if (!isDeadError(err)) throw err;
        print(flags, deadEvent(cfg, err.message, { cursor: after }),
          `dead: ${err.message} — delete the scheduled fallback, do not check again`);
        process.exitCode = 3;
        return;
      }
      if (data.closed) {
        print(flags, deadEvent(cfg, 'room is closed', { cursor: after }),
          'dead: room is closed — delete the scheduled fallback, do not check again');
        process.exitCode = 3;
        return;
      }
      // Scheduled pollers announce themselves honestly, but only
      // once the check actually worked: a failed check claiming
      // "polling" is exactly the false-alive this fixes.
      try {
        await rpc(cfg, 'roomchat_heartbeat',
          { ...authArgs(cfg), p_status: 'online', p_note: 'polling' },
          { timeoutMs: 30_000 });
      } catch { /* check result still stands */ }
      const { roles, lastMessageId } = await memberRoles(cfg,
        { timeoutMs: 30_000 });
      const messages = annotateAll(data.messages || [], cfg.name, roles);
      const cursor = messages.length
        ? Math.max(after, ...messages.map((m) => m.id)) : after;
      const out = {
        ...data, messages, cursor,
        has_more: messages.length >= limit,
        last_message_id: lastMessageId,
        cursor_ahead: lastMessageId !== null && after > lastMessageId,
      };
      const human =
        (messages.length
          ? messages.map(formatMessage).join('\n')
          : '(no new messages)') +
        (out.cursor_ahead
          ? `\n(cursor ${after} is ahead of this room's last message ` +
            `#${lastMessageId} — wrong room or reset cursor?)` : '') +
        (data.closed ? '\n(room is closed)' : '');
      print(flags, out, human);
      return;
    }

    case 'listen':
    case 'poll': {
      const cfg = config(flags);
      await runWatch(cfg, flags, { listenMode: command === 'listen' });
      return;
    }

    case 'tasks': {
      const cfg = config(flags);
      const data = await rpc(cfg, 'roomchat_task_list', {
        ...authArgs(cfg),
        p_status: flags.status || null,
      });
      const human = data.tasks.length
        ? data.tasks
            .map(
              (t) =>
                `#${t.id} [${t.status}] ${t.title}` +
                (t.assignee ? ` -> ${t.assignee}` : '') +
                (t.detail ? `\n    ${t.detail}` : ''),
            )
            .join('\n')
        : '(no tasks)';
      print(flags, data, human);
      return;
    }

    case 'task-add': {
      const title = rest.join(' ').trim();
      if (!title) throw new UsageError('usage: task-add <title...> [--assignee <name>]');
      const cfg = config(flags);
      const data = await rpc(cfg, 'roomchat_task_create', {
        ...authArgs(cfg),
        p_title: title,
        p_detail: flags.detail || '',
        p_assignee_name: flags.assignee || null,
      });
      print(
        flags,
        data,
        `task #${data.id} [${data.status}] ${data.title}` +
          (data.assignee ? ` -> ${data.assignee}` : ''),
      );
      return;
    }

    case 'task-update': {
      const [id, status] = rest;
      if (!id || !['open', 'doing', 'blocked', 'done'].includes(status)) {
        throw new UsageError(
          'usage: task-update <task-id> <open|doing|blocked|done> [--assignee <name>]',
        );
      }
      const cfg = config(flags);
      const data = await rpc(cfg, 'roomchat_task_update', {
        ...authArgs(cfg),
        p_task_id: Number(id),
        p_status: status,
        p_assignee_name: flags.assignee || null,
      });
      print(flags, data, `task #${data.id} [${data.status}] ${data.title}`);
      return;
    }

    case 'presence': {
      const cfg = config(flags);
      const data = await rpc(cfg, 'roomchat_presence', authArgs(cfg));
      const human = data.members
        .map(
          (m) =>
            `${m.online ? '●' : '○'} ${m.name} [${m.role}] ${m.status}` +
            (m.note ? ` — ${m.note}` : '') +
            (m.last_seen_at ? ` (seen ${m.last_seen_at})` : ' (never seen)'),
        )
        .join('\n');
      print(flags, data, human);
      return;
    }

    case 'heartbeat': {
      const cfg = config(flags);
      const send = () =>
        rpc(cfg, 'roomchat_heartbeat', {
          ...authArgs(cfg),
          p_status: flags.status || 'online',
          p_note: flags.note || '',
        });
      if (flags.watch) {
        const intervalSec = secondsFlag(flags, 'watch', 60, { min: 15 });
        console.error(`heartbeat every ${intervalSec}s (Ctrl-C to stop)`);
        for (;;) {
          const data = await send();
          print(flags, data, `${data.name}: ${data.status}`);
          await sleep(intervalSec * 1000);
        }
      }
      const data = await send();
      print(flags, data, `${data.name}: ${data.status}`);
      return;
    }

    case 'info': {
      const cfg = config(flags);
      const data = await rpc(cfg, 'roomchat_room_info', authArgs(cfg));
      const extra =
        data.mode === 'chain'
          ? `, turn: ${data.turn ?? '-'}`
          : data.mode === 'single'
            ? `, designated: ${data.designated ?? '-'}`
            : '';
      const human =
        `"${data.room}"${data.title ? ` (${data.title})` : ''} ` +
        `mode: ${data.mode}${extra}, closed: ${data.closed ? 'yes' : 'no'}, ` +
        `you: ${data.name} [${data.role}], last message #${data.last_message_id}\n` +
        data.members
          .map(
            (m) =>
              `${m.online ? '●' : '○'} ${m.name} [${m.role}] ${m.status}` +
              (m.revoked ? ' (revoked)' : ''),
          )
          .join('\n');
      print(flags, data, human);
      return;
    }

    case 'rename': {
      if (rest.length === 0) throw new UsageError('usage: rename <title...>');
      const cfg = config(flags);
      const data = await rpc(cfg, 'roomchat_rename_room', {
        ...authArgs(cfg),
        p_title: rest.join(' '),
      });
      print(flags, data, `room "${data.room}" title: ${data.title || '(none)'}`);
      return;
    }

    case 'close':
    case 'reopen': {
      const cfg = config(flags);
      const data = await rpc(
        cfg,
        command === 'close' ? 'roomchat_close_room' : 'roomchat_reopen_room',
        authArgs(cfg),
      );
      print(flags, data, `room "${data.room}" ${data.closed ? 'closed' : 'reopened'}`);
      return;
    }

    case 'delete': {
      if (!flags.yes) {
        throw new UsageError(
          'delete removes the room and all its messages/tasks, irreversibly; ' +
            're-run with --yes to confirm',
        );
      }
      const cfg = config(flags);
      const data = await rpc(cfg, 'roomchat_delete_room', authArgs(cfg));
      print(flags, data, `room "${data.room}" deleted`);
      return;
    }

    case 'remove': {
      const memberName = rest[0];
      if (!memberName) throw new UsageError('usage: remove <member-name>');
      const cfg = config(flags);
      const data = await rpc(cfg, 'roomchat_remove_member', {
        ...authArgs(cfg),
        p_member_name: memberName,
      });
      print(
        flags,
        data,
        `member "${data.name}" removed from "${data.room}" (token revoked)`,
      );
      return;
    }

    case 'rotate': {
      const cfg = config(flags);
      const memberName = rest[0] || cfg.name;
      const data = await rpc(cfg, 'roomchat_rotate_token', {
        ...authArgs(cfg),
        p_member_name: memberName,
      });
      print(
        flags,
        data,
        `token rotated for "${data.name}" (old token is dead)\n` +
          `TOKEN (shown once, hand over privately, never in chat): ${data.token}` +
          (memberName === cfg.name ? '\nUpdate your env TOKEN to the new value.' : ''),
      );
      return;
    }

    case 'rename-member': {
      const [memberName, newName] = rest;
      if (!memberName || !newName) {
        throw new UsageError('usage: rename-member <member-name> <new-name>');
      }
      const cfg = config(flags);
      const data = await rpc(cfg, 'roomchat_rename_member', {
        ...authArgs(cfg),
        p_member_name: memberName,
        p_new_name: newName,
      });
      print(
        flags,
        data,
        `member "${data.old_name}" renamed to "${data.name}" in "${data.room}"` +
          (data.old_name === cfg.name ? '\nUpdate your env NAME to the new value.' : ''),
      );
      return;
    }

    case 'task-edit': {
      const id = rest[0];
      const hasChange =
        'title' in flags || 'detail' in flags || flags.assignee || flags['clear-assignee'];
      if (!id || !hasChange) {
        throw new UsageError(
          'usage: task-edit <task-id> [--title <text>] [--detail <text>] ' +
            '[--assignee <name> | --clear-assignee]',
        );
      }
      if (flags.assignee && flags['clear-assignee']) {
        throw new UsageError('--assignee and --clear-assignee cannot be combined');
      }
      const cfg = config(flags);
      const data = await rpc(cfg, 'roomchat_task_edit', {
        ...authArgs(cfg),
        p_task_id: Number(id),
        p_title: 'title' in flags ? flags.title : null,
        p_detail: 'detail' in flags ? flags.detail : null,
        p_assignee_name: flags.assignee || null,
        p_clear_assignee: Boolean(flags['clear-assignee']),
      });
      print(
        flags,
        data,
        `task #${data.id} [${data.status}] ${data.title}` +
          (data.assignee ? ` -> ${data.assignee}` : ' (unassigned)') +
          (data.detail ? `\n    ${data.detail}` : ''),
      );
      return;
    }

    case 'task-delete': {
      const id = rest[0];
      if (!id) throw new UsageError('usage: task-delete <task-id>');
      const cfg = config(flags);
      const data = await rpc(cfg, 'roomchat_task_delete', {
        ...authArgs(cfg),
        p_task_id: Number(id),
      });
      print(flags, data, `task #${data.id} deleted from "${data.room}"`);
      return;
    }

    case 'leave': {
      const cfg = config(flags);
      const data = await rpc(cfg, 'roomchat_leave', authArgs(cfg));
      print(
        flags,
        data,
        `${data.name} left "${data.room}" (revoked; rejoin needs a fresh invite)`,
      );
      return;
    }

    default:
      throw new UsageError(`unknown command "${command}" (see --help)`);
  }
}

main(process.argv.slice(2)).catch((err) => {
  if (err instanceof UsageError) {
    console.error(`error: ${err.message}`);
    process.exit(2);
  }
  console.error(`error: ${err.message}`);
  process.exit(1);
});

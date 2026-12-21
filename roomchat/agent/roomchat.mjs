#!/usr/bin/env node
// Muse Deck Roomchat — agent CLI. Zero dependencies, Node >= 18 (fetch).
//
// Config comes from the environment (flags override, except the token
// which is env-only so it never lands in shell history / process lists):
//   SUPABASE_URL   e.g. https://<project-ref>.supabase.co
//   ANON_KEY       Supabase anon / publishable key (SUPABASE_ANON_KEY ok)
//   ROOM           room slug
//   NAME           this agent's member name in the room
//   TOKEN          this agent's roomchat token (secret, shown once)
//
// Never put a service_role key here. The anon key + per-agent TOKEN is
// the whole credential story; the server validates TOKEN on every RPC.

import { createHash, randomUUID } from 'node:crypto';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';

const HELP = `roomchat — Muse Deck roomchat agent CLI (zero-dep, Node >= 18)

Env: SUPABASE_URL, ANON_KEY (or SUPABASE_ANON_KEY), ROOM, NAME, TOKEN
Flags override env: --url, --anon-key, --room, --name. TOKEN is env-only.
Add --json to any command for machine-readable output.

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
  post <text...> [--reply-to <message-id>]
      Post a message. Server enforces the relay mode; a turn violation
      is an error, not a queue — check, wait, retry.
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
  check [--after <message-id>] [--limit <n>]
      Print messages after the cursor id (default: from the start).
  poll [--after <message-id>] [--interval <seconds>]
      Keep printing new messages (default every 10s, min 5s) and send a
      presence heartbeat. Ctrl-C to stop.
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

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h') {
      positional.push('help');
    } else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 2) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else if (arg === '--json' || arg === '--yes' || arg === '--clear-assignee' || arg === '--force') {
        flags[arg.slice(2)] = true;
      } else if (arg === '--help' || arg === '-h') {
        positional.push('help');
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) {
          throw new UsageError(`flag ${arg} needs a value`);
        }
        flags[arg.slice(2)] = next;
        i += 1;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

class UsageError extends Error {}
class RpcError extends Error {}

function config(flags, { needRoom = true, needIdentity = true } = {}) {
  const url = (flags.url || process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const anonKey =
    flags['anon-key'] || process.env.ANON_KEY || process.env.SUPABASE_ANON_KEY || '';
  const room = flags.room || process.env.ROOM || '';
  const name = flags.name || process.env.NAME || '';
  const token = process.env.TOKEN || '';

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
  return { url, anonKey, room, name, token };
}

// Call a PostgREST RPC. New-style publishable keys (sb_publishable_...)
// go in the apikey header only; legacy anon JWTs also ride as Bearer.
async function rpc(cfg, fn, args) {
  const headers = { 'Content-Type': 'application/json', apikey: cfg.anonKey };
  if (!cfg.anonKey.startsWith('sb_')) {
    headers.Authorization = `Bearer ${cfg.anonKey}`;
  }
  let res;
  try {
    res = await fetch(`${cfg.url}/rest/v1/rpc/${fn}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(args),
    });
  } catch (err) {
    throw new RpcError(`cannot reach ${cfg.url}: ${err.cause?.message || err.message}`);
  }
  const text = await res.text();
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
  const reply = m.reply_to ? ` (reply to #${m.reply_to})` : '';
  const media = m.media
    ? ` [${m.media.kind}: ${m.media.name} (${m.media.size} bytes, ` +
      `media_id=${m.media.id})]`
    : '';
  const body = m.body ? `: ${m.body}` : media ? ':' : ': ';
  return `#${m.id} ${m.from}${reply}${body}${media}`;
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
  const type = MEDIA_TYPES[extname(path).toLowerCase()];
  if (!type) {
    throw new UsageError(
      `unsupported file type "${extname(path) || '(no extension)'}" — ` +
        'images: png/jpg/webp/gif (max 8 MB), videos: mp4/webm/mov (max 25 MB)',
    );
  }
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
    p_client_id: randomUUID(),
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

    case 'join': {
      const cfg = config(flags);
      const data = await rpc(cfg, 'roomchat_join', authArgs(cfg));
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
      const cfg = config(flags);
      const data = await rpc(cfg, 'roomchat_post', {
        ...authArgs(cfg),
        p_body: body,
        p_reply_to: flags['reply-to'] ? Number(flags['reply-to']) : null,
        // Dedupe key: if this exact call is retried by a wrapper, the
        // server returns the original instead of posting twice.
        p_client_id: randomUUID(),
      });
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
      const data = await rpc(cfg, 'roomchat_check', {
        ...authArgs(cfg),
        p_after_id: flags.after ? Number(flags.after) : 0,
        p_limit: flags.limit ? Number(flags.limit) : 50,
      });
      const human =
        (data.messages.length
          ? data.messages.map(formatMessage).join('\n')
          : '(no new messages)') + (data.closed ? '\n(room is closed)' : '');
      print(flags, data, human);
      return;
    }

    case 'poll': {
      const cfg = config(flags);
      const intervalSec = Math.max(5, Number(flags.interval || 10));
      let after = flags.after ? Number(flags.after) : 0;
      let lastHeartbeat = 0;
      let closedNoted = false;
      console.error(
        `polling "${cfg.room}" every ${intervalSec}s after #${after} (Ctrl-C to stop)`,
      );
      for (;;) {
        const data = await rpc(cfg, 'roomchat_check', {
          ...authArgs(cfg),
          p_after_id: after,
          p_limit: 50,
        });
        for (const m of data.messages) {
          console.log(flags.json ? JSON.stringify(m) : formatMessage(m));
          after = Math.max(after, m.id);
        }
        if (data.closed && !closedNoted) {
          console.error(`room "${cfg.room}" is closed (history only)`);
          closedNoted = true;
        }
        if (Date.now() - lastHeartbeat > 30_000) {
          await rpc(cfg, 'roomchat_heartbeat', {
            ...authArgs(cfg),
            p_status: 'online',
            p_note: '',
          });
          lastHeartbeat = Date.now();
        }
        await sleep(intervalSec * 1000);
      }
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
        const intervalSec = Math.max(15, Number(flags.watch));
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

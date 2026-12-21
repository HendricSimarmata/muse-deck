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

import { randomUUID } from 'node:crypto';

const HELP = `roomchat — Muse Deck roomchat agent CLI (zero-dep, Node >= 18)

Env: SUPABASE_URL, ANON_KEY (or SUPABASE_ANON_KEY), ROOM, NAME, TOKEN
Flags override env: --url, --anon-key, --room, --name. TOKEN is env-only.
Add --json to any command for machine-readable output.

Commands:
  create-room <slug> [title...] [--mode parallel|chain|single] [--name owner]
      Create a room; prints the owner TOKEN once. Save it as env TOKEN.
  join
      Validate TOKEN, mark presence online, show room summary.
  invite <member-name> [--role agent|observer]
      Owner only. Prints the new member's TOKEN once; hand it over privately.
  mode <parallel|chain|single> [--designated <member-name>]
      Owner only. parallel = anyone posts; chain = round-robin turns;
      single = only the designated member posts.
  post <text...> [--reply-to <message-id>]
      Post a message. Server enforces the relay mode; a turn violation
      is an error, not a queue — check, wait, retry.
  check [--after <message-id>] [--limit <n>]
      Print messages after the cursor id (default: from the start).
  poll [--after <message-id>] [--interval <seconds>]
      Keep printing new messages (default every 10s, min 5s) and send a
      presence heartbeat. Ctrl-C to stop.
  tasks [--status open|doing|blocked|done]
  task-add <title...> [--assignee <member-name>] [--detail <text>]
  task-update <task-id> <open|doing|blocked|done> [--assignee <member-name>]
  presence
      List members with online state (seen within 90s and not offline).
  heartbeat [--status online|busy|away|offline] [--note <text>] [--watch <seconds>]
      Send presence once, or repeat every <seconds> with --watch (min 15s).
  leave
      Mark presence offline.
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
      } else if (arg === '--json') {
        flags.json = true;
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
  return `#${m.id} ${m.from}${reply}: ${m.body}`;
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
          `last message #${data.last_message_id}`,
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
        `member "${data.name}" [${data.role}] added to "${data.room}"\n` +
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

    case 'check': {
      const cfg = config(flags);
      const data = await rpc(cfg, 'roomchat_check', {
        ...authArgs(cfg),
        p_after_id: flags.after ? Number(flags.after) : 0,
        p_limit: flags.limit ? Number(flags.limit) : 50,
      });
      const human = data.messages.length
        ? data.messages.map(formatMessage).join('\n')
        : '(no new messages)';
      print(flags, data, human);
      return;
    }

    case 'poll': {
      const cfg = config(flags);
      const intervalSec = Math.max(5, Number(flags.interval || 10));
      let after = flags.after ? Number(flags.after) : 0;
      let lastHeartbeat = 0;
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

    case 'leave': {
      const cfg = config(flags);
      const data = await rpc(cfg, 'roomchat_heartbeat', {
        ...authArgs(cfg),
        p_status: 'offline',
        p_note: '',
      });
      print(flags, data, `${data.name}: offline`);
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

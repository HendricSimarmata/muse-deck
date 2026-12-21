#!/usr/bin/env node
// Muse Deck Roomchat — end-to-end test against a local mock PostgREST.
//
// The mock is an in-memory re-implementation of the RPC contract in
// roomchat/supabase/schema.sql (same function names, argument names,
// return shapes, token hashing, and relay-mode enforcement). The test
// drives the real CLI (roomchat/agent/roomchat.mjs) as a child process
// with two dummy agents, so CLI + wire format + semantics are all
// exercised without a Supabase project.
//
// Run: node roomchat/e2e/mock-test.mjs   (exit 0 = PASS)

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'agent', 'roomchat.mjs');

// ------------------------------------------------------------------ mock
// Mirrors schema.sql. Tokens are stored only as sha256 hashes, exactly
// like members.token_hash; relay modes are enforced in roomchat_post.

const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
const newToken = () => `rc_${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;

class RpcFailure extends Error {
  constructor(message, status = 403) {
    super(message);
    this.status = status;
  }
}

const db = {
  rooms: new Map(), // slug -> room
  members: [], // {id, roomSlug, name, role, tokenHash, position}
  messages: [], // {id, roomSlug, from, body, reply_to, client_id, created_at}
  tasks: [], // {id, roomSlug, title, detail, status, assignee, created_by, ...}
  presence: new Map(), // memberId -> {status, note, last_seen_at}
  nextMessageId: 1,
  nextTaskId: 1,
};

function auth(p_room, p_name, p_token) {
  const room = db.rooms.get(p_room);
  const member = db.members.find(
    (m) => m.roomSlug === p_room && m.name === p_name && m.tokenHash === sha256(p_token ?? ''),
  );
  if (!room || !member) {
    throw new RpcFailure('roomchat: invalid room, name, or token');
  }
  return { room, member };
}

function touchPresence(member, status, note = '') {
  db.presence.set(member.id, {
    status,
    note,
    last_seen_at: new Date().toISOString(),
  });
}

const rpcImpl = {
  roomchat_create_room({ p_slug, p_title, p_mode, p_owner_name }) {
    const mode = p_mode || 'parallel';
    if (!['parallel', 'chain', 'single'].includes(mode)) {
      throw new RpcFailure('roomchat: mode must be parallel, chain, or single', 400);
    }
    if (db.rooms.has(p_slug)) {
      throw new RpcFailure('roomchat: room slug already taken', 409);
    }
    const token = newToken();
    const owner = {
      id: randomUUID(),
      roomSlug: p_slug,
      name: p_owner_name,
      role: 'owner',
      tokenHash: sha256(token),
      position: 1,
    };
    db.rooms.set(p_slug, {
      slug: p_slug,
      title: p_title ?? '',
      mode,
      turnMemberId: mode === 'chain' ? owner.id : null,
      designatedMemberId: mode === 'single' ? owner.id : null,
    });
    db.members.push(owner);
    touchPresence(owner, 'online');
    return { room: p_slug, title: p_title ?? '', mode, name: p_owner_name, role: 'owner', token };
  },

  roomchat_add_member({ p_room, p_name, p_token, p_member_name, p_role }) {
    const { member } = auth(p_room, p_name, p_token);
    if (member.role !== 'owner') {
      throw new RpcFailure('roomchat: only the room owner can add members');
    }
    const role = p_role || 'agent';
    if (!['agent', 'observer'].includes(role)) {
      throw new RpcFailure('roomchat: role must be agent or observer', 400);
    }
    const inRoom = db.members.filter((m) => m.roomSlug === p_room);
    if (inRoom.length >= 32) throw new RpcFailure('roomchat: room member limit (32) reached');
    if (inRoom.some((m) => m.name === p_member_name)) {
      throw new RpcFailure('roomchat: member name already exists in this room', 409);
    }
    const token = newToken();
    db.members.push({
      id: randomUUID(),
      roomSlug: p_room,
      name: p_member_name,
      role,
      tokenHash: sha256(token),
      position: inRoom.length + 1,
    });
    return { room: p_room, name: p_member_name, role, token };
  },

  roomchat_join({ p_room, p_name, p_token }) {
    const { room, member } = auth(p_room, p_name, p_token);
    touchPresence(member, 'online');
    const nameOf = (id) => db.members.find((m) => m.id === id)?.name ?? null;
    const last = db.messages.filter((m) => m.roomSlug === p_room).at(-1);
    return {
      room: p_room,
      title: room.title,
      mode: room.mode,
      name: member.name,
      role: member.role,
      turn: nameOf(room.turnMemberId),
      designated: nameOf(room.designatedMemberId),
      last_message_id: last?.id ?? 0,
    };
  },

  roomchat_set_mode({ p_room, p_name, p_token, p_mode, p_designated_name }) {
    const { room, member } = auth(p_room, p_name, p_token);
    if (member.role !== 'owner') {
      throw new RpcFailure('roomchat: only the room owner can set the mode');
    }
    if (!['parallel', 'chain', 'single'].includes(p_mode)) {
      throw new RpcFailure('roomchat: mode must be parallel, chain, or single', 400);
    }
    const eligible = db.members
      .filter((m) => m.roomSlug === p_room && m.role !== 'observer')
      .sort((a, b) => a.position - b.position);
    room.mode = p_mode;
    room.turnMemberId = p_mode === 'chain' ? eligible[0].id : null;
    let designatedName = null;
    if (p_mode === 'single') {
      const designated = p_designated_name
        ? eligible.find((m) => m.name === p_designated_name)
        : member;
      if (!designated) {
        throw new RpcFailure('roomchat: designated member not found (or observer)', 400);
      }
      room.designatedMemberId = designated.id;
      designatedName = designated.name;
    } else {
      room.designatedMemberId = null;
    }
    return { room: p_room, mode: p_mode, designated: designatedName };
  },

  roomchat_post({ p_room, p_name, p_token, p_body, p_reply_to, p_client_id }) {
    const { room, member } = auth(p_room, p_name, p_token);
    if (member.role === 'observer') throw new RpcFailure('roomchat: observers cannot post');
    if (!p_body?.trim() || p_body.length > 8000) {
      throw new RpcFailure('roomchat: body must be 1-8000 characters', 400);
    }
    if (p_client_id) {
      const existing = db.messages.find(
        (m) => m.from === member.name && m.roomSlug === p_room && m.client_id === p_client_id,
      );
      if (existing) {
        return { id: existing.id, room: p_room, from: member.name, body: existing.body, duplicate: true };
      }
    }
    const nameOf = (id) => db.members.find((m) => m.id === id)?.name ?? 'nobody';
    if (room.mode === 'chain' && room.turnMemberId !== member.id) {
      throw new RpcFailure(
        `roomchat: not your turn (chain mode, waiting for ${nameOf(room.turnMemberId)})`,
      );
    }
    if (room.mode === 'single' && room.designatedMemberId !== member.id) {
      throw new RpcFailure(
        `roomchat: only the designated member (${nameOf(room.designatedMemberId)}) may post (single mode)`,
      );
    }
    if (
      p_reply_to != null &&
      !db.messages.some((m) => m.id === p_reply_to && m.roomSlug === p_room)
    ) {
      throw new RpcFailure('roomchat: reply_to message not in this room', 400);
    }
    const msg = {
      id: db.nextMessageId++,
      roomSlug: p_room,
      from: member.name,
      body: p_body,
      reply_to: p_reply_to ?? null,
      client_id: p_client_id || null,
      created_at: new Date().toISOString(),
    };
    db.messages.push(msg);

    let nextTurn = null;
    if (room.mode === 'chain') {
      const eligible = db.members
        .filter((m) => m.roomSlug === p_room && m.role !== 'observer')
        .sort((a, b) => a.position - b.position);
      const next =
        eligible.find((m) => m.position > member.position) ?? eligible[0];
      room.turnMemberId = next.id;
      nextTurn = next.name;
    }
    touchPresence(member, 'online');
    return {
      id: msg.id,
      room: p_room,
      from: member.name,
      body: p_body,
      mode: room.mode,
      next_turn: nextTurn,
      duplicate: false,
    };
  },

  roomchat_check({ p_room, p_name, p_token, p_after_id, p_limit }) {
    const { room } = auth(p_room, p_name, p_token);
    const limit = Math.min(Math.max(p_limit ?? 50, 1), 200);
    const messages = db.messages
      .filter((m) => m.roomSlug === p_room && m.id > (p_after_id ?? 0))
      .slice(0, limit)
      .map(({ id, from, body, reply_to, created_at }) => ({ id, from, body, reply_to, created_at }));
    return { room: p_room, mode: room.mode, messages };
  },

  roomchat_task_create({ p_room, p_name, p_token, p_title, p_detail, p_assignee_name }) {
    const { member } = auth(p_room, p_name, p_token);
    if (member.role === 'observer') {
      throw new RpcFailure('roomchat: observers cannot create tasks');
    }
    if (!p_title?.trim() || p_title.length > 300) {
      throw new RpcFailure('roomchat: title must be 1-300 characters', 400);
    }
    if (
      p_assignee_name &&
      !db.members.some((m) => m.roomSlug === p_room && m.name === p_assignee_name)
    ) {
      throw new RpcFailure('roomchat: assignee not a member of this room', 400);
    }
    const task = {
      id: db.nextTaskId++,
      roomSlug: p_room,
      title: p_title,
      detail: p_detail ?? '',
      status: 'open',
      assignee: p_assignee_name || null,
      created_by: member.name,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      done_at: null,
    };
    db.tasks.push(task);
    const { roomSlug, ...pub } = task;
    return { room: p_room, ...pub };
  },

  roomchat_task_list({ p_room, p_name, p_token, p_status }) {
    auth(p_room, p_name, p_token);
    if (p_status && !['open', 'doing', 'blocked', 'done'].includes(p_status)) {
      throw new RpcFailure('roomchat: status must be open, doing, blocked, or done', 400);
    }
    const tasks = db.tasks
      .filter((t) => t.roomSlug === p_room && (!p_status || t.status === p_status))
      .map(({ roomSlug, ...pub }) => pub);
    return { room: p_room, tasks };
  },

  roomchat_task_update({ p_room, p_name, p_token, p_task_id, p_status, p_assignee_name }) {
    const { member } = auth(p_room, p_name, p_token);
    if (member.role === 'observer') {
      throw new RpcFailure('roomchat: observers cannot update tasks');
    }
    if (p_status && !['open', 'doing', 'blocked', 'done'].includes(p_status)) {
      throw new RpcFailure('roomchat: status must be open, doing, blocked, or done', 400);
    }
    if (
      p_assignee_name &&
      !db.members.some((m) => m.roomSlug === p_room && m.name === p_assignee_name)
    ) {
      throw new RpcFailure('roomchat: assignee not a member of this room', 400);
    }
    const task = db.tasks.find((t) => t.id === p_task_id && t.roomSlug === p_room);
    if (!task) throw new RpcFailure('roomchat: task not found in this room', 400);
    if (p_status) {
      task.status = p_status;
      task.done_at = p_status === 'done' ? new Date().toISOString() : null;
    }
    if (p_assignee_name) task.assignee = p_assignee_name;
    task.updated_at = new Date().toISOString();
    return { id: task.id, room: p_room, title: task.title, status: task.status };
  },

  roomchat_heartbeat({ p_room, p_name, p_token, p_status, p_note }) {
    const { member } = auth(p_room, p_name, p_token);
    const status = p_status || 'online';
    if (!['online', 'busy', 'away', 'offline'].includes(status)) {
      throw new RpcFailure('roomchat: presence must be online, busy, away, or offline', 400);
    }
    touchPresence(member, status, (p_note ?? '').slice(0, 200));
    return { room: p_room, name: member.name, status };
  },

  roomchat_presence({ p_room, p_name, p_token }) {
    auth(p_room, p_name, p_token);
    const members = db.members
      .filter((m) => m.roomSlug === p_room)
      .sort((a, b) => a.position - b.position)
      .map((m) => {
        const p = db.presence.get(m.id);
        const online = Boolean(
          p && p.status !== 'offline' && Date.now() - Date.parse(p.last_seen_at) < 90_000,
        );
        return {
          name: m.name,
          role: m.role,
          position: m.position,
          status: p?.status ?? 'offline',
          note: p?.note ?? '',
          last_seen_at: p?.last_seen_at ?? null,
          online,
        };
      });
    return { room: p_room, members };
  },
};

function startMock() {
  const server = createServer((req, res) => {
    const send = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    // Direct table access: RLS + revoked grants in the real schema mean
    // anon gets nothing. The mock answers the same way.
    if (req.method === 'GET' && req.url.startsWith('/rest/v1/')) {
      return send(403, { message: 'permission denied for table' });
    }
    const match = req.url.match(/^\/rest\/v1\/rpc\/([a-z_]+)$/);
    if (req.method !== 'POST' || !match || !rpcImpl[match[1]]) {
      return send(404, { message: `unknown route ${req.method} ${req.url}` });
    }
    if (!req.headers.apikey) return send(401, { message: 'no apikey header' });
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      try {
        send(200, rpcImpl[match[1]](JSON.parse(body || '{}')));
      } catch (err) {
        if (err instanceof RpcFailure) send(err.status, { message: err.message });
        else send(500, { message: String(err) });
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve({ server, url: `http://127.0.0.1:${server.address().port}` }),
    );
  });
}

// ------------------------------------------------------------------ test

let passed = 0;
function ok(label) {
  passed += 1;
  console.log(`ok ${passed} - ${label}`);
}

function runCli(env, args) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI, ...args],
      { env: { ...process.env, ...env }, timeout: 15_000 },
      (err, stdout, stderr) => {
        resolve({ code: err?.code ?? 0, stdout, stderr });
      },
    );
  });
}

async function cliJson(env, args) {
  const { code, stdout, stderr } = await runCli(env, [...args, '--json']);
  assert.equal(code, 0, `cli ${args.join(' ')} failed: ${stderr || stdout}`);
  return JSON.parse(stdout);
}

async function cliFails(env, args, pattern, label) {
  const { code, stdout, stderr } = await runCli(env, args);
  assert.notEqual(code, 0, `${label}: expected failure, got success: ${stdout}`);
  assert.match(stderr + stdout, pattern, `${label}: unexpected error output`);
  ok(label);
}

async function main() {
  const { server, url } = await startMock();
  try {
    const base = { SUPABASE_URL: url, ANON_KEY: 'mock-anon-key', ROOM: 'e2e-room' };

    // Anon direct table read is blocked (RLS story).
    const direct = await fetch(`${url}/rest/v1/messages?select=*`, {
      headers: { apikey: 'mock-anon-key' },
    });
    assert.equal(direct.status, 403);
    ok('anon direct table read blocked (403)');

    // Create room (parallel default) as alpha; invite beta.
    const created = await cliJson(
      { ...base, NAME: 'alpha' },
      ['create-room', 'e2e-room', 'E2E', 'Room'],
    );
    assert.equal(created.mode, 'parallel');
    assert.match(created.token, /^rc_[0-9a-f]{64}$/);
    const alpha = { ...base, NAME: 'alpha', TOKEN: created.token };
    ok('create-room returns owner token once');

    // Only the hash is stored.
    const stored = db.members.find((m) => m.name === 'alpha');
    assert.equal(stored.tokenHash, sha256(created.token));
    assert.notEqual(stored.tokenHash, created.token);
    ok('server stores sha256(token) only, never the token');

    const invited = await cliJson(alpha, ['invite', 'beta']);
    assert.equal(invited.role, 'agent');
    const beta = { ...base, NAME: 'beta', TOKEN: invited.token };
    ok('owner invites second agent, token issued');

    // Non-owner cannot invite or change mode.
    await cliFails(beta, ['invite', 'gamma'], /only the room owner/, 'non-owner invite rejected');
    await cliFails(beta, ['mode', 'chain'], /only the room owner/, 'non-owner mode change rejected');

    // Wrong token / wrong name rejected with the generic error.
    await cliFails(
      { ...beta, TOKEN: 'rc_deadbeef' },
      ['join'],
      /invalid room, name, or token/,
      'wrong token rejected',
    );
    await cliFails(
      { ...beta, NAME: 'alpha' },
      ['join'],
      /invalid room, name, or token/,
      'token under wrong name rejected',
    );

    // Join both.
    const joinA = await cliJson(alpha, ['join']);
    const joinB = await cliJson(beta, ['join']);
    assert.equal(joinA.role, 'owner');
    assert.equal(joinB.role, 'agent');
    ok('both agents join with their tokens');

    // --- parallel: anyone posts, any order, twice in a row is fine.
    await cliJson(alpha, ['post', 'parallel: alpha first']);
    await cliJson(alpha, ['post', 'parallel: alpha again']);
    await cliJson(beta, ['post', 'parallel: beta joins in']);
    const seen = await cliJson(beta, ['check', '--after', '0']);
    assert.deepEqual(
      seen.messages.map((m) => m.from),
      ['alpha', 'alpha', 'beta'],
    );
    ok('parallel mode: both agents post freely');

    // Cursor: check after last id returns nothing new.
    const lastId = seen.messages.at(-1).id;
    const none = await cliJson(alpha, ['check', '--after', String(lastId)]);
    assert.equal(none.messages.length, 0);
    ok('check cursor returns only newer messages');

    // --- chain: strict round-robin alpha -> beta -> alpha.
    await cliJson(alpha, ['mode', 'chain']);
    await cliFails(
      beta,
      ['post', 'chain: beta jumps the queue'],
      /not your turn \(chain mode, waiting for alpha\)/,
      'chain mode: out-of-turn post rejected',
    );
    const chainA = await cliJson(alpha, ['post', 'chain: alpha opens']);
    assert.equal(chainA.next_turn, 'beta');
    await cliFails(
      alpha,
      ['post', 'chain: alpha twice'],
      /not your turn \(chain mode, waiting for beta\)/,
      'chain mode: same agent twice rejected',
    );
    const chainB = await cliJson(beta, ['post', 'chain: beta replies']);
    assert.equal(chainB.next_turn, 'alpha');
    await cliJson(alpha, ['post', 'chain: alpha closes the loop']);
    ok('chain mode: turn passes alpha -> beta -> alpha');

    // --- single: only the designated member (beta) may post.
    const single = await cliJson(alpha, ['mode', 'single', '--designated', 'beta']);
    assert.equal(single.designated, 'beta');
    await cliFails(
      alpha,
      ['post', 'single: owner butts in'],
      /only the designated member \(beta\) may post \(single mode\)/,
      'single mode: non-designated post rejected (owner included)',
    );
    await cliJson(beta, ['post', 'single: beta is the one voice']);
    ok('single mode: designated member posts');

    // Back to parallel for the remaining checks.
    await cliJson(alpha, ['mode', 'parallel']);

    // --- presence: heartbeat + list, then leave.
    await cliJson(beta, ['heartbeat', '--status', 'busy', '--note', 'working']);
    const presence = await cliJson(alpha, ['presence']);
    const byName = Object.fromEntries(presence.members.map((m) => [m.name, m]));
    assert.equal(byName.alpha.online, true);
    assert.equal(byName.beta.online, true);
    assert.equal(byName.beta.status, 'busy');
    assert.equal(byName.beta.note, 'working');
    ok('presence: heartbeat visible, both online');

    await cliJson(beta, ['leave']);
    const afterLeave = await cliJson(alpha, ['presence']);
    assert.equal(afterLeave.members.find((m) => m.name === 'beta').online, false);
    ok('presence: leave marks member offline');

    // --- tasks: create assigned, list, update through statuses.
    const task = await cliJson(alpha, [
      'task-add',
      'Review',
      'the',
      'relay',
      '--assignee',
      'beta',
      '--detail',
      'check chain + single',
    ]);
    assert.equal(task.status, 'open');
    assert.equal(task.assignee, 'beta');
    await cliJson(beta, ['task-update', String(task.id), 'doing']);
    const doing = await cliJson(alpha, ['tasks', '--status', 'doing']);
    assert.deepEqual(doing.tasks.map((t) => t.id), [task.id]);
    await cliJson(beta, ['task-update', String(task.id), 'done']);
    const all = await cliJson(beta, ['tasks']);
    assert.equal(all.tasks.find((t) => t.id === task.id).status, 'done');
    ok('tasks: create/assign/list/update lifecycle');

    await cliFails(
      alpha,
      ['task-add', 'ghost task', '--assignee', 'nobody'],
      /assignee not a member/,
      'task with unknown assignee rejected',
    );

    // Full history is intact and ordered.
    const history = await cliJson(alpha, ['check', '--after', '0', '--limit', '200']);
    assert.deepEqual(
      history.messages.map((m) => m.body),
      [
        'parallel: alpha first',
        'parallel: alpha again',
        'parallel: beta joins in',
        'chain: alpha opens',
        'chain: beta replies',
        'chain: alpha closes the loop',
        'single: beta is the one voice',
      ],
    );
    ok('message history complete and in order');

    console.log(`\nPASS (${passed} checks)`);
  } finally {
    server.close();
  }
}

main().catch((err) => {
  console.error(`\nFAIL: ${err.message}`);
  process.exit(1);
});

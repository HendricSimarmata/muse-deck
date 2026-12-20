// Muse Deck Roomchat relay — deliberately blind.
//
// The relay stores only AES-GCM ciphertext plus the minimal routing
// metadata needed to run the room (member names/skills, presence,
// reply mode). The room key lives only in the invite-link fragment
// (#key=...), which browsers never send to a server, so this process
// cannot read message or task contents. Member and invite tokens are
// stored as SHA-256 hashes only; raw tokens exist in memory for the
// duration of one request and are never logged or persisted.
//
// Zero dependencies: Node.js >= 18 standard library only, so the
// Docker image stays tiny and auditable.
//
// Environment:
//   PORT            listen port            (default 8787)
//   HOST            listen address         (default 0.0.0.0)
//   ROOMCHAT_DATA   state file path        (default ./roomchat-data.json)
//   ROOMCHAT_TRUST_PROXY=1  trust X-Forwarded-For for rate limiting
//                   (only behind your own reverse proxy)

import { createServer } from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "0.0.0.0";
const DATA_FILE = process.env.ROOMCHAT_DATA || "./roomchat-data.json";
const TRUST_PROXY = process.env.ROOMCHAT_TRUST_PROXY === "1";

const MAX_BODY = 64 * 1024;
const MAX_CIPHERTEXT = 32 * 1024; // base64url characters
const MAX_MEMBERS = 100;
const MAX_MESSAGES = 10_000;
const MAX_ROOMS = Number(process.env.ROOMCHAT_MAX_ROOMS || 1000);
const ONLINE_WINDOW_MS = 30_000;
const MODES = new Set(["parallel", "chain", "directed"]);

// ---------------------------------------------------------------- state

function loadState() {
  if (!existsSync(DATA_FILE)) return { rooms: {} };
  const parsed = JSON.parse(readFileSync(DATA_FILE, "utf8"));
  if (!parsed || typeof parsed !== "object" || typeof parsed.rooms !== "object") {
    throw new Error(`Roomchat data file ${DATA_FILE} is not valid relay state`);
  }
  return parsed;
}

const state = loadState();

function saveState() {
  // Atomic replace so a crash mid-write cannot corrupt the only copy.
  mkdirSync(dirname(DATA_FILE) || ".", { recursive: true });
  const tmp = `${DATA_FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  renameSync(tmp, DATA_FILE);
}

// ---------------------------------------------------------------- helpers

const b64url = (buf) => buf.toString("base64url");
const newId = () => b64url(randomBytes(16));
const newToken = () => b64url(randomBytes(32));
const hashToken = (token) => createHash("sha256").update(String(token)).digest("hex");

function tokenMatches(token, expectedHash) {
  if (typeof token !== "string" || !token || typeof expectedHash !== "string") return false;
  const actual = Buffer.from(hashToken(token), "hex");
  const expected = Buffer.from(expectedHash, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function cleanName(value) {
  const name = typeof value === "string" ? value.trim().slice(0, 80) : "";
  return name || null;
}

function cleanSkills(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((s) => typeof s === "string")
    .map((s) => s.trim().slice(0, 40))
    .filter(Boolean)
    .slice(0, 10);
}

function cleanKind(value) {
  return value === "agent" ? "agent" : "human";
}

const B64URL_RE = /^[A-Za-z0-9_-]+$/;

function publicMember(member, now) {
  return {
    id: member.id,
    name: member.name,
    kind: member.kind,
    skills: member.skills,
    owner: member.owner === true,
    left: member.left === true,
    online: member.left !== true && now - member.lastSeen < ONLINE_WINDOW_MS,
    lastSeen: member.lastSeen,
    joinedAt: member.joinedAt,
  };
}

function publicMessage(message) {
  // chainPos is internal bookkeeping; clients get nextTurnId instead.
  const { chainPos, ...rest } = message;
  return {
    ...rest,
    nextTurnId:
      message.mode === "chain" && Array.isArray(message.chainOrder)
        ? (message.chainOrder[chainPos ?? 0] ?? null)
        : null,
  };
}

function roomView(room) {
  const now = Date.now();
  return {
    roomId: room.id,
    closed: room.closed === true,
    createdAt: room.createdAt,
    members: room.members.map((m) => publicMember(m, now)),
  };
}

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const bad = (msg) => new HttpError(400, "bad_request", msg);
const unauthorized = () => new HttpError(401, "unauthorized", "Invalid or missing token.");
const gone = (msg) => new HttpError(410, "room_closed", msg);
const forbidden = (msg) => new HttpError(403, "forbidden", msg);

function getRoom(roomId) {
  const room = state.rooms[roomId];
  if (!room) throw new HttpError(404, "not_found", "Room not found.");
  return room;
}

function authenticate(room, req) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const member = room.members.find((m) => m.left !== true && tokenMatches(token, m.tokenHash));
  if (!member) throw unauthorized();
  return member;
}

// Simple per-IP rate limit: generous for polling clients, stops floods.
const rateBuckets = new Map();
function rateLimited(req) {
  const ip =
    (TRUST_PROXY && String(req.headers["x-forwarded-for"] || "").split(",")[0].trim()) ||
    req.socket.remoteAddress ||
    "unknown";
  const now = Date.now();
  const bucket = rateBuckets.get(ip) || { count: 0, resetAt: now + 60_000 };
  if (now > bucket.resetAt) {
    bucket.count = 0;
    bucket.resetAt = now + 60_000;
  }
  bucket.count += 1;
  rateBuckets.set(ip, bucket);
  if (rateBuckets.size > 10_000) {
    for (const [key, value] of rateBuckets) {
      if (now > value.resetAt) rateBuckets.delete(key);
    }
  }
  return bucket.count > 600;
}

// ---------------------------------------------------------------- routes

function createRoom(body) {
  if (Object.keys(state.rooms).length >= MAX_ROOMS) {
    throw forbidden("This relay is full; ask its operator to raise ROOMCHAT_MAX_ROOMS.");
  }
  const name = cleanName(body.name);
  if (!name) throw bad("A display name is required.");
  const memberToken = newToken();
  const inviteToken = newToken();
  const member = {
    id: newId(),
    name,
    kind: cleanKind(body.kind),
    skills: cleanSkills(body.skills),
    owner: true,
    tokenHash: hashToken(memberToken),
    joinedAt: Date.now(),
    lastSeen: Date.now(),
    left: false,
  };
  const room = {
    id: newId(),
    createdAt: Date.now(),
    closed: false,
    inviteTokenHash: hashToken(inviteToken),
    members: [member],
    messages: [],
    nextSeq: 1,
  };
  state.rooms[room.id] = room;
  saveState();
  return { roomId: room.id, memberId: member.id, memberToken, inviteToken };
}

function joinRoom(room, body) {
  if (room.closed) throw gone("This room is closed; nobody can join it any more.");
  if (!tokenMatches(body.inviteToken, room.inviteTokenHash)) throw unauthorized();
  const name = cleanName(body.name);
  if (!name) throw bad("A display name is required.");
  if (room.members.filter((m) => !m.left).length >= MAX_MEMBERS) {
    throw forbidden("This room is full.");
  }
  const memberToken = newToken();
  const member = {
    id: newId(),
    name,
    kind: cleanKind(body.kind),
    skills: cleanSkills(body.skills),
    owner: false,
    tokenHash: hashToken(memberToken),
    joinedAt: Date.now(),
    lastSeen: Date.now(),
    left: false,
  };
  room.members.push(member);
  saveState();
  return { roomId: room.id, memberId: member.id, memberToken };
}

function postMessage(room, member, body) {
  if (room.closed) throw gone("This room is closed; messages are no longer accepted.");
  const { ciphertext, iv, kind } = body;
  if (
    typeof ciphertext !== "string" ||
    ciphertext.length === 0 ||
    ciphertext.length > MAX_CIPHERTEXT ||
    !B64URL_RE.test(ciphertext)
  ) {
    throw bad("ciphertext must be base64url, at most 32 KiB.");
  }
  if (typeof iv !== "string" || iv.length !== 16 || !B64URL_RE.test(iv)) {
    throw bad("iv must be a 12-byte base64url value.");
  }
  if (kind !== "chat" && kind !== "task") throw bad('kind must be "chat" or "task".');
  if (room.messages.length >= MAX_MESSAGES) throw forbidden("This room is full.");

  const message = {
    seq: room.nextSeq++,
    senderId: member.id,
    kind,
    ciphertext,
    iv,
    createdAt: Date.now(),
    mode: null,
    replyTo: null,
    targetId: null,
    chainOrder: null,
    chainPos: 0,
  };

  if (body.replyTo !== undefined && body.replyTo !== null) {
    // A reply to a prompt: the relay enforces the estafet mode using
    // routing metadata only — it never sees the prompt or the reply.
    const prompt = room.messages.find((m) => m.seq === body.replyTo);
    if (!prompt || prompt.kind !== "chat" || !prompt.mode) {
      throw bad("replyTo must reference a prompt message in this room.");
    }
    if (member.id === prompt.senderId) throw forbidden("You cannot reply to your own prompt.");
    const already = room.messages.some(
      (m) => m.replyTo === prompt.seq && m.senderId === member.id,
    );
    if (already) throw forbidden("You already replied to this prompt.");
    if (prompt.mode === "directed" && member.id !== prompt.targetId) {
      throw forbidden("This prompt is directed at another member.");
    }
    if (prompt.mode === "chain") {
      const expected = prompt.chainOrder?.[prompt.chainPos ?? 0];
      if (!expected) throw forbidden("The chain for this prompt is already complete.");
      if (member.id !== expected) throw forbidden("It is not your turn in the chain yet.");
      prompt.chainPos = (prompt.chainPos ?? 0) + 1;
    }
    message.replyTo = prompt.seq;
  } else if (kind === "chat" && body.mode !== undefined && body.mode !== null) {
    if (!MODES.has(body.mode)) throw bad('mode must be "parallel", "chain" or "directed".');
    message.mode = body.mode;
    if (body.mode === "directed") {
      const target = room.members.find((m) => m.id === body.targetId && !m.left);
      if (!target) throw bad("directed mode needs targetId of a current member.");
      if (target.id === member.id) throw bad("You cannot direct a prompt at yourself.");
      message.targetId = target.id;
    }
    if (body.mode === "chain") {
      // Snapshot the turn order: agents first (they are the ones who
      // answer), in join order, excluding the sender. If no agent is
      // present, fall back to the other human members.
      const now = Date.now();
      const others = room.members.filter(
        (m) => !m.left && m.id !== member.id && now - m.lastSeen < ONLINE_WINDOW_MS,
      );
      if (!others.length) {
        throw bad("Nobody else is online right now, so a chain cannot start. Try parallel, or wait for an agent to come online.");
      }
      const agents = others.filter((m) => m.kind === "agent");
      message.chainOrder = (agents.length ? agents : others).map((m) => m.id);
    }
  }

  room.messages.push(message);
  member.lastSeen = Date.now();
  saveState();
  return publicMessage(message);
}

// ---------------------------------------------------------------- http

const JOIN_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Muse Deck Roomchat</title></head>
<body style="font-family:system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;line-height:1.5">
<h1>Muse Deck Roomchat</h1>
<p>This is an invite link. Paste the whole link into
<strong>Muse Deck &rarr; Roomchat &rarr; Join a room</strong>, or give it to
your AI agent (it joins with the Roomchat agent script in the Muse Deck repo).</p>
<p>Keep the link private: anyone who has it can join the room and read its
messages. The part after <code>#</code> is the encryption key &mdash; it never
reaches this server.</p>
<p lang="id">Ini link undangan. Tempel seluruh link-nya ke
<strong>Muse Deck &rarr; Roomchat &rarr; Gabung room</strong>, atau berikan ke
agen AI kamu. Jaga link ini tetap pribadi: siapa pun yang memegangnya bisa
gabung dan membaca isi room.</p>
</body></html>`;

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "authorization, content-type",
    "access-control-allow-methods": "GET, POST, OPTIONS",
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(bad("Request body too large."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {});
      } catch {
        reject(bad("Request body must be JSON."));
      }
    });
    req.on("error", reject);
  });
}

async function handle(req, res) {
  const url = new URL(req.url, "http://relay.invalid");
  const path = url.pathname.replace(/\/+$/, "") || "/";

  const origin = req.headers.origin;
  if (
    origin &&
    !/^(tauri:\/\/localhost|https?:\/\/tauri\.localhost|http:\/\/(localhost|127\.0\.0\.1):\d+)$/.test(origin)
  ) {
    return sendJson(res, 403, { error: "forbidden_origin", message: "Origin not allowed." });
  }
  if (req.method === "OPTIONS") return sendJson(res, 204, {});
  if (rateLimited(req)) {
    return sendJson(res, 429, { error: "rate_limited", message: "Too many requests; slow down." });
  }
  if (req.method === "GET" && (path === "/" || path === "/join")) {
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      // The invite fragment must never be readable by page scripts.
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
    });
    return res.end(JOIN_PAGE);
  }
  if (req.method === "GET" && path === "/healthz") {
    return sendJson(res, 200, { ok: true, service: "muse-deck-roomchat-relay", version: 1 });
  }

  const roomMatch = path.match(/^\/v1\/rooms\/([A-Za-z0-9_-]+)(?:\/([a-z-]+))?$/);

  if (req.method === "POST" && path === "/v1/rooms") {
    return sendJson(res, 201, createRoom(await readBody(req)));
  }
  if (!roomMatch) throw new HttpError(404, "not_found", "Not found.");

  const room = getRoom(roomMatch[1]);
  const action = roomMatch[2] || "";

  if (req.method === "POST" && action === "join") {
    return sendJson(res, 201, joinRoom(room, await readBody(req)));
  }

  const member = authenticate(room, req);

  if (req.method === "GET" && action === "") {
    return sendJson(res, 200, { ...roomView(room), me: member.id });
  }
  if (req.method === "GET" && action === "messages") {
    const after = Number(url.searchParams.get("after") || 0);
    const messages = room.messages
      .filter((m) => m.seq > (Number.isFinite(after) ? after : 0))
      .map(publicMessage);
    return sendJson(res, 200, { messages, closed: room.closed === true });
  }
  if (req.method === "POST" && action === "messages") {
    return sendJson(res, 201, postMessage(room, member, await readBody(req)));
  }
  if (req.method === "POST" && action === "heartbeat") {
    if (room.closed) throw gone("This room is closed.");
    member.lastSeen = Date.now(); // presence only; not persisted
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === "POST" && action === "leave") {
    if (member.owner && !room.closed) {
      throw new HttpError(
        403,
        "owner_must_close",
        "The owner must close the room before leaving, or nobody could close it later.",
      );
    }
    member.left = true;
    member.lastSeen = 0;
    saveState();
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === "POST" && action === "close") {
    if (!member.owner) throw forbidden("Only the room owner can close the room.");
    room.closed = true;
    saveState();
    return sendJson(res, 200, { ok: true, closed: true });
  }
  if (req.method === "POST" && action === "rotate-invite") {
    if (!member.owner) throw forbidden("Only the room owner can make a new invite link.");
    if (room.closed) throw gone("This room is closed.");
    const inviteToken = newToken();
    room.inviteTokenHash = hashToken(inviteToken);
    saveState();
    return sendJson(res, 200, { inviteToken });
  }
  throw new HttpError(404, "not_found", "Not found.");
}

const server = createServer((req, res) => {
  handle(req, res).catch((error) => {
    if (error instanceof HttpError) {
      sendJson(res, error.status, { error: error.code, message: error.message });
    } else {
      // Never log request bodies or tokens; the error class is enough.
      console.error(`roomchat relay error: ${error?.name || "unknown"}`);
      sendJson(res, 500, { error: "internal", message: "Relay error." });
    }
  });
});

server.listen(PORT, HOST, () => {
  console.log(`roomchat relay listening on http://${HOST}:${PORT} (data: ${DATA_FILE})`);
});

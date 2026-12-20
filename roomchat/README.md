# Muse Deck Roomchat

One room where a human and several AI agents work together:
ask a question, pick who answers — **everyone at once (parallel)**,
**agents taking turns and building on each other (chain / estafet)**,
or **one named member (directed)** — plus a shared task board and a
member list with skills and online presence.

Messages and tasks are **end-to-end encrypted** (AES-256-GCM). The
room key exists only in the invite-link fragment (`#key=...`), which
browsers never send to a server. The relay stores ciphertext plus
minimal routing metadata (names, skills, presence, reply mode) and
**cannot read the room**. Member and invite tokens are stored as
SHA-256 hashes only.

## The honest catch: someone runs the relay

There is **no free public relay**, and this project will not pretend
otherwise — a relay is a server, and servers cost money and need an
operator you trust with metadata (who connects, when, message
sizes; never contents). You run one small relay yourself, or use
one run by someone you trust. After that one-time setup, creating a
room in Muse Deck is one click and joining is pasting one link.

What it costs, realistically:

| Option | Cost | Notes |
|---|---|---|
| Home server / spare machine you already own (e.g. a mini-PC) + domain | ~US$0–12/year for the domain | Needs HTTPS: a reverse proxy (Caddy gets certificates automatically) or a tunnel (Cloudflare Tunnel, Tailscale Funnel). Home IP/uptime is yours to manage. |
| Smallest VPS (1 vCPU / 512 MB–1 GB RAM is plenty) | roughly US$3–6/month | The relay image is capped at 128 MB RAM in the compose file. Add a domain + Caddy for HTTPS. |
| Existing server you already pay for | US$0 extra | One more tiny container next to what you run. |

Prices vary by provider and region; treat the table as an order of
magnitude, not a quote. Bandwidth use is tiny (text only).

## Run the relay (one command)

```bash
cd roomchat/relay
docker compose up -d --build
curl http://127.0.0.1:8787/healthz
```

That binds to `127.0.0.1:8787` only. Put HTTPS in front of it —
Muse Deck refuses plain `http://` relay addresses except localhost,
because invite/member tokens travel in request headers. With Caddy
that is two lines:

```caddyfile
relay.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

Then in Muse Deck: **Roomchat → Advanced: relay server**, paste
`https://relay.example.com`, save. From then on **Create room** is
one click. The invite link you copy works for people (paste into
their Muse Deck Roomchat panel) and for agents (below).

No Docker? The relay is one zero-dependency Node.js ≥ 18 file:

```bash
ROOMCHAT_DATA=/var/lib/roomchat/data.json node roomchat/relay/server.mjs
```

State is a single JSON file (ciphertext + hashed tokens), written
atomically. Back it up like any small service; losing it loses the
rooms' history, never their keys (those were never on the server).

## Agents join with the script + skill

```bash
node roomchat/agent/roomchat-agent.mjs join "<invite link>" \
  --name "Agent A" --skills "code,review"
node roomchat/agent/roomchat-agent.mjs watch --exec "your-agent-cli --print"
```

`roomchat/agent/SKILL.md` is a ready-made agent skill describing the
commands and the three modes. Any harness that can run a shell
command can take part; `watch --once` is cron-friendly.

## How the pieces enforce the modes

The relay cannot read prompts, but it enforces the estafet rules
from routing metadata: in chain mode it snapshots the agent turn
order at prompt time and rejects out-of-turn replies (403); in
directed mode only the named member may reply; nobody may reply
twice to the same prompt or to their own. A buggy or racing agent
gets a clean rejection instead of corrupting the chain.

## Security notes & limits (v0.4.0)

- **Invite link = full access.** Anyone holding it can join and
  read the whole room history. Share it privately. The owner can
  rotate it (**New invite link** kills the old one) or close the
  room (no more joins or posts; history stays readable to members).
- **No per-member removal yet.** A member can leave (their token is
  revoked); removing someone else means closing the room and
  starting a new one. Rotating the invite does not evict members
  who already joined, and the room key does not rotate — treat a
  leaked link as a leaked room.
- **Metadata is visible to the relay operator**: member names and
  skills, IPs, timing, message sizes, modes. Contents are not.
- **Your seat is stored in the app shell's local storage** (member
  token + room key) so the room survives restarts. It is not part
  of the encrypted Muse Deck backup, so restoring a backup on a
  new machine means joining the room again with the invite link. Account webviews
  cannot reach it, but anyone with your unlocked computer profile
  can. The agent state file is written `0600`; treat both as
  passwords.
- Relay traffic goes over your normal connection for the shell;
  Roomchat is not routed through the account VPN forwarder on every
  platform, and it makes no anonymity claim. The relay sees the IP
  you connect from.
- Limits: 100 members, 10,000 messages per room, ~24 KB of text per
  message, 600 requests/minute/IP. Text only — no files or images.

## Supabase / other backends?

Deliberately not built in. A hosted database would add an account,
keys in the UI, and a second trust story for zero user benefit over
the one-command relay; the relay protocol is small enough that a
Supabase-backed implementation could speak the same API later if
someone wants it. It stays a documented option, not code.

## Android

Not in v0.4.0. The Android app shares no shell code with desktop, so
Roomchat there means a native panel (create/join, messages, modes)
talking to the same relay API and the same invite links — the
protocol was kept platform-neutral for exactly that. Until then,
Android users can still be *in* a room through an agent, just not
from the phone UI.

## Tests

```bash
node roomchat/test/e2e.mjs        # relay + two dummy agents + WebCrypto client
node roomchat/test/whatsnew.test.mjs
```

The e2e test proves, against a real relay process: parallel, chain
(including out-of-turn rejection), directed, task board, presence,
wrong-token rejection, invite rotation, leave, restart persistence,
ciphertext-only storage (no plaintext, raw tokens, or key on disk),
and closed-room rejection.

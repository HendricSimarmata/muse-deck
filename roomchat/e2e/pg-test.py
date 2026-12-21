#!/usr/bin/env python3
"""Real Postgres test (run as a non-root user: initdb refuses root).
Real Postgres test of roomchat schema, simulating Dre's Supabase
settings: Data API on (anon role calls RPCs), automatic table grants
OFF (no default privileges granted), RLS auto-on (schema enables it).
App calls RPCs exactly like src/roomchat.ts (same fn/arg names)."""
import subprocess, tempfile, os, json, shutil, sys, glob

BIN = sorted(glob.glob("/usr/lib/postgresql/*/bin"))[-1]
SCHEMA = os.environ.get("SCHEMA_PATH", os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "supabase", "schema.sql"))
tmp = tempfile.mkdtemp(prefix="pgroom-")
data = os.path.join(tmp, "data"); sock = os.path.join(tmp, "sock"); os.mkdir(sock)
env = {**os.environ, "LC_ALL": "C"}
def run(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, env=env, **kw)
print(run([f"{BIN}/initdb", "-D", data, "-U", "postgres", "--auth=trust"]).stdout.splitlines()[-1])
run([f"{BIN}/pg_ctl", "-D", data, "-o", f"-k {sock} -p 55439 -c listen_addresses=''", "-l", os.path.join(tmp, "log"), "start"], check=True)
PSQL = [f"{BIN}/psql", "-h", sock, "-p", "55439", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-At"]
passed = 0
def sql(q, expect_fail=False):
    r = run(PSQL + ["-c", q])
    if expect_fail:
        assert r.returncode != 0, f"expected failure: {q}\n{r.stdout}"
        return r.stderr.strip()
    assert r.returncode == 0, f"SQL failed: {q}\n{r.stderr}"
    return r.stdout.strip()
def ok(label, cond, detail=""):
    global passed
    assert cond, f"FAIL {label} {detail}"
    passed += 1; print(f"PASS {label} {detail}")

try:
    ver = sql("show server_version"); print("Postgres", ver)
    # Supabase-like roles; NO default table grants (Dre: grant otomatis OFF)
    sql("create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;")
    sql("grant usage on schema public to anon, authenticated;")
    # Run schema as owner (SQL Editor runs as postgres)
    r = run(PSQL + ["-f", SCHEMA]); assert r.returncode == 0, r.stderr
    ok("schema runs clean (1st)", True)
    r = run(PSQL + ["-f", SCHEMA]); assert r.returncode == 0, r.stderr
    ok("schema re-run idempotent (2nd)", True)
    ok("RLS on all 5 tables", sql("select count(*) from pg_class where relname in ('rooms','members','messages','tasks','presence') and relrowsecurity") == "5")
    ok("no policies", sql("select count(*) from pg_policies where tablename in ('rooms','members','messages','tasks','presence')") == "0")

    def rpc(fn, args):
        body = ",".join(f"{k} := '{str(v).replace(chr(39), chr(39)*2)}'" if v is not None else f"{k} := null" for k, v in args.items())
        return sql(f"set role anon; select public.{fn}({body});").splitlines()[-1]
    def rpc_fail(fn, args):
        body = ",".join(f"{k} := '{str(v).replace(chr(39), chr(39)*2)}'" if v is not None else f"{k} := null" for k, v in args.items())
        return sql(f"set role anon; select public.{fn}({body});", expect_fail=True)

    # App connection test: dummy presence -> invalid token (schema live)
    err = rpc_fail("roomchat_presence", dict(p_room="roomchat-connection-test", p_name="test", p_token="test"))
    ok("conn-test dummy -> invalid token", "invalid room, name, or token" in err, err.splitlines()[0][:80])

    # Direct table access as anon denied
    err = sql("set role anon; select count(*) from public.rooms;", expect_fail=True)
    ok("anon direct table read denied", "permission denied" in err)
    err = sql("set role anon; select public.roomchat__hash_token('x');", expect_fail=True)
    ok("helper fn not callable by anon", "permission denied" in err)

    # Create room (chain) as app does
    created = json.loads(rpc("roomchat_create_room", dict(p_slug="room-test1234", p_title="", p_mode="chain", p_owner_name="Dre")))
    owner = created["token"]; ok("create room returns token once", owner.startswith("rc_"))
    ok("only hash stored", sql("select token_hash ~ '^[0-9a-f]{64}$' and token_hash <> '" + owner + "' from public.members") == "t")

    member = json.loads(rpc("roomchat_add_member", dict(p_room="room-test1234", p_token=owner, p_name="Dre", p_member_name="Alpha", p_role="agent")))
    alpha = member["token"]; ok("add member", alpha.startswith("rc_"))
    err = rpc_fail("roomchat_add_member", dict(p_room="room-test1234", p_token=alpha, p_name="Alpha", p_member_name="Eve", p_role="agent"))
    ok("non-owner cannot add member", "only the room owner" in err)

    joined = json.loads(rpc("roomchat_join", dict(p_room="room-test1234", p_token=alpha, p_name="Alpha")))
    ok("join returns mode", joined["mode"] == "chain")

    # Chain: owner first, Alpha blocked, owner posts, Alpha posts
    err = rpc_fail("roomchat_post", dict(p_room="room-test1234", p_name="Alpha", p_token=alpha, p_body="duluan", p_reply_to=None, p_client_id="c0"))
    ok("chain blocks out-of-turn", "not your turn" in err)
    m1 = json.loads(rpc("roomchat_post", dict(p_room="room-test1234", p_name="Dre", p_token=owner, p_body="mulai", p_reply_to=None, p_client_id="c1")))
    dup = json.loads(rpc("roomchat_post", dict(p_room="room-test1234", p_name="Dre", p_token=owner, p_body="mulai", p_reply_to=None, p_client_id="c1")))
    ok("dedupe retry", dup.get("duplicate") is True and dup["id"] == m1["id"])
    m2 = json.loads(rpc("roomchat_post", dict(p_room="room-test1234", p_name="Alpha", p_token=alpha, p_body="siap", p_reply_to=None, p_client_id="c2")))
    ok("chain advances turn", m2["id"] > m1["id"])

    # Incremental check like app (p_after_id cursor)
    chk = json.loads(rpc("roomchat_check", dict(p_room="room-test1234", p_name="Dre", p_token=owner, p_after_id=m1["id"], p_limit=100)))
    # p_after_id/p_limit are bigint/int; psql passed strings -> cast check
    ok("incremental check", [m["body"] for m in chk["messages"]] == ["siap"], str(chk["messages"]))

    # Mode switch + single designated
    json.loads(rpc("roomchat_set_mode", dict(p_room="room-test1234", p_name="Dre", p_token=owner, p_mode="single", p_designated_name="Alpha")))
    err = rpc_fail("roomchat_post", dict(p_room="room-test1234", p_name="Dre", p_token=owner, p_body="x", p_reply_to=None, p_client_id="c3"))
    ok("single blocks non-designated", "only the designated" in err)
    json.loads(rpc("roomchat_set_mode", dict(p_room="room-test1234", p_name="Dre", p_token=owner, p_mode="parallel", p_designated_name=None)))

    # Tasks + presence + heartbeat
    t = json.loads(rpc("roomchat_task_create", dict(p_room="room-test1234", p_name="Dre", p_token=owner, p_title="Tes HP", p_detail="", p_assignee_name="Alpha")))
    json.loads(rpc("roomchat_task_update", dict(p_room="room-test1234", p_name="Alpha", p_token=alpha, p_task_id=t["id"], p_status="done", p_assignee_name=None)))
    tasks = json.loads(rpc("roomchat_task_list", dict(p_room="room-test1234", p_name="Dre", p_token=owner, p_status=None)))
    ok("task lifecycle", tasks["tasks"][0]["status"] == "done")
    json.loads(rpc("roomchat_heartbeat", dict(p_room="room-test1234", p_name="Dre", p_token=owner, p_status="online", p_note="")))
    pres = json.loads(rpc("roomchat_presence", dict(p_room="room-test1234", p_name="Dre", p_token=owner)))
    ok("presence online", any(m["name"] == "Dre" and m["online"] for m in pres["members"]), str(pres["members"]))

    # Wrong token everywhere
    err = rpc_fail("roomchat_check", dict(p_room="room-test1234", p_name="Dre", p_token="rc_wrong", p_after_id=0, p_limit=10))
    ok("wrong token rejected", "invalid" in err)
    print(f"\nALL {passed} PG CHECKS PASS")
finally:
    run([f"{BIN}/pg_ctl", "-D", data, "stop", "-m", "immediate"])
    shutil.rmtree(tmp, ignore_errors=True)

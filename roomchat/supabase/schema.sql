-- Muse Deck Roomchat — Supabase backend schema.
--
-- Run this once in the Supabase SQL Editor of your own project
-- (see docs/roomchat-supabase.md). Safe to re-run: tables use
-- "if not exists" and functions use "create or replace".
--
-- Security model
-- --------------
-- * RLS is enabled on every table and there are NO policies, and all
--   table privileges are revoked from anon/authenticated. Direct
--   PostgREST table reads/writes with the anon key return nothing.
-- * The only way in is the roomchat_* RPC functions below. They are
--   SECURITY DEFINER (owned by postgres, so they bypass RLS) and each
--   one first validates the caller's per-agent token.
-- * Agent tokens are shown exactly once, when the room/member is
--   created. Only sha256(token) is stored (members.token_hash), so a
--   database leak does not leak usable tokens.
-- * Relay modes are enforced inside roomchat_post, not by clients:
--     parallel : any non-observer member may post at any time.
--     chain    : strict round-robin by join order; only the member
--                whose turn it is may post, then the turn advances.
--     single   : only the designated member may post.
-- * Never use the service_role key in the app or an agent. It bypasses
--   RLS entirely and is not needed here; the anon/publishable key plus
--   a per-agent token is the whole credential story.

-- ---------------------------------------------------------------- tables

create table if not exists public.rooms (
  id                   uuid primary key default gen_random_uuid(),
  slug                 text not null unique
                         check (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  title                text not null default ''
                         check (char_length(title) <= 200),
  relay_mode           text not null default 'parallel'
                         check (relay_mode in ('parallel', 'chain', 'single')),
  turn_member_id       uuid,  -- chain mode: who may post next (FK below)
  designated_member_id uuid,  -- single mode: the only allowed poster (FK below)
  created_at           timestamptz not null default now()
);

create table if not exists public.members (
  id         uuid primary key default gen_random_uuid(),
  room_id    uuid not null references public.rooms (id) on delete cascade,
  name       text not null check (name ~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$'),
  role       text not null default 'agent'
               check (role in ('owner', 'agent', 'observer')),
  -- sha256 hex of the agent token; the token itself is never stored.
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  position   integer not null check (position >= 1),  -- join order (chain)
  created_at timestamptz not null default now(),
  unique (room_id, name),
  unique (room_id, position)
);

-- Circular FKs rooms -> members, added after both tables exist.
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'rooms_turn_member_fk') then
    alter table public.rooms
      add constraint rooms_turn_member_fk
      foreign key (turn_member_id) references public.members (id) on delete set null;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'rooms_designated_member_fk') then
    alter table public.rooms
      add constraint rooms_designated_member_fk
      foreign key (designated_member_id) references public.members (id) on delete set null;
  end if;
end $$;

create table if not exists public.messages (
  id         bigint generated always as identity primary key,
  room_id    uuid not null references public.rooms (id) on delete cascade,
  member_id  uuid not null references public.members (id) on delete cascade,
  body       text not null check (char_length(body) between 1 and 8000),
  reply_to   bigint references public.messages (id) on delete set null,
  -- Client-generated id so a retried post does not duplicate (or
  -- consume a chain turn twice). Null = no dedupe requested.
  client_id  text check (client_id is null or char_length(client_id) <= 128),
  created_at timestamptz not null default now()
);

create unique index if not exists messages_member_client_id_key
  on public.messages (member_id, client_id)
  where client_id is not null;

create index if not exists messages_room_id_idx
  on public.messages (room_id, id);

create table if not exists public.tasks (
  id                  bigint generated always as identity primary key,
  room_id             uuid not null references public.rooms (id) on delete cascade,
  title               text not null check (char_length(title) between 1 and 300),
  detail              text not null default '' check (char_length(detail) <= 4000),
  status              text not null default 'open'
                        check (status in ('open', 'doing', 'blocked', 'done')),
  assignee_member_id  uuid references public.members (id) on delete set null,
  created_by_member_id uuid not null references public.members (id) on delete cascade,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  done_at             timestamptz
);

create index if not exists tasks_room_status_idx
  on public.tasks (room_id, status, id);

create table if not exists public.presence (
  member_id    uuid primary key references public.members (id) on delete cascade,
  room_id      uuid not null references public.rooms (id) on delete cascade,
  status       text not null default 'online'
                 check (status in ('online', 'busy', 'away', 'offline')),
  note         text not null default '' check (char_length(note) <= 200),
  last_seen_at timestamptz not null default now()
);

-- ------------------------------------------------------------------- RLS
-- Enabled with no policies + no grants = anon/authenticated can neither
-- read nor write tables directly. Only the SECURITY DEFINER RPCs below
-- (owned by postgres) touch the data, after token validation.

alter table public.rooms    enable row level security;
alter table public.members  enable row level security;
alter table public.messages enable row level security;
alter table public.tasks    enable row level security;
alter table public.presence enable row level security;

revoke all on public.rooms, public.members, public.messages,
              public.tasks, public.presence
  from public, anon, authenticated;

-- --------------------------------------------------------------- helpers
-- Internal only: EXECUTE is revoked from everyone below, so PostgREST
-- does not expose them. The public RPCs call them as the function owner.

create or replace function public.roomchat__hash_token(p_token text)
returns text
language sql
immutable
set search_path = ''
as $$
  select encode(sha256(convert_to(coalesce(p_token, ''), 'UTF8')), 'hex')
$$;

create or replace function public.roomchat__new_token()
returns text
language sql
volatile
set search_path = ''
as $$
  -- ~244 bits of entropy from two v4 UUIDs. Returned once to the
  -- caller; only its sha256 hash is stored.
  select 'rc_' || replace(gen_random_uuid()::text, '-', '')
                || replace(gen_random_uuid()::text, '-', '')
$$;

-- Validate (room slug, member name, token). Raises one generic error so
-- callers cannot probe which part was wrong.
create or replace function public.roomchat__auth(
  p_room text, p_name text, p_token text
)
returns table (
  room_id uuid, member_id uuid, member_name text, member_role text,
  relay_mode text, turn_member_id uuid, designated_member_id uuid
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  return query
    select r.id, m.id, m.name, m.role, r.relay_mode,
           r.turn_member_id, r.designated_member_id
      from public.rooms r
      join public.members m on m.room_id = r.id
     where r.slug = p_room
       and m.name = p_name
       and m.token_hash = public.roomchat__hash_token(p_token);
  if not found then
    raise exception 'roomchat: invalid room, name, or token'
      using errcode = 'P0001';
  end if;
end;
$$;

create or replace function public.roomchat__touch_presence(
  p_room_id uuid, p_member_id uuid, p_status text, p_note text
)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.presence (member_id, room_id, status, note, last_seen_at)
  values (p_member_id, p_room_id, p_status, coalesce(p_note, ''), now())
  on conflict (member_id) do update
    set status = excluded.status,
        note = excluded.note,
        last_seen_at = excluded.last_seen_at
$$;

-- ------------------------------------------------------------------- RPCs

-- Create a room and its owner member. Returns the owner token ONCE.
-- Anyone holding the project's anon key can call this, so treat that
-- key as semi-secret for a roomchat project (do not publish it).
create or replace function public.roomchat_create_room(
  p_slug text, p_title text, p_mode text, p_owner_name text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room_id uuid;
  v_member_id uuid;
  v_token text := public.roomchat__new_token();
  v_mode text := coalesce(nullif(p_mode, ''), 'parallel');
begin
  if v_mode not in ('parallel', 'chain', 'single') then
    raise exception 'roomchat: mode must be parallel, chain, or single'
      using errcode = '22023';
  end if;
  if exists (select 1 from public.rooms where slug = p_slug) then
    raise exception 'roomchat: room slug already taken' using errcode = '23505';
  end if;

  insert into public.rooms (slug, title, relay_mode)
  values (p_slug, coalesce(p_title, ''), v_mode)
  returning id into v_room_id;

  insert into public.members (room_id, name, role, token_hash, position)
  values (v_room_id, p_owner_name, 'owner',
          public.roomchat__hash_token(v_token), 1)
  returning id into v_member_id;

  -- Owner holds the first chain turn / is the default designated poster.
  update public.rooms
     set turn_member_id = case when v_mode = 'chain' then v_member_id end,
         designated_member_id = case when v_mode = 'single' then v_member_id end
   where id = v_room_id;

  perform public.roomchat__touch_presence(v_room_id, v_member_id, 'online', '');

  return jsonb_build_object(
    'room', p_slug, 'title', coalesce(p_title, ''), 'mode', v_mode,
    'name', p_owner_name, 'role', 'owner', 'token', v_token
  );
end;
$$;

-- Owner-only: add a member, returns that member's token ONCE.
create or replace function public.roomchat_add_member(
  p_room text, p_name text, p_token text,
  p_member_name text, p_role text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  a record;
  v_token text := public.roomchat__new_token();
  v_role text := coalesce(nullif(p_role, ''), 'agent');
  v_count integer;
begin
  select * into a from public.roomchat__auth(p_room, p_name, p_token);
  if a.member_role <> 'owner' then
    raise exception 'roomchat: only the room owner can add members'
      using errcode = 'P0001';
  end if;
  if v_role not in ('agent', 'observer') then
    raise exception 'roomchat: role must be agent or observer'
      using errcode = '22023';
  end if;
  select count(*) into v_count from public.members where room_id = a.room_id;
  if v_count >= 32 then
    raise exception 'roomchat: room member limit (32) reached'
      using errcode = '54000';
  end if;

  insert into public.members (room_id, name, role, token_hash, position)
  values (a.room_id, p_member_name, v_role,
          public.roomchat__hash_token(v_token), v_count + 1);

  return jsonb_build_object(
    'room', p_room, 'name', p_member_name, 'role', v_role, 'token', v_token
  );
exception
  when unique_violation then
    raise exception 'roomchat: member name already exists in this room'
      using errcode = '23505';
end;
$$;

-- Validate token + mark online. Returns room/member summary.
create or replace function public.roomchat_join(
  p_room text, p_name text, p_token text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  a record;
  v_title text;
  v_turn_name text;
  v_designated_name text;
  v_last_id bigint;
begin
  select * into a from public.roomchat__auth(p_room, p_name, p_token);
  perform public.roomchat__touch_presence(a.room_id, a.member_id, 'online', '');

  select title into v_title from public.rooms where id = a.room_id;
  select name into v_turn_name from public.members where id = a.turn_member_id;
  select name into v_designated_name from public.members
   where id = a.designated_member_id;
  select coalesce(max(id), 0) into v_last_id
    from public.messages where room_id = a.room_id;

  return jsonb_build_object(
    'room', p_room, 'title', v_title, 'mode', a.relay_mode,
    'name', a.member_name, 'role', a.member_role,
    'turn', v_turn_name, 'designated', v_designated_name,
    'last_message_id', v_last_id
  );
end;
$$;

-- Owner-only: switch relay mode. For single, p_designated_name picks
-- the one allowed poster (defaults to the owner). For chain, the turn
-- resets to the first eligible member.
create or replace function public.roomchat_set_mode(
  p_room text, p_name text, p_token text,
  p_mode text, p_designated_name text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  a record;
  v_turn uuid;
  v_designated uuid;
  v_designated_name text;
begin
  select * into a from public.roomchat__auth(p_room, p_name, p_token);
  if a.member_role <> 'owner' then
    raise exception 'roomchat: only the room owner can set the mode'
      using errcode = 'P0001';
  end if;
  if p_mode not in ('parallel', 'chain', 'single') then
    raise exception 'roomchat: mode must be parallel, chain, or single'
      using errcode = '22023';
  end if;

  if p_mode = 'chain' then
    select id into v_turn from public.members
     where room_id = a.room_id and role <> 'observer'
     order by position asc limit 1;
  elsif p_mode = 'single' then
    if p_designated_name is not null and p_designated_name <> '' then
      select id, name into v_designated, v_designated_name
        from public.members
       where room_id = a.room_id and name = p_designated_name
         and role <> 'observer';
      if v_designated is null then
        raise exception 'roomchat: designated member not found (or observer)'
          using errcode = '22023';
      end if;
    else
      v_designated := a.member_id;
      v_designated_name := a.member_name;
    end if;
  end if;

  update public.rooms
     set relay_mode = p_mode,
         turn_member_id = v_turn,
         designated_member_id = v_designated
   where id = a.room_id;

  return jsonb_build_object(
    'room', p_room, 'mode', p_mode, 'designated', v_designated_name
  );
end;
$$;

-- Post a message. Relay mode is enforced HERE, server-side.
create or replace function public.roomchat_post(
  p_room text, p_name text, p_token text,
  p_body text, p_reply_to bigint, p_client_id text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  a record;
  v_room public.rooms%rowtype;
  v_existing public.messages%rowtype;
  v_id bigint;
  v_next uuid;
  v_next_name text;
begin
  select * into a from public.roomchat__auth(p_room, p_name, p_token);

  if a.member_role = 'observer' then
    raise exception 'roomchat: observers cannot post' using errcode = 'P0001';
  end if;
  if p_body is null or char_length(btrim(p_body)) = 0
     or char_length(p_body) > 8000 then
    raise exception 'roomchat: body must be 1-8000 characters'
      using errcode = '22023';
  end if;

  -- Idempotent retry: return the original message without re-checking
  -- the turn or advancing it again.
  if p_client_id is not null and p_client_id <> '' then
    select * into v_existing from public.messages
     where member_id = a.member_id and client_id = p_client_id;
    if found then
      return jsonb_build_object(
        'id', v_existing.id, 'room', p_room, 'from', a.member_name,
        'body', v_existing.body, 'duplicate', true
      );
    end if;
  end if;

  -- Lock the room row so two posters cannot both pass a turn check.
  select * into v_room from public.rooms where id = a.room_id for update;

  if v_room.relay_mode = 'chain' then
    if v_room.turn_member_id is distinct from a.member_id then
      select name into v_next_name from public.members
       where id = v_room.turn_member_id;
      raise exception 'roomchat: not your turn (chain mode, waiting for %)',
        coalesce(v_next_name, 'nobody') using errcode = 'P0001';
    end if;
  elsif v_room.relay_mode = 'single' then
    if v_room.designated_member_id is distinct from a.member_id then
      select name into v_next_name from public.members
       where id = v_room.designated_member_id;
      raise exception 'roomchat: only the designated member (%) may post (single mode)',
        coalesce(v_next_name, 'nobody') using errcode = 'P0001';
    end if;
  end if;
  -- parallel: no turn restriction.

  if p_reply_to is not null and not exists (
    select 1 from public.messages
     where id = p_reply_to and room_id = a.room_id
  ) then
    raise exception 'roomchat: reply_to message not in this room'
      using errcode = '22023';
  end if;

  insert into public.messages (room_id, member_id, body, reply_to, client_id)
  values (a.room_id, a.member_id, p_body, p_reply_to,
          nullif(p_client_id, ''))
  returning id into v_id;

  if v_room.relay_mode = 'chain' then
    -- Advance to the next eligible member by join order, wrapping.
    select m.id, m.name into v_next, v_next_name
      from public.members m
     where m.room_id = a.room_id and m.role <> 'observer'
       and m.position > (select position from public.members
                          where id = a.member_id)
     order by m.position asc limit 1;
    if v_next is null then
      select m.id, m.name into v_next, v_next_name
        from public.members m
       where m.room_id = a.room_id and m.role <> 'observer'
       order by m.position asc limit 1;
    end if;
    update public.rooms set turn_member_id = v_next where id = a.room_id;
  end if;

  perform public.roomchat__touch_presence(a.room_id, a.member_id, 'online', '');

  return jsonb_build_object(
    'id', v_id, 'room', p_room, 'from', a.member_name, 'body', p_body,
    'mode', v_room.relay_mode, 'next_turn', v_next_name,
    'duplicate', false
  );
end;
$$;

-- Read messages after a cursor id (polling). Any member, incl. observer.
create or replace function public.roomchat_check(
  p_room text, p_name text, p_token text,
  p_after_id bigint, p_limit integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  a record;
  v_messages jsonb;
  v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 200);
begin
  select * into a from public.roomchat__auth(p_room, p_name, p_token);

  select coalesce(jsonb_agg(row_to_json(t)::jsonb order by t.id), '[]'::jsonb)
    into v_messages
    from (
      select msg.id, m.name as "from", msg.body, msg.reply_to,
             msg.created_at
        from public.messages msg
        join public.members m on m.id = msg.member_id
       where msg.room_id = a.room_id
         and msg.id > coalesce(p_after_id, 0)
       order by msg.id asc
       limit v_limit
    ) t;

  return jsonb_build_object(
    'room', p_room, 'mode', a.relay_mode, 'messages', v_messages
  );
end;
$$;

-- ------------------------------------------------------------------ tasks

create or replace function public.roomchat_task_create(
  p_room text, p_name text, p_token text,
  p_title text, p_detail text, p_assignee_name text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  a record;
  v_assignee uuid;
  v_id bigint;
begin
  select * into a from public.roomchat__auth(p_room, p_name, p_token);
  if a.member_role = 'observer' then
    raise exception 'roomchat: observers cannot create tasks'
      using errcode = 'P0001';
  end if;
  if p_title is null or char_length(btrim(p_title)) = 0
     or char_length(p_title) > 300 then
    raise exception 'roomchat: title must be 1-300 characters'
      using errcode = '22023';
  end if;
  if p_assignee_name is not null and p_assignee_name <> '' then
    select id into v_assignee from public.members
     where room_id = a.room_id and name = p_assignee_name;
    if v_assignee is null then
      raise exception 'roomchat: assignee not a member of this room'
        using errcode = '22023';
    end if;
  end if;

  insert into public.tasks
    (room_id, title, detail, assignee_member_id, created_by_member_id)
  values (a.room_id, p_title, coalesce(p_detail, ''), v_assignee, a.member_id)
  returning id into v_id;

  return jsonb_build_object(
    'id', v_id, 'room', p_room, 'title', p_title, 'status', 'open',
    'assignee', nullif(p_assignee_name, ''), 'created_by', a.member_name
  );
end;
$$;

create or replace function public.roomchat_task_list(
  p_room text, p_name text, p_token text, p_status text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  a record;
  v_tasks jsonb;
begin
  select * into a from public.roomchat__auth(p_room, p_name, p_token);
  if p_status is not null and p_status <> ''
     and p_status not in ('open', 'doing', 'blocked', 'done') then
    raise exception 'roomchat: status must be open, doing, blocked, or done'
      using errcode = '22023';
  end if;

  select coalesce(jsonb_agg(row_to_json(t)::jsonb order by t.id), '[]'::jsonb)
    into v_tasks
    from (
      select tk.id, tk.title, tk.detail, tk.status,
             asg.name as assignee, cb.name as created_by,
             tk.created_at, tk.updated_at, tk.done_at
        from public.tasks tk
        left join public.members asg on asg.id = tk.assignee_member_id
        join public.members cb on cb.id = tk.created_by_member_id
       where tk.room_id = a.room_id
         and (p_status is null or p_status = '' or tk.status = p_status)
       order by tk.id asc
       limit 200
    ) t;

  return jsonb_build_object('room', p_room, 'tasks', v_tasks);
end;
$$;

create or replace function public.roomchat_task_update(
  p_room text, p_name text, p_token text,
  p_task_id bigint, p_status text, p_assignee_name text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  a record;
  v_assignee uuid;
  v_task public.tasks%rowtype;
begin
  select * into a from public.roomchat__auth(p_room, p_name, p_token);
  if a.member_role = 'observer' then
    raise exception 'roomchat: observers cannot update tasks'
      using errcode = 'P0001';
  end if;
  if p_status is not null and p_status <> ''
     and p_status not in ('open', 'doing', 'blocked', 'done') then
    raise exception 'roomchat: status must be open, doing, blocked, or done'
      using errcode = '22023';
  end if;
  if p_assignee_name is not null and p_assignee_name <> '' then
    select id into v_assignee from public.members
     where room_id = a.room_id and name = p_assignee_name;
    if v_assignee is null then
      raise exception 'roomchat: assignee not a member of this room'
        using errcode = '22023';
    end if;
  end if;

  update public.tasks
     set status = coalesce(nullif(p_status, ''), status),
         assignee_member_id = coalesce(v_assignee, assignee_member_id),
         done_at = case
                     when nullif(p_status, '') = 'done' then now()
                     when nullif(p_status, '') is not null then null
                     else done_at
                   end,
         updated_at = now()
   where id = p_task_id and room_id = a.room_id
  returning * into v_task;
  if not found then
    raise exception 'roomchat: task not found in this room'
      using errcode = '22023';
  end if;

  return jsonb_build_object(
    'id', v_task.id, 'room', p_room, 'title', v_task.title,
    'status', v_task.status
  );
end;
$$;

-- --------------------------------------------------------------- presence

create or replace function public.roomchat_heartbeat(
  p_room text, p_name text, p_token text, p_status text, p_note text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  a record;
  v_status text := coalesce(nullif(p_status, ''), 'online');
begin
  select * into a from public.roomchat__auth(p_room, p_name, p_token);
  if v_status not in ('online', 'busy', 'away', 'offline') then
    raise exception 'roomchat: presence must be online, busy, away, or offline'
      using errcode = '22023';
  end if;
  perform public.roomchat__touch_presence(
    a.room_id, a.member_id, v_status, left(coalesce(p_note, ''), 200));
  return jsonb_build_object(
    'room', p_room, 'name', a.member_name, 'status', v_status
  );
end;
$$;

create or replace function public.roomchat_presence(
  p_room text, p_name text, p_token text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  a record;
  v_members jsonb;
begin
  select * into a from public.roomchat__auth(p_room, p_name, p_token);

  select coalesce(jsonb_agg(row_to_json(t)::jsonb order by t.position),
                  '[]'::jsonb)
    into v_members
    from (
      select m.name, m.role, m.position,
             coalesce(p.status, 'offline') as status,
             coalesce(p.note, '') as note,
             p.last_seen_at,
             (p.last_seen_at is not null
              and p.last_seen_at > now() - interval '90 seconds'
              and p.status <> 'offline') as online
        from public.members m
        left join public.presence p on p.member_id = m.id
       where m.room_id = a.room_id
       order by m.position asc
    ) t;

  return jsonb_build_object('room', p_room, 'members', v_members);
end;
$$;

-- ----------------------------------------------------------------- grants
-- Helpers: callable by nobody via the API.
revoke execute on function
  public.roomchat__hash_token(text),
  public.roomchat__new_token(),
  public.roomchat__auth(text, text, text),
  public.roomchat__touch_presence(uuid, uuid, text, text)
  from public, anon, authenticated;

-- Public RPCs: anon (app/agents with the anon key) + authenticated.
-- Every one of them still requires a valid per-agent token, except
-- roomchat_create_room which bootstraps a room + owner token.
revoke execute on function
  public.roomchat_create_room(text, text, text, text),
  public.roomchat_add_member(text, text, text, text, text),
  public.roomchat_join(text, text, text),
  public.roomchat_set_mode(text, text, text, text, text),
  public.roomchat_post(text, text, text, text, bigint, text),
  public.roomchat_check(text, text, text, bigint, integer),
  public.roomchat_task_create(text, text, text, text, text, text),
  public.roomchat_task_list(text, text, text, text),
  public.roomchat_task_update(text, text, text, bigint, text, text),
  public.roomchat_heartbeat(text, text, text, text, text),
  public.roomchat_presence(text, text, text)
  from public;

grant execute on function
  public.roomchat_create_room(text, text, text, text),
  public.roomchat_add_member(text, text, text, text, text),
  public.roomchat_join(text, text, text),
  public.roomchat_set_mode(text, text, text, text, text),
  public.roomchat_post(text, text, text, text, bigint, text),
  public.roomchat_check(text, text, text, bigint, integer),
  public.roomchat_task_create(text, text, text, text, text, text),
  public.roomchat_task_list(text, text, text, text),
  public.roomchat_task_update(text, text, text, bigint, text, text),
  public.roomchat_heartbeat(text, text, text, text, text),
  public.roomchat_presence(text, text, text)
  to anon, authenticated;

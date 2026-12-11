alter table public.hitting_log_games
  add column if not exists server_version bigint not null default 1;

create table if not exists public.hitting_log_drafts (
  user_id uuid not null references auth.users(id) on delete cascade,
  game_id text not null,
  payload jsonb not null check (jsonb_typeof(payload) = 'object'),
  server_version bigint not null default 1,
  client_revision bigint not null default 0,
  device_id text,
  client_updated_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, game_id)
);

create index if not exists hitting_log_drafts_user_updated_idx
on public.hitting_log_drafts (user_id, updated_at desc);

insert into public.hitting_log_drafts (user_id, game_id, payload, server_version, client_updated_at, created_at, updated_at)
select user_id, game_id, payload, server_version, updated_at, created_at, updated_at
from public.hitting_log_games
where payload ->> 'status' = 'in_progress'
on conflict (user_id, game_id) do update set
  payload = excluded.payload,
  server_version = greatest(hitting_log_drafts.server_version, excluded.server_version),
  client_updated_at = excluded.client_updated_at,
  updated_at = excluded.updated_at
where excluded.updated_at > hitting_log_drafts.updated_at;

-- Keep the in-progress row in hitting_log_games as a compatibility shadow.
-- Cached pre-migration frontends only know that table. New clients and APIs
-- filter drafts from analytics, and finalization replaces this row in place.

alter table public.hitting_log_drafts enable row level security;
revoke all on table public.hitting_log_drafts from anon;
grant select, insert, update, delete on table public.hitting_log_drafts to authenticated;

drop policy if exists "Users can select their own hitting log drafts" on public.hitting_log_drafts;
drop policy if exists "Users can insert their own hitting log drafts" on public.hitting_log_drafts;
drop policy if exists "Users can update their own hitting log drafts" on public.hitting_log_drafts;
drop policy if exists "Users can delete their own hitting log drafts" on public.hitting_log_drafts;

create policy "Users can select their own hitting log drafts"
on public.hitting_log_drafts for select to authenticated
using ((select auth.uid()) = user_id);
create policy "Users can insert their own hitting log drafts"
on public.hitting_log_drafts for insert to authenticated
with check ((select auth.uid()) = user_id);
create policy "Users can update their own hitting log drafts"
on public.hitting_log_drafts for update to authenticated
using ((select auth.uid()) = user_id)
with check ((select auth.uid()) = user_id);
create policy "Users can delete their own hitting log drafts"
on public.hitting_log_drafts for delete to authenticated
using ((select auth.uid()) = user_id);

create or replace function public.enforce_hitting_log_free_game_limit()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  saved_game_count integer;
  membership_plan text;
  membership_status text;
begin
  if new.payload ->> 'status' = 'in_progress' then return new; end if;
  if tg_op = 'UPDATE' then
    if old.payload ->> 'status' is distinct from 'in_progress' then return new; end if;
  end if;

  select plan, subscription_status
  into membership_plan, membership_status
  from public.subscriptions
  where user_id = new.user_id;

  if membership_plan in ('pro', 'pro_plus')
    and membership_status in ('active', 'trialing') then return new;
  end if;

  perform pg_advisory_xact_lock(hashtextextended(new.user_id::text, 0));
  select count(*) into saved_game_count
  from public.hitting_log_games
  where user_id = new.user_id
    and game_id <> new.game_id
    and payload ->> 'status' is distinct from 'in_progress';

  if saved_game_count >= 10 then
    raise exception using
      errcode = 'P0001',
      message = 'FREE_GAME_LIMIT_REACHED',
      detail = 'Free memberships can save up to 10 completed games. Existing games and drafts remain available.';
  end if;
  return new;
end;
$$;

revoke all on function public.enforce_hitting_log_free_game_limit() from public;
drop trigger if exists enforce_hitting_log_free_game_limit on public.hitting_log_games;
create trigger enforce_hitting_log_free_game_limit
before insert or update of payload on public.hitting_log_games
for each row execute function public.enforce_hitting_log_free_game_limit();

create or replace function public.save_hitting_log_game_versioned(
  p_game_id text,
  p_payload jsonb,
  p_is_draft boolean,
  p_base_server_version bigint,
  p_client_revision bigint,
  p_device_id text,
  p_client_updated_at timestamptz
)
returns table(saved boolean, conflict boolean, server_version bigint)
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  owner_id uuid := auth.uid();
  current_version bigint;
begin
  if owner_id is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  if p_game_id is null or p_game_id = '' or jsonb_typeof(p_payload) <> 'object' then
    raise exception 'Invalid game payload' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(owner_id::text || ':' || p_game_id, 0));

  if p_is_draft then
    select d.server_version into current_version from public.hitting_log_drafts d
      where d.user_id = owner_id and d.game_id = p_game_id for update;
    if found and current_version <> greatest(p_base_server_version, 0) then
      return query select false, true, current_version; return;
    end if;
    insert into public.hitting_log_drafts
      (user_id, game_id, payload, server_version, client_revision, device_id, client_updated_at, updated_at)
    values (owner_id, p_game_id, p_payload, 1, p_client_revision, p_device_id, p_client_updated_at, now())
    on conflict (user_id, game_id) do update set
      payload = excluded.payload,
      server_version = hitting_log_drafts.server_version + 1,
      client_revision = excluded.client_revision,
      device_id = excluded.device_id,
      client_updated_at = excluded.client_updated_at,
      updated_at = now();
    select d.server_version into current_version from public.hitting_log_drafts d
      where d.user_id = owner_id and d.game_id = p_game_id;
    insert into public.hitting_log_games (user_id, game_id, payload, server_version, updated_at)
    values (owner_id, p_game_id, p_payload, current_version, now())
    on conflict (user_id, game_id) do update set
      payload = excluded.payload,
      server_version = excluded.server_version,
      updated_at = now();
    return query select true, false, current_version; return;
  end if;

  select d.server_version into current_version from public.hitting_log_drafts d
    where d.user_id = owner_id and d.game_id = p_game_id for update;
  if found then
    if current_version <> greatest(p_base_server_version, 0) then
      return query select false, true, current_version; return;
    end if;
  else
    select g.server_version into current_version from public.hitting_log_games g
      where g.user_id = owner_id and g.game_id = p_game_id for update;
    if found and current_version <> greatest(p_base_server_version, 0) then
      return query select false, true, current_version; return;
    end if;
  end if;
  insert into public.hitting_log_games (user_id, game_id, payload, server_version, updated_at)
  values (owner_id, p_game_id, p_payload, 1, now())
  on conflict (user_id, game_id) do update set
    payload = excluded.payload,
    server_version = hitting_log_games.server_version + 1,
    updated_at = now();
  delete from public.hitting_log_drafts where user_id = owner_id and game_id = p_game_id;
  select g.server_version into current_version from public.hitting_log_games g
    where g.user_id = owner_id and g.game_id = p_game_id;
  return query select true, false, current_version;
end;
$$;

revoke all on function public.save_hitting_log_game_versioned(text, jsonb, boolean, bigint, bigint, text, timestamptz) from public;
grant execute on function public.save_hitting_log_game_versioned(text, jsonb, boolean, bigint, bigint, text, timestamptz) to authenticated;

comment on table public.hitting_log_drafts is
  'Unfinished games and at-bats. Draft rows are excluded from game limits and production statistics.';

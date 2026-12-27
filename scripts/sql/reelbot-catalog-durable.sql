-- Independent, disabled-by-default cache. Applying this does NOT provision
-- a scheduler; the RPCs stay inert until the purge job starts succeeding.
begin;
create schema if not exists reelbot_catalog_cache;
revoke all on schema reelbot_catalog_cache from public, anon, authenticated, service_role;
create table if not exists reelbot_catalog_cache.entries (
  slot integer primary key check (slot between 0 and 767),
  cache_key text not null check (length(cache_key) between 1 and 220),
  status integer not null check (status in (200,404)),
  observed_ms bigint not null,
  expiry_ms bigint not null check (expiry_ms > observed_ms),
  body jsonb not null check (jsonb_typeof(body)='object' and octet_length(body::text)<=24576)
);
create table if not exists reelbot_catalog_cache.cleanup_heartbeat (
  singleton boolean primary key check(singleton),
  ran_at timestamptz not null
);
alter table reelbot_catalog_cache.entries enable row level security;
alter table reelbot_catalog_cache.cleanup_heartbeat enable row level security;
revoke all on all tables in schema reelbot_catalog_cache from public, anon, authenticated, service_role;

create or replace function reelbot_catalog_cache.read_exact(p_key text)
returns jsonb language sql volatile security definer set search_path=pg_catalog
as $fn$
  select jsonb_build_object('status', e.status, 'observedAt', e.observed_ms, 'expires', e.expiry_ms, 'body', e.body)
  from reelbot_catalog_cache.entries e
  where length(p_key) between 1 and 220
    and e.slot=((hashtextextended(p_key,0) & 9223372036854775807) % 768)::integer
    and e.cache_key=p_key
    and e.expiry_ms>floor(extract(epoch from clock_timestamp())*1000)::bigint
    and exists(select 1 from reelbot_catalog_cache.cleanup_heartbeat h
               where h.singleton and h.ran_at > clock_timestamp()-interval '12 minutes')
$fn$;

create or replace function reelbot_catalog_cache.write_exact(
 p_key text, p_status integer, p_observed_ms bigint, p_expiry_ms bigint, p_body jsonb)
returns boolean language plpgsql volatile security definer set search_path=pg_catalog
as $fn$
declare current_ms bigint := floor(extract(epoch from clock_timestamp())*1000)::bigint;
        key_slot integer;
begin
  if p_key is null or length(p_key) not between 1 and 220 or p_key !~
     '^(metadata|detail):/movies/([1-9][0-9]*|resolve/[a-z0-9-]+-[0-9]{4})$|^person:/(person/[1-9][0-9]*|people/resolve/[a-z0-9-]+)$'
     or p_status is null or p_status not in (200,404) or p_observed_ms is null
     or p_observed_ms > current_ms+5000 or p_observed_ms < current_ms-60000
     or p_expiry_ms is null or p_expiry_ms <= greatest(current_ms,p_observed_ms)
     or p_expiry_ms-least(p_observed_ms,current_ms) > (case when p_status=404 then 300000 else 21600000 end)
     or p_body is null or jsonb_typeof(p_body)<>'object' or octet_length(p_body::text)>24576
     or not exists(select 1 from reelbot_catalog_cache.cleanup_heartbeat h
                   where h.singleton and h.ran_at > clock_timestamp()-interval '12 minutes')
  then return false; end if;
  key_slot := ((hashtextextended(p_key,0) & 9223372036854775807) % 768)::integer;
  -- Unconfirmed guesses must not consume slots or evict positive neighbors.
  -- A real authoritative miss can invalidate only its existing exact key.
  if p_status=404 then
    update reelbot_catalog_cache.entries as existing
       set status=404, observed_ms=p_observed_ms, expiry_ms=p_expiry_ms, body=p_body
     where existing.slot=key_slot and existing.cache_key=p_key
       and (existing.observed_ms<p_observed_ms or (existing.observed_ms=p_observed_ms and existing.status=200));
    return found;
  end if;
  insert into reelbot_catalog_cache.entries as existing(slot,cache_key,status,observed_ms,expiry_ms,body)
  values (key_slot,p_key,p_status,p_observed_ms,p_expiry_ms,p_body)
  on conflict(slot) do update set cache_key=excluded.cache_key,status=excluded.status,
    observed_ms=excluded.observed_ms,expiry_ms=excluded.expiry_ms,body=excluded.body
  where excluded.observed_ms>existing.observed_ms;
  return found;
end;
$fn$;

create or replace function reelbot_catalog_cache.run_cleanup()
returns integer language plpgsql security invoker set search_path=pg_catalog
as $fn$
declare removed integer;
begin
  delete from reelbot_catalog_cache.entries
   where expiry_ms<=floor(extract(epoch from clock_timestamp())*1000)::bigint;
  get diagnostics removed = row_count;
  insert into reelbot_catalog_cache.cleanup_heartbeat(singleton,ran_at)
  values(true,clock_timestamp()) on conflict(singleton) do update set ran_at=excluded.ran_at;
  return removed;
end;
$fn$;

-- Public PostgREST entry points are unprivileged wrappers; only narrow
-- private-schema implementations are SECURITY DEFINER. No direct table grants.
create or replace function public.reelbot_catalog_durable_get(p_key text)
returns jsonb language sql volatile security invoker set search_path=pg_catalog
as $fn$ select reelbot_catalog_cache.read_exact(p_key) $fn$;
create or replace function public.reelbot_catalog_durable_put(
 p_key text, p_status integer, p_observed_ms bigint, p_expiry_ms bigint, p_body jsonb)
returns boolean language sql volatile security invoker set search_path=pg_catalog
as $fn$ select reelbot_catalog_cache.write_exact(p_key,p_status,p_observed_ms,p_expiry_ms,p_body) $fn$;
grant usage on schema reelbot_catalog_cache to service_role;
revoke all on function reelbot_catalog_cache.read_exact(text) from public, anon, authenticated, service_role;
revoke all on function reelbot_catalog_cache.write_exact(text,integer,bigint,bigint,jsonb) from public, anon, authenticated, service_role;
grant execute on function reelbot_catalog_cache.read_exact(text) to service_role;
grant execute on function reelbot_catalog_cache.write_exact(text,integer,bigint,bigint,jsonb) to service_role;

revoke all on function public.reelbot_catalog_durable_get(text) from public, anon, authenticated, service_role;
revoke all on function public.reelbot_catalog_durable_put(text,integer,bigint,bigint,jsonb) from public, anon, authenticated, service_role;
grant execute on function public.reelbot_catalog_durable_get(text) to service_role;
grant execute on function public.reelbot_catalog_durable_put(text,integer,bigint,bigint,jsonb) to service_role;
revoke all on function reelbot_catalog_cache.run_cleanup() from public, anon, authenticated, service_role;
commit;

-- Separate activation gate (no installation here): as the migration owner,
-- schedule the following every 5 minutes via approved, existing scheduler:
-- select reelbot_catalog_cache.run_cleanup();
-- Verify several successful runs, quotas and grants before enabling backend.
-- Keep the purge scheduled through at least 6h after disabling backend; if
-- removing the store after rollback, explicitly purge or drop this namespace.

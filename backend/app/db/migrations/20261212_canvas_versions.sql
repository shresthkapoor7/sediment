-- Version history: the canvas as it stood after each stretch of work by one person or agent. Every commit saves into
-- the latest version while the same author keeps working, and starts a new one otherwise.
create table if not exists public.canvas_versions (
  id bigint generated always as identity primary key,
  graph_id uuid not null references public.graphs(id) on delete cascade,
  version integer not null,         -- the canvas version this snapshot is of
  -- Who worked on it; all null for what was on the canvas before its history began.
  actor_kind text check (actor_kind in ('account', 'browser')),
  actor_id text,
  via text check (via in ('ui', 'agent', 'mcp')),
  client_id text,
  started_at timestamptz not null default now(),
  ended_at timestamptz not null default now(),
  restored_from timestamptz,        -- set when this version put back an earlier one
  data jsonb not null
);
create index if not exists canvas_versions_graph_idx on public.canvas_versions (graph_id, id);
alter table public.canvas_versions enable row level security;
revoke all on public.canvas_versions from public, anon, authenticated;
grant select, insert, update, delete on public.canvas_versions to service_role;

-- Same signature as before, so backends already running record history too.
create or replace function public.commit_canvas_ops(
  p_graph_id uuid, p_user_id uuid, p_base_version integer, p_data jsonb, p_ops jsonb,
  p_actor_kind text, p_actor_id text, p_via text, p_batch_id uuid default null, p_client_id text default null
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  new_version integer;
  done_version integer;
  latest record;
  restored timestamptz;
begin
  if p_batch_id is not null then
    select o.version into done_version from canvas_operations o
    join graphs g on g.id = o.graph_id and g.user_id = p_user_id
    where o.graph_id = p_graph_id and o.batch_id = p_batch_id limit 1;
    if done_version is not null then
      return jsonb_build_object('version', done_version, 'duplicate', true);
    end if;
  end if;

  -- Take the canvas first, so commits to it run one at a time and versions stay in order.
  perform 1 from graphs
  where id = p_graph_id and user_id = p_user_id and version = p_base_version and deleted_at is null for update;
  if not found then
    return null;
  end if;
  select id, actor_kind, actor_id, via, client_id, started_at, ended_at, restored_from into latest
  from canvas_versions where graph_id = p_graph_id order by id desc limit 1;
  if latest.id is null then
    insert into canvas_versions (graph_id, version, started_at, ended_at, data)
    select id, version, updated_at, updated_at, data from graphs
    where id = p_graph_id
      and (coalesce(data->'nodes', '{}'::jsonb) <> '{}'::jsonb or coalesce(data->'notes', '{}'::jsonb) <> '{}'::jsonb);
  end if;

  update graphs set
    data = p_data,
    version = p_base_version + 1,
    updated_at = now(),
    metadata = jsonb_set(coalesce(metadata, '{}'::jsonb), '{nodeCount}',
      to_jsonb((select count(*) from jsonb_object_keys(coalesce(p_data->'nodes', '{}'::jsonb)))))
  where id = p_graph_id
  returning version into new_version;
  insert into canvas_operations (graph_id, version, actor_kind, actor_id, via, op, batch_id, client_id)
  select p_graph_id, new_version, p_actor_kind, p_actor_id, p_via, value, p_batch_id, p_client_id
  from jsonb_array_elements(p_ops);

  select max((value->>'restoredFrom')::timestamptz) into restored
  from jsonb_array_elements(p_ops) where value->>'type' = 'restore';
  if latest.id is not null and restored is null and latest.restored_from is null
    and latest.actor_kind = p_actor_kind and latest.actor_id = p_actor_id and latest.via = p_via
    and latest.client_id is not distinct from p_client_id
    and latest.ended_at > now() - interval '5 minutes' and latest.started_at > now() - interval '10 minutes'
  then
    update canvas_versions set version = new_version, ended_at = now(), data = p_data where id = latest.id;
  else
    insert into canvas_versions (graph_id, version, actor_kind, actor_id, via, client_id, restored_from, data)
    values (p_graph_id, new_version, p_actor_kind, p_actor_id, p_via, p_client_id, restored, p_data);
  end if;
  return jsonb_build_object('version', new_version, 'duplicate', false);
end;
$$;
revoke all on function public.commit_canvas_ops(uuid, uuid, integer, jsonb, jsonb, text, text, text, uuid, text) from public, anon, authenticated;
grant execute on function public.commit_canvas_ops(uuid, uuid, integer, jsonb, jsonb, text, text, text, uuid, text) to service_role;

-- The canvas's latest 1000 versions without their data, newest first. Null when the canvas isn't the caller's.
create or replace function public.list_canvas_versions(p_graph_id uuid, p_user_id uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select case when exists (select 1 from graphs where id = p_graph_id and user_id = p_user_id and deleted_at is null) then
    coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', v.id, 'startedAt', v.started_at, 'endedAt', v.ended_at, 'restoredFrom', v.restored_from,
        'via', v.via, 'actorKind', v.actor_kind, 'actorId', v.actor_id,
        'actorName', coalesce(u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'name'),
        'actorAvatar', coalesce(u.raw_user_meta_data->>'avatar_url', u.raw_user_meta_data->>'picture'),
        'app', c.client_name,
        'isClaude', coalesce(c.redirect_uris ~ '^https://claude\.(ai|com)/[^, ]*$', false)
      ) order by v.id desc)
      from (
        select id, started_at, ended_at, restored_from, via, actor_kind, actor_id, client_id
        from canvas_versions where graph_id = p_graph_id order by id desc limit 1000
      ) v
      -- As in canvas_author_events: edits from before signing in are the owner's, and a missing app is filled in
      -- only when the person had approved just one.
      left join auth.users u on u.id::text = case v.actor_kind when 'account' then v.actor_id when 'browser' then p_user_id::text end
      left join auth.oauth_clients c on c.id::text = coalesce(v.client_id, case when v.via = 'mcp' then (
        select min(k.client_id::text) from auth.oauth_consents k
        where k.user_id::text = v.actor_id and k.granted_at <= v.started_at having count(distinct k.client_id) = 1
      ) end)
    ), '[]'::jsonb)
  end;
$$;
revoke all on function public.list_canvas_versions(uuid, uuid) from public, anon, authenticated;
grant execute on function public.list_canvas_versions(uuid, uuid) to service_role;

create or replace function public.get_canvas_version(p_graph_id uuid, p_user_id uuid, p_version_id bigint) returns jsonb
language sql stable security definer set search_path = public as $$
  select v.data from canvas_versions v
  join graphs g on g.id = v.graph_id and g.user_id = p_user_id and g.deleted_at is null
  where v.graph_id = p_graph_id and v.id = p_version_id;
$$;
revoke all on function public.get_canvas_version(uuid, uuid, bigint) from public, anon, authenticated;
grant execute on function public.get_canvas_version(uuid, uuid, bigint) to service_role;

-- The latest version keeps changing while its author works, so its id alone does not say which canvas it holds. The list
-- now gives the canvas version each one is at, and reading one can insist on it.

-- The canvas's latest 1000 versions without their data, newest first. Null when the canvas isn't the caller's.
create or replace function public.list_canvas_versions(p_graph_id uuid, p_user_id uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select case when exists (select 1 from graphs where id = p_graph_id and user_id = p_user_id and deleted_at is null) then
    coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', v.id, 'version', v.version, 'startedAt', v.started_at, 'endedAt', v.ended_at, 'restoredFrom', v.restored_from,
        'via', v.via, 'actorKind', v.actor_kind, 'actorId', v.actor_id,
        'actorName', coalesce(u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'name'),
        'actorAvatar', coalesce(u.raw_user_meta_data->>'avatar_url', u.raw_user_meta_data->>'picture'),
        'app', c.client_name,
        'isClaude', coalesce(c.redirect_uris ~ '^https://claude\.(ai|com)/[^, ]*$', false)
      ) order by v.id desc)
      from (
        select id, version, started_at, ended_at, restored_from, via, actor_kind, actor_id, client_id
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

drop function if exists public.get_canvas_version(uuid, uuid, bigint);
-- Null when it isn't the caller's, doesn't exist, or has moved on from `p_version`.
create or replace function public.get_canvas_version(
  p_graph_id uuid, p_user_id uuid, p_version_id bigint, p_version integer default null
) returns jsonb
language sql stable security definer set search_path = public as $$
  select v.data from canvas_versions v
  join graphs g on g.id = v.graph_id and g.user_id = p_user_id and g.deleted_at is null
  where v.graph_id = p_graph_id and v.id = p_version_id and (p_version is null or v.version = p_version);
$$;
revoke all on function public.get_canvas_version(uuid, uuid, bigint, integer) from public, anon, authenticated;
grant execute on function public.get_canvas_version(uuid, uuid, bigint, integer) to service_role;

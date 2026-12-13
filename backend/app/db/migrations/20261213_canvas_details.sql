-- Changes only the given metadata fields, in one statement, so a save that lands in between keeps its own.
create or replace function public.update_graph_metadata(p_graph_id uuid, p_user_id uuid, p_patch jsonb) returns jsonb
language sql security definer set search_path = public as $$
  update graphs set metadata = coalesce(metadata, '{}'::jsonb) || p_patch, updated_at = now()
  where id = p_graph_id and user_id = p_user_id and deleted_at is null
  returning metadata;
$$;
revoke all on function public.update_graph_metadata(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.update_graph_metadata(uuid, uuid, jsonb) to service_role;

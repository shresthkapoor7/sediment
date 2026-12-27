-- Phase D: who added each item on a canvas. The operation log gains the OAuth client behind an MCP edit, and
-- canvas_author_events lists the adds and removes the backend folds into one author per paper and note.
alter table public.canvas_operations add column if not exists client_id text;

-- Edits logged before this column: the app is only certain while a single one has ever registered.
update public.canvas_operations set client_id = (select min(id::text) from auth.oauth_clients)
where via = 'mcp' and client_id is null and (select count(*) from auth.oauth_clients) = 1;

-- Same function with the client added at the end; callers that don't send it keep working.
drop function if exists public.commit_canvas_ops(uuid, uuid, integer, jsonb, jsonb, text, text, text, uuid);
create or replace function public.commit_canvas_ops(
  p_graph_id uuid, p_user_id uuid, p_base_version integer, p_data jsonb, p_ops jsonb,
  p_actor_kind text, p_actor_id text, p_via text, p_batch_id uuid default null, p_client_id text default null
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  new_version integer;
  done_version integer;
begin
  if p_batch_id is not null then
    select o.version into done_version from canvas_operations o
    join graphs g on g.id = o.graph_id and g.user_id = p_user_id
    where o.graph_id = p_graph_id and o.batch_id = p_batch_id limit 1;
    if done_version is not null then
      return jsonb_build_object('version', done_version, 'duplicate', true);
    end if;
  end if;
  update graphs set
    data = p_data,
    version = p_base_version + 1,
    updated_at = now(),
    metadata = jsonb_set(coalesce(metadata, '{}'::jsonb), '{nodeCount}',
      to_jsonb((select count(*) from jsonb_object_keys(coalesce(p_data->'nodes', '{}'::jsonb)))))
  where id = p_graph_id and user_id = p_user_id and version = p_base_version and deleted_at is null
  returning version into new_version;
  if new_version is null then
    return null;
  end if;
  insert into canvas_operations (graph_id, version, actor_kind, actor_id, via, op, batch_id, client_id)
  select p_graph_id, new_version, p_actor_kind, p_actor_id, p_via, value, p_batch_id, p_client_id
  from jsonb_array_elements(p_ops);
  return jsonb_build_object('version', new_version, 'duplicate', false);
end;
$$;
revoke all on function public.commit_canvas_ops(uuid, uuid, integer, jsonb, jsonb, text, text, text, uuid, text) from public, anon, authenticated;
grant execute on function public.commit_canvas_ops(uuid, uuid, integer, jsonb, jsonb, text, text, text, uuid, text) to service_role;

-- Every operation that adds or removes items, oldest first, reduced to item keys ("paper:W1", "note:<id>").
-- `present` is set for undo/redo, which puts back a whole canvas. `texts` holds a hash of each note text the operation
-- wrote (or put back), so a note can be credited to whoever wrote what it says now. Null when the canvas isn't the caller's.
create or replace function public.canvas_author_events(p_graph_id uuid, p_user_id uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select case when exists (select 1 from graphs where id = p_graph_id and user_id = p_user_id and deleted_at is null) then
    coalesce((
      select jsonb_agg(jsonb_build_object(
        'via', o.via, 'actorKind', o.actor_kind, 'actorId', o.actor_id,
        'actorName', coalesce(u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'name'),
        'actorAvatar', coalesce(u.raw_user_meta_data->>'avatar_url', u.raw_user_meta_data->>'picture'),
        'app', c.client_name,
        -- Apps pick their own name, so a brand mark goes by where the app's sign-in returns to.
        'isClaude', coalesce(c.redirect_uris ~ '^https://claude\.(ai|com)/[^, ]*$', false),
        'added', case o.op->>'type'
          when 'add_paper' then jsonb_build_array('paper:' || (o.op->'paper'->>'openalexId'))
          when 'add_note' then jsonb_build_array('note:' || (o.op->'note'->>'id'))
          when 'add_notes' then (select jsonb_agg('note:' || (n->>'id')) from jsonb_array_elements(o.op->'notes') n)
          when 'lineage_changes' then (select jsonb_agg('paper:' || (p->>'openalexId'))
            from jsonb_array_elements(o.op->'changes') ch, jsonb_array_elements(ch->'addedPapers') p)
          when 'note_changes' then (select jsonb_agg('note:' || (n->>'id'))
            from jsonb_array_elements(o.op->'changes') ch, jsonb_array_elements(ch->'createdNotes') n)
        end,
        'removed', case o.op->>'type'
          when 'delete_node' then jsonb_build_array('paper:' || (o.op->>'paperRef'))
          when 'delete_note' then jsonb_build_array('note:' || (o.op->>'noteId'))
          when 'lineage_changes' then (select jsonb_agg('paper:' || p)
            from jsonb_array_elements(o.op->'changes') ch, jsonb_array_elements_text(ch->'removedPaperIds') p)
          when 'note_changes' then (select jsonb_agg('note:' || n)
            from jsonb_array_elements(o.op->'changes') ch, jsonb_array_elements_text(ch->'deletedNoteIds') n)
        end,
        'present', case when o.op->>'type' = 'restore' then
          coalesce((select jsonb_agg('paper:' || (n.value->'paper'->>'openalexId')) from jsonb_each(o.op->'data'->'nodes') n), '[]'::jsonb)
          || coalesce((select jsonb_agg('note:' || k) from jsonb_object_keys(coalesce(o.op->'data'->'notes', '{}'::jsonb)) k), '[]'::jsonb)
        end,
        'texts', case o.op->>'type'
          when 'add_note' then jsonb_build_object('note:' || (o.op->'note'->>'id'), md5(coalesce(o.op->'note'->>'text', '')))
          when 'add_notes' then (select jsonb_object_agg('note:' || (n->>'id'), md5(coalesce(n->>'text', '')))
            from jsonb_array_elements(o.op->'notes') n where n->>'id' is not null)
          when 'update_note' then jsonb_build_object('note:' || (o.op->>'noteId'), md5(coalesce(o.op->'patch'->>'text', '')))
          when 'note_changes' then (select jsonb_object_agg('note:' || w.id, md5(w.body)) from (
              select n->>'id' id, coalesce(n->>'text', '') body
              from jsonb_array_elements(o.op->'changes') ch, jsonb_array_elements(ch->'createdNotes') n
              union all
              select n->>'noteId', coalesce(n->'patch'->>'text', '')
              from jsonb_array_elements(o.op->'changes') ch, jsonb_array_elements(ch->'updatedNotes') n where n->'patch' ? 'text'
            ) w where w.id is not null)
          when 'restore' then (select jsonb_object_agg('note:' || n.key, md5(coalesce(n.value->>'text', '')))
            from jsonb_each(coalesce(o.op->'data'->'notes', '{}'::jsonb)) n)
        end
      ) order by o.id)
      from (
        -- Typing logs one operation per keystroke; the last one of each save has the text that was kept.
        select *, row_number() over (partition by version, op->>'type', op->>'noteId', op->'patch' ? 'text' order by id desc) as from_last
        from canvas_operations where graph_id = p_graph_id
      ) o
      -- Edits made before signing in belong to whoever claimed the canvas, its owner.
      left join auth.users u on u.id::text = case o.actor_kind when 'account' then o.actor_id else p_user_id::text end
      left join auth.oauth_clients c on c.id::text = coalesce(o.client_id, case when o.via = 'mcp' then (
        -- Logged by a backend that did not record the app yet: certain only if the person had approved just one.
        select min(k.client_id::text) from auth.oauth_consents k
        where k.user_id::text = o.actor_id and k.granted_at <= o.created_at having count(distinct k.client_id) = 1
      ) end)
      where o.op->>'type' in
        ('add_paper', 'add_note', 'add_notes', 'lineage_changes', 'note_changes', 'delete_node', 'delete_note', 'restore')
        or (o.op->>'type' = 'update_note' and o.op->'patch' ? 'text' and o.from_last = 1)
    ), '[]'::jsonb)
  end;
$$;
revoke all on function public.canvas_author_events(uuid, uuid) from public, anon, authenticated;
grant execute on function public.canvas_author_events(uuid, uuid) to service_role;

-- canvas_author_events also identifies each operation (`at`, `version`, `opId`), and for one that put back an earlier
-- canvas, which one: the time of a version (`restoredFrom`), or for undo and redo the last operation it included or
-- "v:<version>" (`to`). Items get back the authors they had then.

-- Every operation that adds or removes items, oldest first, reduced to item keys ("paper:W1", "note:<id>").
-- `present` is set for undo/redo, which puts back a whole canvas. `texts` holds a hash of each note text the operation
-- wrote (or put back), so a note can be credited to whoever wrote what it says now. Null when the canvas isn't the caller's.
create or replace function public.canvas_author_events(p_graph_id uuid, p_user_id uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select case when exists (select 1 from graphs where id = p_graph_id and user_id = p_user_id and deleted_at is null) then
    coalesce((
      select jsonb_agg(jsonb_build_object(
        'at', extract(epoch from o.created_at), 'version', o.version, 'opId', o.op->>'id', 'to', o.op->>'to',
        -- Only a restore's is checked to be a timestamp; casting any other could fail the whole list.
        'restoredFrom', case when o.op->>'type' = 'restore' then extract(epoch from (o.op->>'restoredFrom')::timestamptz) end,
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

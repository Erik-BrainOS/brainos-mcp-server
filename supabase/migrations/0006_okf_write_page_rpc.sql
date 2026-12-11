-- Transactional page write: revision + pointer + links + event, with optimistic concurrency.
-- Called only by the worker (service role); revoked from client roles.
create or replace function okf_write_page(
  p_workspace_id uuid,
  p_path text,
  p_kind text,
  p_content_md text,
  p_frontmatter jsonb,
  p_type text,
  p_title text,
  p_description text,
  p_tags text[],
  p_content_hash text,
  p_change_reason text,
  p_expected_revision_id uuid,
  p_links jsonb  -- [{"target_path": "...", "is_external": false}]
) returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_page okf_pages%rowtype;
  v_rev_id uuid;
  v_rev_no bigint;
  v_event text := 'update';
  l jsonb;
  v_target uuid;
begin
  select * into v_page from okf_pages
  where workspace_id = p_workspace_id and path = p_path and deleted_at is null
  for update;

  if found then
    if p_expected_revision_id is null then
      return jsonb_build_object('conflict', true, 'reason', 'page_exists',
        'current_revision_id', v_page.current_revision_id,
        'message', 'Page already exists. read_pages it first, then pass expected_revision_id.');
    elsif v_page.current_revision_id is distinct from p_expected_revision_id then
      return jsonb_build_object('conflict', true, 'reason', 'stale_revision',
        'current_revision_id', v_page.current_revision_id,
        'message', 'Another writer updated this page. read_pages the current version, merge, retry.');
    end if;
    select coalesce(max(revision_number),0)+1 into v_rev_no
      from okf_page_revisions where page_id = v_page.id;
  else
    insert into okf_pages (workspace_id, path, kind)
      values (p_workspace_id, p_path, p_kind)
      returning * into v_page;
    v_rev_no := 1;
    v_event := 'create';
  end if;

  insert into okf_page_revisions
    (workspace_id, page_id, revision_number, content_md, frontmatter, type, title,
     description, tags, content_hash, change_reason)
  values
    (p_workspace_id, v_page.id, v_rev_no, p_content_md, p_frontmatter, p_type, p_title,
     p_description, coalesce(p_tags,'{}'), p_content_hash, p_change_reason)
  returning id into v_rev_id;

  update okf_pages set current_revision_id = v_rev_id, updated_at = now()
    where id = v_page.id;

  delete from okf_links where source_page_id = v_page.id and workspace_id = p_workspace_id;
  for l in select * from jsonb_array_elements(coalesce(p_links,'[]'::jsonb)) loop
    if coalesce((l->>'is_external')::boolean, false) then
      continue;
    end if;
    select id into v_target from okf_pages
      where workspace_id = p_workspace_id and path = l->>'target_path' and deleted_at is null;
    insert into okf_links (workspace_id, source_page_id, source_revision_id, target_path, target_page_id, is_broken)
      values (p_workspace_id, v_page.id, v_rev_id, l->>'target_path', v_target, v_target is null);
  end loop;

  -- resolve inbound links that were broken because this page did not exist yet
  update okf_links set target_page_id = v_page.id, is_broken = false
    where workspace_id = p_workspace_id and target_path = p_path and target_page_id is null;

  insert into knowledge_events (workspace_id, event_type, page_id, revision_id, details)
    values (p_workspace_id, v_event, v_page.id, v_rev_id,
      jsonb_build_object('path', p_path, 'title', p_title, 'reason', p_change_reason));

  return jsonb_build_object('conflict', false, 'event', v_event, 'page_id', v_page.id,
    'revision_id', v_rev_id, 'revision_number', v_rev_no);
end;
$$;

revoke execute on function okf_write_page(uuid,text,text,text,jsonb,text,text,text,text[],text,text,uuid,jsonb) from anon, authenticated;

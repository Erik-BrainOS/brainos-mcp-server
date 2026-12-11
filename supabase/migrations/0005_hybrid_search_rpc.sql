create or replace function hybrid_search(
  p_workspace_id uuid,
  p_query_text text,
  p_query_embedding extensions.halfvec(1536),
  p_limit int default 10
)
returns table (
  chunk_id bigint,
  origin_kind text,
  origin_id uuid,
  origin_revision_id uuid,
  origin_path text,
  origin_title text,
  chunk_index int,
  heading_path text,
  content text,
  rrf_score double precision
)
language sql
stable
security invoker
set search_path = public, extensions
as $$
with fts_ranked as (
  select sc.id, row_number() over (
    order by ts_rank_cd(sc.fts, websearch_to_tsquery('english', p_query_text)) desc
  ) as rank
  from search_chunks sc
  where sc.workspace_id = p_workspace_id
    and sc.fts @@ websearch_to_tsquery('english', p_query_text)
  limit 30
),
vec_ranked as (
  select sc.id, row_number() over (
    order by sc.embedding <=> p_query_embedding
  ) as rank
  from search_chunks sc
  where sc.workspace_id = p_workspace_id
    and sc.embedding is not null
  order by sc.embedding <=> p_query_embedding
  limit 30
),
fused as (
  select coalesce(f.id, v.id) as id,
    coalesce(1.0 / (50 + f.rank), 0) + coalesce(1.0 / (50 + v.rank), 0) as score
  from fts_ranked f
  full outer join vec_ranked v on f.id = v.id
)
select sc.id, sc.origin_kind, sc.origin_id, sc.origin_revision_id,
       sc.origin_path, sc.origin_title, sc.chunk_index, sc.heading_path,
       sc.content, fused.score
from fused
join search_chunks sc on sc.id = fused.id
where sc.workspace_id = p_workspace_id
order by fused.score desc
limit p_limit;
$$;

revoke execute on function hybrid_search(uuid, text, extensions.halfvec, int) from anon, authenticated;

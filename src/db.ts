// The scoped data layer. THE tenant boundary in code:
// tools never touch supabase directly — only these methods, and every one of them
// applies this.ws. The service-role key bypasses RLS, so this file IS the isolation.
// (Documented debt: replace with RLS + token-exchange before general release.)
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { Env } from "./lib";

export interface PageRow {
  id: string;
  path: string;
  kind: string;
  current_revision_id: string | null;
  updated_at: string;
}
export interface RevisionRow {
  id: string;
  page_id: string;
  revision_number: number;
  content_md: string;
  frontmatter: Record<string, unknown>;
  type: string | null;
  title: string | null;
  description: string | null;
  tags: string[];
  change_reason: string | null;
  created_at: string;
}

export class ScopedDb {
  private sb: SupabaseClient;
  constructor(env: Env, private ws: string) {
    this.sb = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_KEY);
  }

  // --- pages ---
  async getPage(path: string): Promise<PageRow | null> {
    const { data } = await this.sb.from("okf_pages")
      .select("id,path,kind,current_revision_id,updated_at")
      .eq("workspace_id", this.ws).eq("path", path).is("deleted_at", null).maybeSingle();
    return data;
  }

  async readPage(path: string): Promise<{ page: PageRow; rev: RevisionRow } | null> {
    const page = await this.getPage(path);
    if (!page?.current_revision_id) return null;
    const { data: rev } = await this.sb.from("okf_page_revisions")
      .select("id,page_id,revision_number,content_md,frontmatter,type,title,description,tags,change_reason,created_at")
      .eq("workspace_id", this.ws).eq("id", page.current_revision_id).maybeSingle();
    return rev ? { page, rev } : null;
  }

  async listPages(prefix?: string): Promise<{ path: string; kind: string; type: string | null; title: string | null; description: string | null; updated_at: string }[]> {
    let q = this.sb.from("okf_pages")
      .select("path,kind,updated_at,rev:okf_page_revisions!okf_pages_current_rev_fk(type,title,description)")
      .eq("workspace_id", this.ws).is("deleted_at", null).order("path");
    if (prefix) q = q.like("path", `${prefix.replace(/[%_]/g, "")}%`);
    const { data, error } = await q.limit(500);
    if (error) throw new Error(error.message);
    return (data ?? []).map((p) => {
      const rev = (Array.isArray(p.rev) ? p.rev[0] : p.rev) as { type: string | null; title: string | null; description: string | null } | null;
      return { path: p.path, kind: p.kind, updated_at: p.updated_at, type: rev?.type ?? null, title: rev?.title ?? null, description: rev?.description ?? null };
    });
  }

  async writePage(args: {
    path: string; kind: string; content_md: string; frontmatter: Record<string, unknown>;
    type: string | null; title: string | null; description: string | null; tags: string[];
    content_hash: string; change_reason: string | null; expected_revision_id: string | null;
    links: { target_path: string; is_external: boolean }[];
  }) {
    const { data, error } = await this.sb.rpc("okf_write_page", {
      p_workspace_id: this.ws,
      p_path: args.path,
      p_kind: args.kind,
      p_content_md: args.content_md,
      p_frontmatter: args.frontmatter,
      p_type: args.type,
      p_title: args.title,
      p_description: args.description,
      p_tags: args.tags,
      p_content_hash: args.content_hash,
      p_change_reason: args.change_reason,
      p_expected_revision_id: args.expected_revision_id,
      p_links: args.links,
    });
    if (error) throw new Error(error.message);
    return data as { conflict: boolean; reason?: string; message?: string; current_revision_id?: string; event?: string; page_id?: string; revision_id?: string; revision_number?: number };
  }

  async movePage(page: PageRow, to: string): Promise<void> {
    const { error } = await this.sb.from("okf_pages").update({ path: to, updated_at: new Date().toISOString() })
      .eq("workspace_id", this.ws).eq("id", page.id);
    if (error) throw new Error(error.message);
    await this.sb.from("okf_links").update({ target_path: to })
      .eq("workspace_id", this.ws).eq("target_path", page.path);
    await this.event("move", { page_id: page.id, details: { from: page.path, to } });
  }

  async softDeletePage(page: PageRow): Promise<void> {
    const { error } = await this.sb.from("okf_pages").update({ deleted_at: new Date().toISOString() })
      .eq("workspace_id", this.ws).eq("id", page.id);
    if (error) throw new Error(error.message);
    await this.sb.from("okf_links").update({ target_page_id: null, is_broken: true })
      .eq("workspace_id", this.ws).eq("target_page_id", page.id);
    await this.sb.from("search_chunks").delete()
      .eq("workspace_id", this.ws).eq("origin_kind", "okf_page").eq("origin_id", page.id);
    await this.event("delete", { page_id: page.id, details: { path: page.path } });
  }

  async backlinks(pageId: string): Promise<{ path: string; title: string | null }[]> {
    const { data } = await this.sb.from("okf_links")
      .select("source:okf_pages!okf_links_source_page_id_workspace_id_fkey(path,current_revision_id)")
      .eq("workspace_id", this.ws).eq("target_page_id", pageId);
    const paths = [...new Set((data ?? []).map((l) => {
      const s = (Array.isArray(l.source) ? l.source[0] : l.source) as { path: string } | null;
      return s?.path;
    }).filter(Boolean))] as string[];
    return paths.map((path) => ({ path, title: null }));
  }

  async history(pageId: string): Promise<Omit<RevisionRow, "content_md" | "frontmatter">[]> {
    const { data } = await this.sb.from("okf_page_revisions")
      .select("id,page_id,revision_number,type,title,description,tags,change_reason,created_at")
      .eq("workspace_id", this.ws).eq("page_id", pageId)
      .order("revision_number", { ascending: false }).limit(50);
    return (data ?? []) as Omit<RevisionRow, "content_md" | "frontmatter">[];
  }

  async event(type: string, args: { page_id?: string; revision_id?: string; details?: Record<string, unknown> }) {
    await this.sb.from("knowledge_events").insert({
      workspace_id: this.ws, event_type: type,
      page_id: args.page_id ?? null, revision_id: args.revision_id ?? null,
      details: args.details ?? {},
    });
  }

  async recentEvents(limit = 200): Promise<{ event_type: string; details: Record<string, unknown>; created_at: string }[]> {
    const { data } = await this.sb.from("knowledge_events")
      .select("event_type,details,created_at")
      .eq("workspace_id", this.ws).order("created_at", { ascending: false }).limit(limit);
    return data ?? [];
  }

  // --- search ---
  async hybridSearch(queryText: string, queryEmbedding: number[], limit: number) {
    const { data, error } = await this.sb.rpc("hybrid_search", {
      p_workspace_id: this.ws,
      p_query_text: queryText,
      p_query_embedding: JSON.stringify(queryEmbedding),
      p_limit: limit,
    });
    if (error) throw new Error(error.message);
    return (data ?? []) as { origin_kind: string; origin_id: string; origin_revision_id: string; origin_path: string | null; origin_title: string | null; chunk_index: number; heading_path: string | null; content: string; rrf_score: number }[];
  }

  async replaceChunks(origin: { kind: "okf_page" | "source_record"; id: string; revision_id: string; path: string | null; title: string | null },
    chunks: { content: string; heading_path: string; content_hash: string; embedding: number[] | null }[]) {
    await this.sb.from("search_chunks").delete()
      .eq("workspace_id", this.ws).eq("origin_kind", origin.kind).eq("origin_id", origin.id);
    if (!chunks.length) return;
    const rows = chunks.map((c, i) => ({
      workspace_id: this.ws, origin_kind: origin.kind, origin_id: origin.id,
      origin_revision_id: origin.revision_id, origin_path: origin.path, origin_title: origin.title,
      chunk_index: i, heading_path: c.heading_path || null, content: c.content,
      content_hash: c.content_hash, embedding: c.embedding ? JSON.stringify(c.embedding) : null,
    }));
    for (let i = 0; i < rows.length; i += 40) {
      const { error } = await this.sb.from("search_chunks").insert(rows.slice(i, i + 40));
      if (error) throw new Error(error.message);
    }
  }

  // --- sources ---
  async findSourceByHash(hash: string): Promise<{ id: string; title: string } | null> {
    const { data } = await this.sb.from("source_records").select("id,title")
      .eq("workspace_id", this.ws).eq("content_hash", hash).maybeSingle();
    return data;
  }

  async insertSource(args: { source_type: string; title: string; description: string | null; content_hash: string; extracted_text: string }) {
    const { data: src, error } = await this.sb.from("source_records")
      .insert({ workspace_id: this.ws, source_type: args.source_type, title: args.title, description: args.description, content_hash: args.content_hash })
      .select("id").single();
    if (error) throw new Error(error.message);
    const { data: rev, error: e2 } = await this.sb.from("source_revisions")
      .insert({ workspace_id: this.ws, source_id: src.id, extracted_text: args.extracted_text, content_hash: args.content_hash })
      .select("id").single();
    if (e2) throw new Error(e2.message);
    await this.sb.from("source_records").update({ current_revision_id: rev.id })
      .eq("workspace_id", this.ws).eq("id", src.id);
    await this.event("source_add", { details: { source_id: src.id, title: args.title } });
    return { sourceId: src.id as string, revisionId: rev.id as string };
  }

  async setSourceStatus(id: string, status: "indexed" | "error", error?: string) {
    await this.sb.from("source_records").update({ ingestion_status: status, error: error ?? null, updated_at: new Date().toISOString() })
      .eq("workspace_id", this.ws).eq("id", id);
  }

  // --- datasets ---
  async listDatasets() {
    const { data } = await this.sb.from("datasets")
      .select("id,name,description,okf_page_path,row_count,created_at")
      .eq("workspace_id", this.ws).order("created_at");
    return data ?? [];
  }

  async getDataset(id: string) {
    const { data } = await this.sb.from("datasets")
      .select("id,name,description,okf_page_path,row_count")
      .eq("workspace_id", this.ws).eq("id", id).maybeSingle();
    return data;
  }

  async getDatasetByName(name: string) {
    const { data } = await this.sb.from("datasets").select("id")
      .eq("workspace_id", this.ws).eq("name", name).maybeSingle();
    return data;
  }

  async datasetColumns(datasetId: string) {
    const { data } = await this.sb.from("dataset_columns")
      .select("name,col_type,description,description_source,enum_values,example_values,ordinal")
      .eq("workspace_id", this.ws).eq("dataset_id", datasetId).order("ordinal");
    return data ?? [];
  }

  async insertDataset(args: { name: string; description: string | null; okf_page_path: string | null; columns: { name: string; col_type: string; enum_values: string[] | null; example_values: string[]; ordinal: number }[]; rows: Record<string, unknown>[] }) {
    const { data: ds, error } = await this.sb.from("datasets")
      .insert({ workspace_id: this.ws, name: args.name, description: args.description, okf_page_path: args.okf_page_path, row_count: args.rows.length })
      .select("id").single();
    if (error) throw new Error(error.message);
    const { error: e2 } = await this.sb.from("dataset_columns")
      .insert(args.columns.map((c) => ({ ...c, dataset_id: ds.id, workspace_id: this.ws })));
    if (e2) throw new Error(e2.message);
    const rows = args.rows.map((row_data, row_index) => ({ dataset_id: ds.id, workspace_id: this.ws, row_index, row_data }));
    for (let i = 0; i < rows.length; i += 200) {
      const { error: e3 } = await this.sb.from("dataset_rows").insert(rows.slice(i, i + 200));
      if (e3) throw new Error(e3.message);
    }
    await this.event("dataset_import", { details: { dataset_id: ds.id, name: args.name, rows: args.rows.length } });
    return ds.id as string;
  }

  async datasetRows(datasetId: string, cap = 5000): Promise<Record<string, unknown>[]> {
    const out: Record<string, unknown>[] = [];
    for (let from = 0; from < cap; from += 1000) {
      const { data, error } = await this.sb.from("dataset_rows").select("row_data")
        .eq("workspace_id", this.ws).eq("dataset_id", datasetId)
        .order("row_index").range(from, Math.min(from + 999, cap - 1));
      if (error) throw new Error(error.message);
      out.push(...(data ?? []).map((r) => r.row_data as Record<string, unknown>));
      if (!data || data.length < 1000) break;
    }
    return out;
  }
}

// Auth lives OUTSIDE the DO: resolve the connector token before any session starts.
export interface AuthCtx {
  workspaceId: string;
  wsName: string;
  timezone: string;
  locale: string;
  scopes: string[];
  [key: string]: unknown;
}

// null = bad token (401). "unavailable" = DB hiccup (503, client should retry) —
// a transient Supabase error must NOT masquerade as an auth failure.
export async function resolveToken(env: Env, tokenHash: string): Promise<AuthCtx | null | "unavailable"> {
  const sb = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_KEY);
  const { data, error } = await sb.from("connector_tokens")
    .select("id,workspace_id,scopes,expires_at,revoked_at,workspaces(name,timezone,locale)")
    .eq("token_hash", tokenHash).maybeSingle();
  if (error) return "unavailable";
  if (!data) return null;
  if (data.revoked_at) return null;
  if (data.expires_at && new Date(data.expires_at) < new Date()) return null;
  const ws = (Array.isArray(data.workspaces) ? data.workspaces[0] : data.workspaces) as { name: string; timezone: string; locale: string } | null;
  // fire-and-forget usage stamp
  void sb.from("connector_tokens").update({ last_used_at: new Date().toISOString() }).eq("id", data.id).then(() => {});
  return {
    workspaceId: data.workspace_id,
    wsName: ws?.name ?? "workspace",
    timezone: ws?.timezone ?? "UTC",
    locale: ws?.locale ?? "en",
    scopes: data.scopes ?? [],
  };
}

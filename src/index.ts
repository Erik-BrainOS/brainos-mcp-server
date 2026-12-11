// BrainOS v2 — OKF-first, multi-tenant MCP.
// Canonical plane: whole OKF pages (versioned). Derived: search chunks. Structured: datasets.
// Auth: per-user connector token → workspace ctx via props. No env-var token.
import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  type Env, sha256, normalizePath, parsePage, extractLinks, chunkMarkdown,
  embedBatch, parseCsv, inferSchema, applyQueryPlan, type QueryPlan,
} from "./lib";
import { ScopedDb, type AuthCtx, resolveToken, type PageRow } from "./db";

const INSTRUCTIONS =
  "FIRST ACTION in every new session: call `open_brain` with the user's purpose, BEFORE answering " +
  "anything personalized. You are amnesiac about this user until you do.\n\n" +
  "BrainOS is the user's persistent, cited knowledge system. Search BrainOS (`search_brain`) before " +
  "making claims about the user's people, projects, decisions, history, or stored facts. Cite page " +
  "paths and revisions returned by tools. If no supporting knowledge exists, say so and do not " +
  "invent it. Read the current whole page (`read_pages`) before editing it; whole OKF pages are " +
  "canonical, search chunks are discovery aids. When the conversation produces a durable fact, " +
  "decision, preference, or synthesis, propose saving it (`write_page` for curated knowledge, " +
  "`add_source` for raw material). Do not save incidental conversation or inferred sensitive " +
  "information without the user's confirmation. For tabular questions call `list_datasets` FIRST, " +
  "then `query_dataset` — never estimate numbers that can be computed. Follow tool conflicts, " +
  "validation errors, and permission boundaries exactly.";

const CALL_OPEN_BRAIN = "(In a new session, call open_brain first.) ";

const PAGE_TYPES = ["concept", "person", "project", "decision", "source-summary", "system", "log"];

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean; [k: string]: unknown };
const text = (t: string, isError = false): ToolResult => ({ content: [{ type: "text", text: t }], isError: isError || undefined });

export class BrainOSv2 extends McpAgent<Env, unknown, AuthCtx> {
  server = new McpServer({ name: "BrainOS", version: "0.2.0" }, { instructions: INSTRUCTIONS });

  // Bootstrap backstop: if a session's first tool call is not open_brain, the payload
  // is prepended to that call's result. In-memory per DO session; a hibernation reset
  // just repeats the payload once — safe.
  private bootstrapped = false;

  // props is set by fetch() before serve; absent only if auth was bypassed — fail closed.
  private get auth(): AuthCtx {
    const p = this.props as AuthCtx | undefined;
    if (!p?.workspaceId) throw new Error("no authenticated workspace on this session");
    return p;
  }

  private db(): ScopedDb {
    return new ScopedDb(this.env, this.auth.workspaceId);
  }

  private canWrite(): boolean {
    return this.auth.scopes.includes("knowledge:write");
  }

  // Register a tool with the bootstrap backstop wrapped around it.
  private t<S extends z.ZodRawShape>(name: string, desc: string, schema: S, handler: (args: z.infer<z.ZodObject<S>>) => Promise<ToolResult>) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (this.server.tool as any)(name, desc, schema, async (args: z.infer<z.ZodObject<S>>): Promise<ToolResult> => {
      let res: ToolResult;
      try {
        res = await handler(args);
      } catch (e) {
        res = text(`Error: ${(e as Error).message}`, true);
      }
      if (!this.bootstrapped) {
        this.bootstrapped = true;
        if (name !== "open_brain") {
          try {
            const boot = await this.bootstrapPayload();
            res.content.unshift({
              type: "text",
              text: "⚠️ auto-bootstrap: this session had not opened the brain. Context first, then your result.\n\n" + boot + "\n\n--- requested tool result ---\n",
            });
          } catch { /* backstop must never break the actual tool */ }
        }
      }
      return res;
    });
  }

  // --- bootstrap payload: identity, time, system pages, projects, onboarding state ---
  private async bootstrapPayload(): Promise<string> {
    const db = this.db();
    const now = new Date();
    const local = new Intl.DateTimeFormat(this.auth.locale || "en", {
      timeZone: this.auth.timezone, dateStyle: "full", timeStyle: "short",
    }).format(now);
    const lines: string[] = [
      `🧠 BrainOS — workspace "${this.auth.wsName}"`,
      `Server time (UTC): ${now.toISOString()}`,
      `User local time: ${local} (${this.auth.timezone})`,
      "",
    ];
    const systemPaths = ["system/user", "system/collaboration-profile", "system/manual", "memory/current"];
    const found: string[] = [];
    for (const p of systemPaths) {
      const r = await db.readPage(p);
      if (r) {
        found.push(p);
        lines.push(`=== ${p} (rev ${r.rev.revision_number}, id ${r.rev.id}) ===`, r.rev.content_md, "");
      }
    }
    const projects = (await db.listPages("projects/")).filter((p) => p.path !== "projects/index");
    if (projects.length) {
      lines.push("=== current projects (generated) ===");
      for (const p of projects) lines.push(`- ${p.path} — ${p.title ?? ""}${p.description ? `: ${p.description}` : ""}`);
      lines.push("");
    }
    if (!found.includes("system/user")) {
      lines.push(
        "=== ONBOARDING REQUIRED — this brain is new ===",
        "Interview the user now, conversationally (not as a form), covering:",
        "1. Identity and role — who they are, what they do.",
        "2. People and roles that matter to them.",
        "3. Active projects and goals.",
        "4. Working preferences — tone, format, language, decision style.",
        "5. Boundaries — what must NEVER be stored in this brain.",
        "Then draft TWO pages and show them to the user for confirmation BEFORE writing:",
        "→ `system/user` (type: person) — confirmed identity and stable facts. Mark anything you inferred as (inferred).",
        "→ `system/collaboration-profile` (type: system) — tone, preferences, boundaries, never-store list.",
        "Write them with `write_page` only AFTER the user approves. Then call `open_brain` again to verify.",
      );
    } else {
      const events = await db.recentEvents(5);
      if (events.length) {
        lines.push("=== recent activity ===");
        for (const e of events) lines.push(`- ${e.created_at.slice(0, 16).replace("T", " ")} ${e.event_type} ${JSON.stringify(e.details).slice(0, 120)}`);
      }
    }
    return lines.join("\n");
  }

  // --- indexing: canonical content → derived search chunks ---
  // Trade-off: synchronous (one embed round-trip, ~1s) — no dropped jobs, searchable on
  // return. Move behind Queues if write latency ever matters.
  private async indexContent(kind: "okf_page" | "source_record", origin: { id: string; revision_id: string; path: string | null; title: string | null }, markdown: string) {
    const chunks = chunkMarkdown(markdown);
    const embeddings = await embedBatch(this.env, chunks.map((c) => (c.heading_path ? c.heading_path + "\n" + c.content : c.content)));
    const rows = await Promise.all(chunks.map(async (c, i) => ({
      content: c.content, heading_path: c.heading_path,
      content_hash: await sha256(c.content), embedding: embeddings[i] ?? null,
    })));
    await this.db().replaceChunks({ kind, ...origin }, rows);
  }

  private renderLog(events: { event_type: string; details: Record<string, unknown>; created_at: string }[]): string {
    const byDate = new Map<string, string[]>();
    for (const e of [...events].reverse()) {
      const d = e.created_at.slice(0, 10);
      if (!byDate.has(d)) byDate.set(d, []);
      const det = e.details as { path?: string; title?: string; name?: string; from?: string; to?: string };
      const what = det.path ?? det.name ?? (det.from ? `${det.from} → ${det.to}` : "");
      byDate.get(d)!.push(`- ${e.created_at.slice(11, 16)} UTC — ${e.event_type} \`${what}\`${det.title ? ` — ${det.title}` : ""}`);
    }
    const sections = [...byDate.entries()].sort((a, b) => b[0].localeCompare(a[0]))
      .map(([d, items]) => `## ${d}\n\n${items.join("\n")}`);
    return `---\ntype: log\ntitle: Log\ndescription: Generated from knowledge events — do not edit\n---\n# Log\n\n${sections.join("\n\n") || "(no events yet)"}`;
  }

  private async renderIndex(prefix?: string): Promise<string> {
    const pages = await this.db().listPages(prefix);
    const items = pages.map((p) => `- [${p.title ?? p.path}](/${p.path}) — ${p.type ?? p.kind}${p.description ? `: ${p.description}` : ""}`);
    return `---\ntype: index\ntitle: Index${prefix ? ` of ${prefix}` : ""}\ndescription: Generated from page metadata — do not edit\n---\n# Index\n\n${items.join("\n") || "(no pages yet)"}`;
  }

  async init() {
    // ---------- bootstrap / discovery ----------
    this.t(
      "open_brain",
      "ALWAYS the first call in a new session. Returns who the user is, their preferences and " +
        "boundaries, current time in their timezone, active projects, recent activity, and — if the " +
        "brain is new — the onboarding interview to run. Cite the returned page paths/revisions.",
      { purpose: z.string().optional().describe("What the user is trying to do right now") },
      async () => text(await this.bootstrapPayload()),
    );

    this.t(
      "list_pages",
      CALL_OPEN_BRAIN + "List wiki pages (the generated index): path, type, title, one-line description. " +
        "Optional prefix filters a virtual folder, e.g. 'concepts/' or 'projects/'.",
      { prefix: z.string().optional() },
      async ({ prefix }) => {
        const pages = await this.db().listPages(prefix);
        if (!pages.length) return text(`No pages${prefix ? ` under '${prefix}'` : ""} yet. Create one with write_page.`);
        return text(pages.map((p) => `${p.path} [${p.type ?? p.kind}] ${p.title ?? ""}${p.description ? ` — ${p.description}` : ""}`).join("\n"));
      },
    );

    this.t(
      "search_brain",
      CALL_OPEN_BRAIN + "Hybrid search (semantic + keyword) over ALL knowledge: wiki pages and raw sources. " +
        "Use before answering anything about the user's stored knowledge. Results are discovery aids — " +
        "read the whole page with read_pages before relying on it. Cite origins. " +
        "If empty, tell the user the brain has nothing on it; do not invent.",
      { query: z.string(), limit: z.number().int().min(1).max(25).optional() },
      async ({ query, limit }) => {
        const [emb] = await embedBatch(this.env, [query]);
        const hits = await this.db().hybridSearch(query, emb, limit ?? 10);
        if (!hits.length) return text("Nothing found in the brain for this query. Do not invent an answer — say so, and offer to save new knowledge.");
        const out = hits.map((h, i) =>
          `[${i + 1}] ${h.origin_kind === "okf_page" ? `page:${h.origin_path}` : `source:"${h.origin_title}"`}` +
          `${h.heading_path ? ` › ${h.heading_path}` : ""} (rev ${h.origin_revision_id.slice(0, 8)})\n${h.content.slice(0, 500)}`);
        return text(out.join("\n\n"));
      },
    );

    // ---------- canonical page ops ----------
    this.t(
      "read_pages",
      CALL_OPEN_BRAIN + "Read whole canonical pages (batch, max 20 paths). Special paths: 'index' " +
        "(generated page index) and 'log' (generated change history). Returns full markdown + " +
        "current revision id — pass that id as expected_revision_id when you edit the page.",
      { paths: z.array(z.string()).min(1).max(20) },
      async ({ paths }) => {
        const db = this.db();
        const out: string[] = [];
        for (const raw of paths) {
          const p = normalizePath(raw);
          if (!p) { out.push(`=== ${raw} ===\n(invalid path)`); continue; }
          if (p === "log") { out.push(`=== log (generated) ===\n${this.renderLog(await db.recentEvents())}`); continue; }
          if (p === "index" || p.endsWith("/index")) {
            out.push(`=== ${p} (generated) ===\n${await this.renderIndex(p === "index" ? undefined : p.slice(0, -"index".length))}`);
            continue;
          }
          const r = await db.readPage(p);
          if (!r) {
            const near = (await db.listPages()).filter((x) => x.path.includes(p.split("/").pop()!.slice(0, 4))).slice(0, 5);
            out.push(`=== ${p} ===\n(not found${near.length ? `; similar: ${near.map((n) => n.path).join(", ")}` : ""})`);
            continue;
          }
          out.push(`=== ${p} (rev ${r.rev.revision_number}, revision_id ${r.rev.id}) ===\n${r.rev.content_md}`);
        }
        return text(out.join("\n\n"));
      },
    );

    this.t(
      "write_page",
      CALL_OPEN_BRAIN + "Create or update ONE whole canonical page (OKF markdown: YAML frontmatter with " +
        "required `type:`, then body; link other pages as [Title](/path)). To UPDATE, first read_pages " +
        "it and pass expected_revision_id — a mismatch returns a conflict, never overwrites. " +
        "Every save creates a revision. Types: " + PAGE_TYPES.join(", ") + ".",
      {
        path: z.string().describe("e.g. concepts/rag, projects/brainos, system/user"),
        content_md: z.string().describe("The COMPLETE markdown file including frontmatter"),
        expected_revision_id: z.string().optional().describe("Required when updating an existing page"),
        change_reason: z.string().optional().describe("One line: why this change"),
      },
      async ({ path, content_md, expected_revision_id, change_reason }) => {
        if (!this.canWrite()) return text("This token is read-only.", true);
        const p = normalizePath(path);
        if (!p) return text(`Invalid path '${path}'. Use lowercase kebab-case segments like concepts/rag.`, true);
        if (p === "log" || p === "index" || p.endsWith("/index")) {
          return text(`'${p}' is generated by the server (from events/page metadata) and cannot be written.`, true);
        }
        const parsed = parsePage(content_md);
        if (parsed.error) return text(`Rejected: ${parsed.error}. Fix the YAML frontmatter and retry.`, true);
        const fm = parsed.frontmatter;
        const type = typeof fm.type === "string" ? fm.type : null;
        if (!type) {
          return text(`Rejected: OKF requires \`type:\` in frontmatter. Use one of: ${PAGE_TYPES.join(", ")}.\nExample:\n---\ntype: concept\ntitle: ...\ndescription: one line\n---`, true);
        }
        const title = typeof fm.title === "string" ? fm.title : (parsed.body.match(/^#\s+(.+)$/m)?.[1] ?? p.split("/").pop()!);
        const description = typeof fm.description === "string" ? fm.description : null;
        const tags = Array.isArray(fm.tags) ? fm.tags.map(String) : [];
        const links = extractLinks(parsed.body);
        const res = await this.db().writePage({
          path: p, kind: "concept", content_md, frontmatter: fm, type, title, description, tags,
          content_hash: await sha256(content_md), change_reason: change_reason ?? null,
          expected_revision_id: expected_revision_id ?? null, links,
        });
        if (res.conflict) {
          return text(`CONFLICT (${res.reason}): ${res.message}\nCurrent revision_id: ${res.current_revision_id}`, true);
        }
        await this.indexContent("okf_page", { id: res.page_id!, revision_id: res.revision_id!, path: p, title }, content_md);
        return text(
          `${res.event === "create" ? "Created" : "Updated"} '${p}' → revision ${res.revision_number} (id ${res.revision_id}). Indexed for search.` +
          (links.length ? `\nOutbound links: ${links.map((l) => l.target_path).join(", ")} — create/update targets that deserve a back-reference.` : ""),
        );
      },
    );

    this.t(
      "move_page",
      CALL_OPEN_BRAIN + "Rename/move a page to a new path. Inbound links are repaired automatically.",
      { from: z.string(), to: z.string() },
      async ({ from, to }) => {
        if (!this.canWrite()) return text("This token is read-only.", true);
        const db = this.db();
        const f = normalizePath(from), t2 = normalizePath(to);
        if (!f || !t2) return text("Invalid path.", true);
        const page = await db.getPage(f);
        if (!page) return text(`'${f}' not found.`, true);
        if (await db.getPage(t2)) return text(`'${t2}' already exists.`, true);
        await db.movePage(page, t2);
        return text(`Moved '${f}' → '${t2}'. Inbound links repaired.`);
      },
    );

    this.t(
      "delete_page",
      CALL_OPEN_BRAIN + "Soft-delete a page (revisions are kept; links to it are marked broken). Confirm with the user first.",
      { path: z.string() },
      async ({ path }) => {
        if (!this.canWrite()) return text("This token is read-only.", true);
        const p = normalizePath(path);
        const page = p ? await this.db().getPage(p) : null;
        if (!page) return text(`'${path}' not found.`, true);
        await this.db().softDeletePage(page);
        return text(`Deleted '${p}' (soft — history preserved).`);
      },
    );

    this.t(
      "backlinks",
      CALL_OPEN_BRAIN + "Which pages link TO this page. Use when updating or deleting a page.",
      { path: z.string() },
      async ({ path }) => {
        const p = normalizePath(path);
        const page = p ? await this.db().getPage(p) : null;
        if (!page) return text(`'${path}' not found.`, true);
        const back = await this.db().backlinks(page.id);
        return text(back.length ? back.map((b) => `- ${b.path}`).join("\n") : "No backlinks.");
      },
    );

    this.t(
      "history",
      CALL_OPEN_BRAIN + "Revision history of a page (who/when/why). Every save is a revision — nothing is lost.",
      { path: z.string() },
      async ({ path }) => {
        const p = normalizePath(path);
        const page = p ? await this.db().getPage(p) : null;
        if (!page) return text(`'${path}' not found.`, true);
        const revs = await this.db().history(page.id);
        return text(revs.map((r) => `rev ${r.revision_number} (${r.created_at.slice(0, 16)}) id ${r.id}${r.change_reason ? ` — ${r.change_reason}` : ""}`).join("\n"));
      },
    );

    // ---------- sources ----------
    this.t(
      "add_source",
      CALL_OPEN_BRAIN + "Save RAW material into the brain: a note, meeting transcript, article, document text. " +
        "It is chunked, embedded, and searchable via search_brain. Deduplicated by content. For CURATED " +
        "knowledge (a synthesis, a decision, a concept) use write_page instead. Never save secrets, " +
        "API keys, or passwords — refuse and tell the user why.",
      {
        content: z.string().describe("The full text to save"),
        title: z.string(),
        source_type: z.enum(["note", "meeting", "article", "document", "conversation"]).optional(),
      },
      async ({ content, title, source_type }) => {
        if (!this.canWrite()) return text("This token is read-only.", true);
        const db = this.db();
        const hash = await sha256(content.trim());
        const dup = await db.findSourceByHash(hash);
        if (dup) return text(`Already saved as "${dup.title}" — identical content, skipped.`);
        const description = content.trim().split("\n").find((l) => l.trim().length > 10)?.slice(0, 140) ?? null;
        const { sourceId, revisionId } = await db.insertSource({
          source_type: source_type ?? "note", title, description, content_hash: hash, extracted_text: content,
        });
        try {
          await this.indexContent("source_record", { id: sourceId, revision_id: revisionId, path: null, title }, content);
          await db.setSourceStatus(sourceId, "indexed");
        } catch (e) {
          await db.setSourceStatus(sourceId, "error", (e as Error).message);
          return text(`Saved but indexing failed: ${(e as Error).message}. Run reindex later.`, true);
        }
        return text(`Saved source "${title}" (${content.length} chars) — indexed and searchable.`);
      },
    );

    // ---------- structured data (two-step protocol: discover schema, then query) ----------
    this.t(
      "list_datasets",
      CALL_OPEN_BRAIN + "MANDATORY FIRST STEP for any tabular/numeric question: lists every structured " +
        "dataset with its REAL schema (columns, types, enums, examples). Never answer a data question " +
        "from memory — discover here, then query_dataset. If empty, say no tabular data exists.",
      {},
      async () => {
        const db = this.db();
        const sets = await db.listDatasets();
        if (!sets.length) return text("No datasets. Import one with import_dataset (CSV).");
        const out: string[] = [];
        for (const s of sets) {
          const cols = await db.datasetColumns(s.id);
          out.push(
            `dataset_id: ${s.id}\nname: ${s.name} (${s.row_count} rows)${s.description ? `\ndescription: ${s.description}` : ""}` +
            `\ncolumns:\n${cols.map((c) => `  - ${c.name} (${c.col_type}${c.description_source === "inferred" ? ", inferred" : ""})${c.enum_values?.length ? ` values: ${c.enum_values.join("|")}` : ""}${c.example_values?.length ? ` e.g. ${c.example_values.join(", ")}` : ""}`).join("\n")}`,
          );
        }
        return text(out.join("\n\n"));
      },
    );

    this.t(
      "describe_dataset",
      CALL_OPEN_BRAIN + "Full schema + a 3-row sample of one dataset. Use to ground yourself before querying — never describe a dataset you have not sampled.",
      { dataset_id: z.string() },
      async ({ dataset_id }) => {
        const db = this.db();
        const ds = await db.getDataset(dataset_id);
        if (!ds) return text("Dataset not found in this workspace.", true);
        const cols = await db.datasetColumns(dataset_id);
        const sample = (await db.datasetRows(dataset_id, 3)).slice(0, 3);
        return text(
          `${ds.name} — ${ds.row_count} rows${ds.description ? `\n${ds.description}` : ""}${ds.okf_page_path ? `\nwiki page: ${ds.okf_page_path}` : ""}\n\ncolumns:\n` +
          cols.map((c) => `- ${c.name} (${c.col_type}${c.description_source === "inferred" ? ", inferred" : ""})${c.description ? ` — ${c.description}` : ""}`).join("\n") +
          `\n\nsample rows:\n${sample.map((r) => JSON.stringify(r)).join("\n")}`,
        );
      },
    );

    this.t(
      "query_dataset",
      CALL_OPEN_BRAIN + "Run a structured query over one dataset. Zero tolerance for numeric hallucination: " +
        "compute here, never estimate. query_plan is JSON: {columns?, filters?: [{column,op,value}] " +
        "(op: eq|neq|gt|gte|lt|lte|contains), aggregate?: {fn: count|sum|avg|min|max, column?}, " +
        "group_by?, order_by?: {column, desc?}, limit? (max 200)}. Sample with just {limit: 3}. " +
        "Cite the dataset name and row count in your answer.",
      {
        dataset_id: z.string(),
        query_plan: z.object({
          columns: z.array(z.string()).optional(),
          filters: z.array(z.object({
            column: z.string(),
            op: z.enum(["eq", "neq", "gt", "gte", "lt", "lte", "contains"]),
            value: z.union([z.string(), z.number(), z.boolean()]),
          })).optional(),
          aggregate: z.object({ fn: z.enum(["count", "sum", "avg", "min", "max"]), column: z.string().optional() }).optional(),
          group_by: z.string().optional(),
          order_by: z.object({ column: z.string(), desc: z.boolean().optional() }).optional(),
          limit: z.number().int().min(1).max(200).optional(),
        }),
      },
      async ({ dataset_id, query_plan }) => {
        const db = this.db();
        const ds = await db.getDataset(dataset_id);
        if (!ds) return text("Dataset not found in this workspace.", true);
        const cols = await db.datasetColumns(dataset_id);
        const rows = await db.datasetRows(dataset_id);
        const { rows: result, note } = applyQueryPlan(rows, query_plan as QueryPlan, cols.map((c) => c.name));
        if (note) return text(note, true);
        return text(`${ds.name} (${ds.row_count} rows total) → ${result.length} result rows:\n${result.map((r) => JSON.stringify(r)).join("\n") || "(empty)"}`);
      },
    );

    this.t(
      "import_dataset",
      CALL_OPEN_BRAIN + "Import a CSV as a structured dataset (schema inferred deterministically: types, " +
        "enums, examples). Also creates a wiki page datasets/<name> documenting it. Column MEANINGS are " +
        "marked 'inferred' — confirm them with the user and update the wiki page. Max 5000 rows.",
      { name: z.string(), csv: z.string(), description: z.string().optional() },
      async ({ name, csv, description }) => {
        if (!this.canWrite()) return text("This token is read-only.", true);
        const db = this.db();
        const dsName = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
        if (!dsName) return text("Invalid dataset name.", true);
        if (await db.getDatasetByName(dsName)) return text(`Dataset '${dsName}' already exists. Pick another name or query the existing one.`, true);
        const grid = parseCsv(csv);
        if (grid.length < 2) return text("CSV needs a header row and at least one data row.", true);
        const [header, ...dataRows] = grid;
        if (dataRows.length > 5000) return text(`CSV has ${dataRows.length} rows — cap is 5000. Split it or ask us to raise the cap.`, true);
        const schema = inferSchema(header, dataRows);
        const rows = dataRows.map((r) => Object.fromEntries(schema.map((c, i) => [c.name, r[i] ?? ""])));
        const pagePath = `datasets/${dsName.replace(/_/g, "-")}`;
        const dsId = await db.insertDataset({
          name: dsName, description: description ?? null, okf_page_path: pagePath,
          columns: schema.map((c, i) => ({ name: c.name, col_type: c.col_type, enum_values: c.enum_values, example_values: c.example_values, ordinal: i })),
          rows,
        });
        // Dataset's OKF page: meaning, schema, permitted use — the knowledge ABOUT the data.
        const pageMd = `---\ntype: source-summary\ntitle: Dataset ${dsName}\ndescription: ${description ?? `Imported CSV, ${dataRows.length} rows`}\n---\n# Dataset: ${dsName}\n\n${description ?? ""}\n\n→ ${dataRows.length} rows, imported ${new Date().toISOString().slice(0, 10)}\n→ dataset_id: ${dsId}\n→ query with list_datasets → query_dataset\n\n## Columns (descriptions inferred — confirm with the user)\n\n${schema.map((c) => `- **${c.name}** (${c.col_type})${c.enum_values ? ` — values: ${c.enum_values.join(", ")}` : ""}${c.example_values.length ? ` — e.g. ${c.example_values.join(", ")}` : ""}`).join("\n")}\n`;
        const w = await db.writePage({
          path: pagePath, kind: "concept", content_md: pageMd, frontmatter: { type: "source-summary" },
          type: "source-summary", title: `Dataset ${dsName}`, description: description ?? null, tags: ["dataset"],
          content_hash: await sha256(pageMd), change_reason: "dataset import", expected_revision_id: null, links: [],
        });
        if (!w.conflict) await this.indexContent("okf_page", { id: w.page_id!, revision_id: w.revision_id!, path: pagePath, title: `Dataset ${dsName}` }, pageMd);
        return text(`Imported '${dsName}': ${dataRows.length} rows, ${schema.length} columns (dataset_id ${dsId}).\nWiki page: ${pagePath}\nColumn meanings are INFERRED — walk the user through them and update the wiki page with confirmed descriptions.`);
      },
    );

    // ---------- maintenance ----------
    this.t(
      "reindex",
      CALL_OPEN_BRAIN + "Rebuild search chunks for all pages (optionally under a prefix). Use if search seems stale.",
      { prefix: z.string().optional() },
      async ({ prefix }) => {
        if (!this.canWrite()) return text("This token is read-only.", true);
        const db = this.db();
        const pages = await db.listPages(prefix);
        let n = 0;
        for (const p of pages) {
          const r = await db.readPage(p.path);
          if (!r) continue;
          await this.indexContent("okf_page", { id: r.page.id, revision_id: r.rev.id, path: p.path, title: r.rev.title }, r.rev.content_md);
          n++;
        }
        return text(`Reindexed ${n} pages.`);
      },
    );
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/") {
      return new Response(
        "BrainOS v2 MCP is running.\n\nConnect in Claude: Settings → Connectors → Add custom connector →\n" +
          `paste ${url.origin}/mcp/<your-connector-token>\n`,
        { status: 200 },
      );
    }

    // Per-user auth: bearer header (preferred) or token-in-path (Claude connectors take URL only).
    const pathToken = url.pathname.match(/^\/mcp\/([^/]+)$/)?.[1];
    const bearer = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
    const token = bearer ?? pathToken;
    if (!token || !(url.pathname === "/mcp" || pathToken)) {
      return new Response("Unauthorized", { status: 401 });
    }
    const tokenHash = await sha256(token);
    const auth = await resolveToken(env, tokenHash);
    if (auth === "unavailable") return new Response("Auth backend unavailable, retry", { status: 503, headers: { "retry-after": "2" } });
    if (!auth) return new Response("Unauthorized", { status: 401 });

    // Immutable identity for this session — McpAgent exposes it as this.props.
    (ctx as ExecutionContext & { props: unknown }).props = auth;

    const req = pathToken
      ? new Request(new URL(`/mcp${url.search}`, url.origin), request)
      : request;
    return BrainOSv2.serve("/mcp").fetch(req, env, ctx);
  },
};

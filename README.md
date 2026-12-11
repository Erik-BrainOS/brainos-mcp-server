# BrainOS MCP

A multi-tenant **remote MCP server** that gives any LLM client (Claude, Claude Code, any MCP host) a persistent, versioned, searchable knowledge base per user.

It runs on **Cloudflare Workers** (Durable Objects per MCP session) with **Postgres on Supabase** as the only store: versioned markdown pages, hybrid search (HNSW vectors + full-text, fused with RRF), raw sources, and CSV datasets queried through a restricted JSON plan instead of SQL.

This repo is the public cut of a system I built for my own product. The original was deployed with five demo tenants, and its isolation probe ran 63/63 green against that deployment on 2026-07-11.

## What it does

An LLM connects with a per-user connector URL. On the first call of a session it gets the user's context (identity, preferences, timezone, active projects, recent changes), or an onboarding interview if the brain is new. From there it can:

- **Read and write knowledge pages**: whole markdown files with YAML frontmatter ([Open Knowledge Format](#open-knowledge-format-okf) style), every save a new revision, optimistic concurrency on edits.
- **Search everything**: hybrid semantic + keyword search across pages and raw sources, with citations back to page path and revision.
- **Save raw material**: notes, transcripts, articles; deduplicated by content hash, chunked and embedded.
- **Answer numeric questions without hallucinating**: CSV import with deterministic schema inference, then `list_datasets` → `query_dataset` with filters, aggregates and group-by computed server-side.

15 tools: `open_brain`, `list_pages`, `read_pages`, `write_page`, `move_page`, `delete_page`, `backlinks`, `history`, `search_brain`, `add_source`, `import_dataset`, `list_datasets`, `describe_dataset`, `query_dataset`, `reindex`.

## Architecture

```mermaid
flowchart LR
    LLM["LLM host<br/>(Claude, Claude Code, any MCP client)"]
    subgraph CF["Cloudflare Worker"]
        AUTH["fetch(): token → sha256 →<br/>connector_tokens lookup"]
        DO["McpAgent Durable Object<br/>(one per MCP session)<br/>15 tools + bootstrap backstop"]
        SDB["ScopedDb<br/>every query pinned to workspace_id"]
    end
    EMB["Embeddings API<br/>(gemini-embedding-001, 1536d)"]
    subgraph PG["Postgres (Supabase)"]
        CTRL["control plane<br/>workspaces, connector_tokens"]
        CANON["canonical plane<br/>okf_pages, okf_page_revisions,<br/>okf_links, knowledge_events"]
        DERIVED["derived plane<br/>search_chunks: halfvec(1536) HNSW<br/>+ tsvector GIN"]
        SRC["sources<br/>source_records, source_revisions"]
        DATA["structured plane<br/>datasets, dataset_columns, dataset_rows"]
        RPC["RPCs: okf_write_page (transactional),<br/>hybrid_search (RRF)"]
    end
    LLM -- "Streamable HTTP<br/>/mcp + Bearer or /mcp/&lt;token&gt;" --> AUTH
    AUTH -- "props = {workspaceId, scopes, tz}" --> DO
    DO --> SDB
    DO -- "on write / search" --> EMB
    AUTH --> CTRL
    SDB --> CANON & DERIVED & SRC & DATA & RPC
```

Source layout:

| Path | What |
|---|---|
| `src/index.ts` | Worker entry: auth in `fetch()`, MCP tool definitions, bootstrap payload, generated `index` / `log` pages |
| `src/db.ts` | `ScopedDb`, the tenant boundary. Every method applies the session's `workspace_id`. Token resolution. |
| `src/lib.ts` | Pure helpers: path normalisation, YAML frontmatter, link extraction, chunking, embeddings, CSV parsing, schema inference, query-plan evaluation |
| `supabase/migrations/` | The schema as applied to the deployed database, in order (one Supabase-platform-only grant omitted) |
| `test/` | Offline test suite (`npm test`) |
| `scripts/seed.mjs`, `scripts/probe-isolation.mjs` | Seed demo tenants; live end-to-end isolation probe |

## Key design decisions

**1. Canonical vs derived data.** Whole pages are the source of truth (`okf_pages` + immutable `okf_page_revisions`). Search chunks are derived and disposable: `reindex` rebuilds them from canonical pages at any time. The LLM is told the same thing: search results are discovery aids, read the whole page before relying on it.

**2. Writes are one transaction with optimistic concurrency.** `okf_write_page` (PL/pgSQL) locks the page row, checks `expected_revision_id`, inserts the revision, moves the pointer, rewrites outbound links, repairs inbound links that were broken, and appends an event. A stale write returns a structured conflict, never a silent overwrite. Two agents editing the same page is a normal case, not an edge case.

**3. Hybrid search in one SQL function.** `hybrid_search` takes the top 30 by `ts_rank_cd` and the top 30 by cosine distance on `halfvec(1536)` with HNSW, fuses them with reciprocal rank fusion (k = 50), and filters by workspace at every stage. `halfvec` halves index memory against `vector` with negligible recall loss at this size.

**4. No freehand SQL for the LLM.** Tabular questions go through a two-step protocol: `list_datasets` returns real schemas (types, enums, examples), then `query_dataset` takes a small JSON plan (`filters`, `aggregate`, `group_by`, `order_by`, `limit`). Columns are validated against the dataset's schema and the tenant predicate is added server-side. The model never writes SQL, so there is no injection surface and no way to name another tenant's table or row.

**5. Per-user tokens, stored hashed.** Tokens are 256-bit random strings; only their SHA-256 is stored. Auth runs in the Worker's `fetch()` before any session exists and passes an immutable `{workspaceId, scopes}` into the Durable Object as props. A DB error during auth returns 503 (retry), never 401, so a transient outage is not reported as a revoked token. Read-only tokens are supported via scopes.

**6. Bootstrap is enforced by the server, not just the prompt.** Instructions and tool descriptions tell the model to call `open_brain` first. If it doesn't, the first tool result of the session gets the context prepended anyway, so it holds even when a client ignores the instructions.

**7. Generated pages can't drift.** `index` and `log` are rendered from page metadata and the event table on read. They are reserved paths and cannot be written.

### Open Knowledge Format (OKF)

Pages are plain markdown with a required `type:` in YAML frontmatter (`concept`, `person`, `project`, `decision`, `source-summary`, `system`, `log`), addressed by lowercase paths like `concepts/rag`, and linked with ordinary markdown links (`[RAG](/concepts/rag)`); `[[wikilinks]]` are accepted on import. The point is portability: the knowledge is readable without this server.

## Deliberate debt

These are known and chosen, not missed:

1. **Service-role key behind `ScopedDb`.** RLS is enabled deny-all on every table, but the Worker uses the service role, so isolation is enforced in code (and tested, below), not by Postgres policies. Next step: per-request JWTs with `workspace_id` claims and real RLS policies, so a bug in `ScopedDb` cannot leak.
2. **Token in the URL path.** Claude's custom connectors accept only a URL, so `/mcp/<token>` is supported next to `Authorization: Bearer`. OAuth replaces this before any directory listing.
3. **`query_dataset` evaluates in the Worker** over at most 5,000 rows per dataset. Compile the plan to a parameterised SQL RPC when datasets grow.
4. **Indexing is synchronous.** A write embeds its chunks before returning (about 1 s). No lost jobs and the page is searchable on return; move to Queues if write latency matters.
5. **No rate limits or storage quotas yet.**
6. **No export/import bundle yet.** The format is portable but there is no one-click export.
7. **No reranker yet.** RRF only; a cross-encoder rerank step is the next retrieval improvement.

## Tests

### `npm test`: offline, no services needed

40 tests, under a second.

- **`test/isolation.test.ts`, tenant scoping.** Replaces the Supabase client with a recorder, calls **every** `ScopedDb` method, and asserts that each read, update and delete filters on `workspace_id = <session workspace>`, each insert writes only that workspace, and each RPC receives it. A coverage check fails if someone adds a `ScopedDb` method without adding it to the test. It also covers token resolution: unknown, revoked and expired tokens are rejected, and a DB error maps to `unavailable` instead of "bad token". (Sanity check: deleting a single `.eq("workspace_id", ...)` from `db.ts` turns this suite red.)
- **`test/lib.test.ts`, the pure logic.** Path traversal rejection, YAML parsing errors, link extraction, heading-aware chunking (including not splitting emoji surrogate pairs, which Postgres rejects as invalid JSON), RFC 4180 CSV, schema inference, and the query-plan evaluator (aggregates, group-by, unknown-column rejection, result cap).

### `npm run probe`: live, end-to-end

`scripts/probe-isolation.mjs` drives the real MCP protocol against a running Worker and database with five seeded tenants, each holding a unique canary phrase:

- a **5×5 search matrix**: every tenant searches for every canary; it must find its own and none of the other four's
- same-path reads across tenants (`concepts/canary` exists in all five)
- revision conflicts (missing and stale `expected_revision_id`)
- the bootstrap backstop (first call only)
- onboarding on an empty brain
- dataset isolation (tenant B cannot describe or query tenant A's dataset by id)
- token revocation takes effect immediately, and un-revoking restores access
- OKF conformance (generated index and log, reserved paths, required `type:`)
- a final assertion that each tenant holds exactly its own pages after all the negative tests

Last full run: **63/63 PASS** against the original deployment (2026-07-11), before this public cut. This repo's version reads its worker URL and secrets from `.dev.vars` instead of hard-coding them, and renames the empty test workspace to `fresh`; it has not been re-run in this exact form.

## Run it locally

The offline suite is verified from a fresh clone. The local Supabase flow below is the intended path but has not been run end to end from this repo yet.

Prerequisites: Node 20+, Docker, the [Supabase CLI](https://supabase.com/docs/guides/cli), and an [OpenRouter](https://openrouter.ai) key for embeddings.

```bash
npm install
npm test                      # offline suite

supabase start                # local Postgres + API; prints the API URL and service_role key
supabase db reset             # applies supabase/migrations in order

cp .dev.vars.example .dev.vars   # fill SUPABASE_URL, SUPABASE_SERVICE_KEY, OPENROUTER_API_KEY
npm run dev                   # wrangler dev on http://localhost:8787

npm run seed                  # in a second terminal: 5 demo tenants + 1 empty; tokens → TOKENS.md (gitignored)
npm run probe                 # end-to-end isolation probe
```

Connect a client to a seeded workspace:

```bash
claude mcp add brainos http://localhost:8787/mcp/<token-from-TOKENS.md> -t http
```

Deploy: `wrangler secret put` the three secrets, then `npm run deploy`. Set `WORKER_URL` to the deployed URL to run `seed` and `probe` against it.

## Stack

TypeScript · Cloudflare Workers + Durable Objects (`agents` McpAgent) · MCP TypeScript SDK (Streamable HTTP) · Supabase Postgres · pgvector `halfvec` + HNSW · Postgres full-text search · zod · Vitest

## License

MIT

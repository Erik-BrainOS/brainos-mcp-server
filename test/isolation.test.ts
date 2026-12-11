// Offline tenant-isolation test for the data layer.
//
// The worker uses the service-role key, which bypasses Postgres RLS, so ScopedDb is the
// tenant boundary. This test swaps the Supabase client for a recorder and calls EVERY
// ScopedDb method, then asserts that every read/update/delete is filtered by the
// session's workspace_id, every insert writes only that workspace_id, and every RPC
// receives it. A new method that forgets the filter fails here, and a new method that
// is not added to CALLS below fails the coverage check.
import { describe, it, expect, vi, beforeEach } from "vitest";

type Op = { table?: string; rpc?: string; verb: string; args: unknown; filters: [string, string, unknown][] };
const ops: Op[] = [];

function builder(op: Op) {
  const single = { id: "row-id", current_revision_id: "rev-id", path: "p", title: "t" };
  let one = false;
  const b: Record<string, unknown> = {};
  const chain = (name: string) => (...a: unknown[]) => {
    if (["select", "insert", "update", "delete", "upsert"].includes(name) && op.verb === "?") {
      op.verb = name;
      op.args = a[0];
    }
    if (["eq", "is", "like", "neq", "in"].includes(name)) op.filters.push([name, a[0] as string, a[1]]);
    if (name === "single" || name === "maybeSingle") one = true;
    return b;
  };
  for (const m of ["select", "insert", "update", "delete", "upsert", "eq", "is", "like", "neq", "in", "order", "limit", "range", "single", "maybeSingle"]) b[m] = chain(m);
  b.then = (res: (v: unknown) => void) => res({ data: one ? single : [], error: null });
  return b;
}

const fakeClient = {
  from(table: string) {
    const op: Op = { table, verb: "?", args: undefined, filters: [] };
    ops.push(op);
    return builder(op);
  },
  rpc(name: string, args: unknown) {
    ops.push({ rpc: name, verb: "rpc", args, filters: [] });
    return Promise.resolve({ data: { conflict: false }, error: null });
  },
};

vi.mock("@supabase/supabase-js", () => ({ createClient: () => fakeClient }));
const { ScopedDb, resolveToken } = await import("../src/db");

const WS = "11111111-1111-1111-1111-111111111111";
const env = { SUPABASE_URL: "http://fake", SUPABASE_SERVICE_KEY: "fake", OPENROUTER_API_KEY: "fake" } as never;
const page = { id: "page-id", path: "concepts/x", kind: "concept", current_revision_id: "rev-id", updated_at: "" };

// One call per public ScopedDb method.
const CALLS: Record<string, (db: InstanceType<typeof ScopedDb>) => Promise<unknown>> = {
  getPage: (db) => db.getPage("concepts/x"),
  readPage: (db) => db.readPage("concepts/x"),
  listPages: (db) => db.listPages("concepts/"),
  writePage: (db) => db.writePage({ path: "p", kind: "concept", content_md: "x", frontmatter: {}, type: "concept", title: null, description: null, tags: [], content_hash: "h", change_reason: null, expected_revision_id: null, links: [] }),
  movePage: (db) => db.movePage(page, "concepts/y"),
  softDeletePage: (db) => db.softDeletePage(page),
  backlinks: (db) => db.backlinks("page-id"),
  history: (db) => db.history("page-id"),
  event: (db) => db.event("create", {}),
  recentEvents: (db) => db.recentEvents(),
  hybridSearch: (db) => db.hybridSearch("q", [0.1], 5),
  replaceChunks: (db) => db.replaceChunks({ kind: "okf_page", id: "o", revision_id: "r", path: "p", title: null }, [{ content: "c", heading_path: "", content_hash: "h", embedding: [0.1] }]),
  findSourceByHash: (db) => db.findSourceByHash("h"),
  insertSource: (db) => db.insertSource({ source_type: "note", title: "t", description: null, content_hash: "h", extracted_text: "x" }),
  setSourceStatus: (db) => db.setSourceStatus("s", "indexed"),
  listDatasets: (db) => db.listDatasets(),
  getDataset: (db) => db.getDataset("d"),
  getDatasetByName: (db) => db.getDatasetByName("d"),
  datasetColumns: (db) => db.datasetColumns("d"),
  insertDataset: (db) => db.insertDataset({ name: "d", description: null, okf_page_path: null, columns: [{ name: "a", col_type: "text", enum_values: null, example_values: [], ordinal: 0 }], rows: [{ a: "1" }] }),
  datasetRows: (db) => db.datasetRows("d"),
};

beforeEach(() => { ops.length = 0; });

describe("ScopedDb tenant scoping", () => {
  it("covers every public method", () => {
    const methods = Object.getOwnPropertyNames(ScopedDb.prototype).filter((m) => m !== "constructor");
    expect(methods.sort()).toEqual(Object.keys(CALLS).sort());
  });

  for (const [name, call] of Object.entries(CALLS)) {
    it(`${name} touches only the session's workspace`, async () => {
      await call(new ScopedDb(env, WS));
      expect(ops.length).toBeGreaterThan(0);
      for (const op of ops) {
        const where = `${name} → ${op.rpc ?? op.table}.${op.verb}`;
        if (op.rpc) {
          expect((op.args as { p_workspace_id: string }).p_workspace_id, where).toBe(WS);
        } else if (op.verb === "insert") {
          const rows = Array.isArray(op.args) ? op.args : [op.args];
          for (const r of rows) expect((r as { workspace_id: string }).workspace_id, where).toBe(WS);
        } else {
          expect(op.filters, where).toContainEqual(["eq", "workspace_id", WS]);
        }
      }
    });
  }

  it("two sessions never share a workspace filter", async () => {
    const B = "22222222-2222-2222-2222-222222222222";
    await new ScopedDb(env, B).listPages();
    expect(JSON.stringify(ops)).not.toContain(WS);
  });
});

describe("resolveToken", () => {
  const withRow = (row: unknown, error: unknown = null) => {
    fakeClient.from = (() => {
      const b: Record<string, unknown> = {};
      for (const m of ["select", "eq", "update"]) b[m] = () => b;
      b.maybeSingle = () => Promise.resolve({ data: row, error });
      b.then = (res: (v: unknown) => void) => res({ data: null, error: null });
      return b;
    }) as never;
  };
  const base = { id: "t", workspace_id: WS, scopes: ["knowledge:read"], expires_at: null, revoked_at: null, workspaces: { name: "demo", timezone: "UTC", locale: "en" } };

  it("maps a live token to its workspace", async () => {
    withRow(base);
    expect(await resolveToken(env, "h")).toMatchObject({ workspaceId: WS, wsName: "demo", scopes: ["knowledge:read"] });
  });
  it("rejects unknown, revoked and expired tokens", async () => {
    withRow(null);
    expect(await resolveToken(env, "h")).toBeNull();
    withRow({ ...base, revoked_at: "2026-01-01T00:00:00Z" });
    expect(await resolveToken(env, "h")).toBeNull();
    withRow({ ...base, expires_at: "2000-01-01T00:00:00Z" });
    expect(await resolveToken(env, "h")).toBeNull();
  });
  it("reports a DB error as 'unavailable', not as a bad token", async () => {
    withRow(null, { message: "timeout" });
    expect(await resolveToken(env, "h")).toBe("unavailable");
  });
});

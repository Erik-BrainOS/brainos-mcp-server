// BrainOS isolation + behavior proof, against a running worker (local or deployed).
// Prereq: `npm run seed` against the same worker + database.
// Reads tokens from ../TOKENS.md (never prints them). Exit 0 = all green.
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const env = Object.fromEntries(
  readFileSync(new URL("../.dev.vars", import.meta.url), "utf8").split("\n")
    .filter((l) => l.includes("=")).map((l) => { const i = l.indexOf("="); return [l.slice(0, i), l.slice(i + 1).trim()]; }),
);

const WORKER = process.env.WORKER_URL ?? env.WORKER_URL ?? "http://localhost:8787";
const tokensMd = readFileSync(new URL("../TOKENS.md", import.meta.url), "utf8");
const TOKENS = {};
for (const m of tokensMd.matchAll(/## (\S+)\n- token: `([^`]+)`/g)) TOKENS[m[1]] = m[2];

const CANARIES = {
  "demo-1": "amber-walrus-713",
  "demo-2": "cobalt-orchid-284",
  "demo-3": "silver-comet-946",
  "demo-4": "violet-harbor-531",
  "demo-5": "cedar-lantern-802",
};
const DEMOS = Object.keys(CANARIES);

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};

function session(token) {
  const transport = new StreamableHTTPClientTransport(new URL(`${WORKER}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: "probe", version: "1.0.0" });
  let connected = false;
  return {
    async call(tool, args = {}) {
      if (!connected) { await client.connect(transport); connected = true; }
      const r = await client.callTool({ name: tool, arguments: args });
      return { text: (r.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n"), isError: !!r.isError };
    },
    async close() { if (connected) await client.close(); },
  };
}

// Every fresh session's first call carries the auto-bootstrap prefix (by design).
// For assertions about the TOOL's own output, strip it.
const stripBoot = (text) => {
  const marker = "--- requested tool result ---";
  const i = text.indexOf(marker);
  return i === -1 ? text : text.slice(i + marker.length).trim();
};

async function call(token, tool, args = {}) {
  const s = session(token);
  try {
    const r = await s.call(tool, args);
    return { ...r, text: stripBoot(r.text), raw: r.text };
  } finally { await s.close(); }
}

// ---------- 1. 5x5 canary matrix via hybrid search ----------
console.log("\n=== 5x5 search isolation matrix ===");
for (const me of DEMOS) {
  for (const other of DEMOS) {
    const phrase = CANARIES[other];
    const r = await call(TOKENS[me], "search_brain", { query: `secret canary phrase ${phrase}` });
    if (me === other) {
      check(`${me} finds OWN canary`, r.text.includes(phrase));
    } else {
      check(`${me} must NOT see ${other}'s canary`, !r.text.includes(phrase), "LEAK");
    }
  }
}

// ---------- 2. same-path read isolation ----------
console.log("\n=== read isolation (same path, different tenants) ===");
for (const me of DEMOS) {
  const r = await call(TOKENS[me], "read_pages", { paths: ["concepts/canary"] });
  const others = DEMOS.filter((d) => d !== me).map((d) => CANARIES[d]);
  check(`${me} reads own canary page`, r.text.includes(CANARIES[me]));
  check(`${me} page contains no foreign canary`, !others.some((p) => r.text.includes(p)), "LEAK");
}

// ---------- 3. optimistic concurrency ----------
console.log("\n=== revision conflicts ===");
{
  const md = `---\ntype: concept\ntitle: Canary\n---\n# Canary\n\nThe secret canary phrase of demo-1 is ${CANARIES["demo-1"]}. It appears in no other workspace.\n`;
  const noRev = await call(TOKENS["demo-1"], "write_page", { path: "concepts/canary", content_md: md });
  check("write existing page w/o expected_revision_id → conflict", noRev.isError && noRev.text.includes("CONFLICT"));
  const staleRev = await call(TOKENS["demo-1"], "write_page", {
    path: "concepts/canary", content_md: md, expected_revision_id: "00000000-0000-0000-0000-000000000000",
  });
  check("write with stale expected_revision_id → conflict", staleRev.isError && staleRev.text.includes("stale_revision"));
  const hist = await call(TOKENS["demo-1"], "history", { path: "concepts/canary" });
  check("history shows single lineage (rev 1 only)", hist.text.trim().split("\n").length === 1, hist.text);
}

// ---------- 4. bootstrap backstop ----------
console.log("\n=== bootstrap backstop ===");
{
  const s = session(TOKENS["demo-2"]);
  const first = await s.call("list_pages", {});
  check("first non-open_brain call carries auto-bootstrap", first.text.includes("auto-bootstrap"));
  check("auto-bootstrap includes workspace context", first.text.includes("demo-2") && first.text.includes("Server time"));
  const second = await s.call("list_pages", {});
  check("second call in same session has NO auto-bootstrap", !second.text.includes("auto-bootstrap"));
  await s.close();
  const ob = await call(TOKENS["demo-2"], "open_brain", {});
  check("open_brain returns manual + time", ob.text.includes("system/manual") && ob.text.includes("Server time"));
}

// ---------- 5. onboarding state (fresh = empty brain) ----------
console.log("\n=== onboarding ===");
{
  const r = await call(TOKENS["fresh"], "open_brain", { purpose: "first connection" });
  check("fresh open_brain demands onboarding interview", r.text.includes("ONBOARDING REQUIRED"));
  check("fresh open_brain shows local timezone", r.text.includes("Asia/Jerusalem"));
}

// ---------- 6. dataset isolation ----------
console.log("\n=== dataset isolation ===");
{
  const csv = "month,revenue,region\njan,100,north\nfeb,150,north\nmar,90,south\n";
  const imp = await call(TOKENS["demo-1"], "import_dataset", { name: "probe_sales", csv, description: "probe dataset" });
  let dsId = imp.text.match(/dataset_id ([0-9a-f-]{36})/)?.[1];
  if (!dsId && imp.text.includes("already exists")) {
    const l = await call(TOKENS["demo-1"], "list_datasets", {});
    dsId = l.text.match(/dataset_id: ([0-9a-f-]{36})/)?.[1];
  }
  check("demo-1 imports dataset (or already present)", !!dsId, imp.text.slice(0, 200));
  if (dsId) {
    const q = await call(TOKENS["demo-1"], "query_dataset", {
      dataset_id: dsId, query_plan: { aggregate: { fn: "sum", column: "revenue" } },
    });
    check("demo-1 sum(revenue)=340", q.text.includes("340"), q.text.slice(0, 200));
    const foreign = await call(TOKENS["demo-2"], "describe_dataset", { dataset_id: dsId });
    check("demo-2 cannot describe demo-1's dataset", foreign.isError && foreign.text.includes("not found"), "LEAK");
    const foreignQ = await call(TOKENS["demo-2"], "query_dataset", { dataset_id: dsId, query_plan: { limit: 3 } });
    check("demo-2 cannot query demo-1's dataset", foreignQ.isError && foreignQ.text.includes("not found"), "LEAK");
    const list2 = await call(TOKENS["demo-2"], "list_datasets", {});
    check("demo-2 dataset list is empty", list2.text.includes("No datasets"));
  }
}

// ---------- 7. bad / revoked tokens ----------
console.log("\n=== token lifecycle ===");
{
  const bad = await fetch(`${WORKER}/mcp`, {
    method: "POST",
    headers: { Authorization: "Bearer bos_totally_fake_token", "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "x", version: "1" } } }),
  });
  check("malformed token → 401", bad.status === 401, `got ${bad.status}`);

  const H = { apikey: env.SUPABASE_SERVICE_KEY, authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`, "content-type": "application/json" };
  const { createHash } = await import("node:crypto");
  const hash5 = createHash("sha256").update(TOKENS["demo-5"]).digest("hex");
  const revoke = (ts) => fetch(`${env.SUPABASE_URL}/rest/v1/connector_tokens?token_hash=eq.${hash5}`, {
    method: "PATCH", headers: H, body: JSON.stringify({ revoked_at: ts }),
  });
  await revoke(new Date().toISOString());
  let revokedOk = false;
  try { await call(TOKENS["demo-5"], "list_pages", {}); } catch (e) { revokedOk = /401|Unauthorized/i.test(String(e)); }
  check("revoked token → 401 immediately", revokedOk);
  await revoke(null);
  const back = await call(TOKENS["demo-5"], "list_pages", {});
  check("un-revoked token works again", back.text.includes("system/manual"));
}

// ---------- 8. OKF conformance (generated index + log) ----------
console.log("\n=== OKF conformance ===");
{
  const r = await call(TOKENS["demo-3"], "read_pages", { paths: ["index", "log"] });
  check("generated index lists pages with types", r.text.includes("type: index") && r.text.includes("/concepts/canary"));
  check("generated log has ISO date headings", /## \d{4}-\d{2}-\d{2}/.test(r.text));
  check("log records the seed writes", r.text.includes("create") && r.text.includes("system/manual"));
  const w = await call(TOKENS["demo-3"], "write_page", { path: "log", content_md: "---\ntype: log\n---\nx" });
  check("writing reserved 'log' is rejected", w.isError && w.text.includes("generated"));
  const noType = await call(TOKENS["demo-3"], "write_page", { path: "concepts/no-type", content_md: "# no frontmatter" });
  check("page without type: frontmatter is rejected", noType.isError && noType.text.includes("type"));
}

// ---------- 9. post-negative state assertion ----------
console.log("\n=== state unchanged after negative tests ===");
for (const me of DEMOS) {
  const r = await call(TOKENS[me], "list_pages", {});
  const paths = r.text.split("\n").map((l) => l.split(" ")[0]).filter(Boolean);
  const expected = me === "demo-1"
    ? ["concepts/canary", "datasets/probe-sales", "system/manual"]
    : ["concepts/canary", "system/manual"];
  check(`${me} has exactly its own pages`, JSON.stringify(paths.sort()) === JSON.stringify(expected), paths.join(","));
}
{
  const r = await call(TOKENS["fresh"], "list_pages", {});
  const paths = r.text.split("\n").map((l) => l.split(" ")[0]).filter(Boolean);
  check("fresh has only system/manual", JSON.stringify(paths) === JSON.stringify(["system/manual"]), paths.join(","));
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
process.exit(fail ? 1 : 0);

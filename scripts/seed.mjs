// Seed: 5 demo workspaces with canary phrases + one empty "fresh" workspace.
// Tokens minted here, hashes stored in DB, full tokens written ONCE to ../TOKENS.md (gitignored).
// Content is written THROUGH the deployed MCP (real write_page + indexing path).
// Re-runnable: skips workspaces that already exist.
import { readFileSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
import { randomBytes, createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const env = Object.fromEntries(
  readFileSync(new URL("../.dev.vars", import.meta.url), "utf8").split("\n")
    .filter((l) => l.includes("=")).map((l) => { const i = l.indexOf("="); return [l.slice(0, i), l.slice(i + 1).trim()]; }),
);
const WORKER = process.env.WORKER_URL ?? env.WORKER_URL ?? "http://localhost:8787";
const SB = env.SUPABASE_URL;
const H = { apikey: env.SUPABASE_SERVICE_KEY, authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`, "content-type": "application/json" };

const sha256 = (t) => createHash("sha256").update(t).digest("hex");

async function rest(path, opts = {}) {
  const res = await fetch(`${SB}/rest/v1/${path}`, { ...opts, headers: { ...H, prefer: "return=representation", ...(opts.headers ?? {}) } });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

async function mcpCall(token, tool, args, tries = 3) {
  for (let i = 0; ; i++) {
    try {
      const transport = new StreamableHTTPClientTransport(new URL(`${WORKER}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      });
      const client = new Client({ name: "seed", version: "1.0.0" });
      await client.connect(transport);
      const r = await client.callTool({ name: tool, arguments: args });
      await client.close();
      const out = (r.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
      if (r.isError) throw new Error(`${tool}: ${out.slice(0, 300)}`);
      return out;
    } catch (e) {
      if (i >= tries - 1) throw e;
      await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    }
  }
}

const MANUAL = `---
type: system
title: Workspace manual
description: How to use this BrainOS workspace — read at session start via open_brain
---
# Workspace manual

This is the user's persistent brain: whole, linked knowledge pages (canonical) + raw sources (searchable) + structured datasets (queryable). It follows the Open Knowledge Format: every page is one markdown file with \`type:\` frontmatter.

## The loop
1. Session start → open_brain (identity, time, projects, this manual).
2. Before claims about the user's world → search_brain, then read_pages the whole page. Cite paths + revisions.
3. Editing → read_pages first, pass expected_revision_id to write_page. Conflicts mean someone else wrote — merge, retry.
4. New durable knowledge → propose it: write_page (curated) or add_source (raw). Ask before saving.
5. Numbers → list_datasets FIRST, then query_dataset. Never estimate what can be computed.

## Page types
concept · person · project · decision · source-summary · system · log

## Paths (virtual folders)
system/ (user, collaboration-profile, manual) · concepts/ · people/ · projects/ · decisions/ · memory/ · datasets/

## Rules
→ Link pages as [Title](/path). Update both directions.
→ index and log are generated — never write them.
→ Contradiction found: note it inline, do not silently overwrite.
→ Never store secrets, keys, or passwords.
`;

const CANARIES = {
  "demo-1": "amber-walrus-713",
  "demo-2": "cobalt-orchid-284",
  "demo-3": "silver-comet-946",
  "demo-4": "violet-harbor-531",
  "demo-5": "cedar-lantern-802",
};

const plan = [
  ...Object.keys(CANARIES).map((name) => ({ name, timezone: "UTC", locale: "en", email: null })),
  { name: "fresh", timezone: "Asia/Jerusalem", locale: "en", email: null }, // empty brain: exercises onboarding
];

const tokens = {}; // name -> full token (written to TOKENS.md only)

for (const w of plan) {
  const existing = await rest(`workspaces?name=eq.${w.name}&select=id`);
  if (existing.length) { console.log(`SKIP ${w.name} (exists)`); continue; }
  const [ws] = await rest("workspaces", {
    method: "POST",
    body: JSON.stringify([{ name: w.name, timezone: w.timezone, locale: w.locale, owner_email: w.email }]),
  });
  const token = "bos_" + randomBytes(32).toString("base64url");
  tokens[w.name] = token;
  await rest("connector_tokens", {
    method: "POST",
    body: JSON.stringify([{ workspace_id: ws.id, token_hash: sha256(token), label: `${w.name} seed token` }]),
  });
  // persist the token BEFORE any content writes — a mid-run crash must not orphan a workspace
  const tokensFile = new URL("../TOKENS.md", import.meta.url);
  if (!existsSync(tokensFile)) writeFileSync(tokensFile, "# BrainOS connector tokens (NEVER commit; gitignored)\n");
  appendFileSync(tokensFile, `\n## ${w.name}\n- token: \`${token}\`\n- connector URL: ${WORKER}/mcp/${token}\n`);
  console.log(`CREATED workspace ${w.name} (${ws.id}) — token appended to TOKENS.md`);

  // content through the real MCP path
  await mcpCall(token, "write_page", { path: "system/manual", content_md: MANUAL, change_reason: "seed" });
  console.log(`  wrote system/manual`);
  if (CANARIES[w.name]) {
    const phrase = CANARIES[w.name];
    await mcpCall(token, "write_page", {
      path: "concepts/canary",
      content_md: `---\ntype: concept\ntitle: Canary\ndescription: isolation canary for ${w.name}\n---\n# Canary\n\nThe secret canary phrase of ${w.name} is ${phrase}. It appears in no other workspace.\n`,
      change_reason: "seed canary",
    });
    console.log(`  wrote concepts/canary`);
  }
}

console.log(`DONE — ${Object.keys(tokens).length} new workspaces; tokens in TOKENS.md (never printed here).`);

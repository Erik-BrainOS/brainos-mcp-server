// Shared helpers: parsing, chunking, embedding, CSV, query plans.
// No workspace logic here — everything tenant-scoped lives in db.ts.
import YAML from "yaml";
import { marked, type Token } from "marked";

export interface Env {
  MCP_OBJECT: DurableObjectNamespace;
  SUPABASE_URL: string;
  SUPABASE_SERVICE_KEY: string;
  OPENROUTER_API_KEY: string;
}

// v2 embeds at 1536 (halfvec + HNSW from day one). Model must match query+doc.
const EMBED_MODEL = "google/gemini-embedding-001";
export const EMBED_DIMS = 1536;

export async function embedBatch(env: Env, texts: string[]): Promise<number[][]> {
  if (!texts.length) return [];
  const out: number[][] = new Array(texts.length);
  for (let i = 0; i < texts.length; i += 48) {
    const slice = texts.slice(i, i + 48);
    const res = await fetch("https://openrouter.ai/api/v1/embeddings", {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: EMBED_MODEL, input: slice, dimensions: EMBED_DIMS }),
    });
    if (!res.ok) throw new Error(`embed failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
    const json = (await res.json()) as { data: { index: number; embedding: number[] }[] };
    for (const d of json.data) out[i + d.index] = d.embedding;
  }
  if (out.some((e) => !e)) throw new Error("missing embedding in batch response");
  return out;
}

export async function sha256(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// --- paths ---
// OKF path = concept id without .md: "concepts/rag", "system/user", "memory/2026/07/11".
const OKF_PATH = /^[a-z0-9][a-z0-9_\-/.]*$/;
export function normalizePath(p: string): string | null {
  const clean = p
    .trim()
    .toLowerCase()
    .replace(/\.md$/i, "")
    .replace(/^\/+|\/+$/g, "")
    .replace(/\s+/g, "-");
  if (!clean || clean.includes("..") || clean.includes("//") || !OKF_PATH.test(clean)) return null;
  return clean;
}

// --- frontmatter (real YAML parser — v1's regex parser could not round-trip real YAML) ---
export interface ParsedPage {
  frontmatter: Record<string, unknown>;
  body: string;
  error?: string;
}
export function parsePage(md: string): ParsedPage {
  const m = md.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { frontmatter: {}, body: md };
  try {
    const fm = YAML.parse(m[1]);
    if (fm !== null && typeof fm !== "object") return { frontmatter: {}, body: md, error: "frontmatter is not a YAML mapping" };
    return { frontmatter: (fm ?? {}) as Record<string, unknown>, body: md.slice(m[0].length) };
  } catch (e) {
    return { frontmatter: {}, body: md, error: `invalid YAML frontmatter: ${(e as Error).message}` };
  }
}

// --- link extraction (markdown AST via marked lexer, plus [[wikilinks]] on import) ---
export interface PageLink {
  target_path: string;
  is_external: boolean;
}
export function extractLinks(body: string): PageLink[] {
  const links: PageLink[] = [];
  const seen = new Set<string>();
  const push = (href: string) => {
    if (/^(https?:|mailto:|#)/i.test(href)) return; // external / anchor
    const norm = normalizePath(href.split("#")[0]);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      links.push({ target_path: norm, is_external: false });
    }
  };
  const walk = (tokens: Token[]) => {
    for (const t of tokens) {
      if (t.type === "link") push((t as { href: string }).href);
      const kids = (t as { tokens?: Token[] }).tokens;
      if (kids) walk(kids);
      const items = (t as { items?: { tokens?: Token[] }[] }).items;
      if (items) for (const it of items) if (it.tokens) walk(it.tokens);
    }
  };
  walk(marked.lexer(body));
  // Obsidian-style wikilinks accepted on import, normalized to paths.
  for (const m of body.matchAll(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g)) push(m[1]);
  return links;
}

// --- chunking: by headings, long sections fall back to 1500/200 char windows ---
const CHUNK_SIZE = 1500;
const CHUNK_OVERLAP = 200;
// slice() can split an emoji's surrogate pair; a lone surrogate is invalid JSON for Postgres.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

export interface Chunk {
  content: string;
  heading_path: string;
}
export function chunkMarkdown(md: string): Chunk[] {
  const lines = md.split("\n");
  const sections: { heading: string[]; text: string[] }[] = [{ heading: [], text: [] }];
  const stack: string[] = [];
  for (const line of lines) {
    const h = line.match(/^(#{1,3})\s+(.*)$/);
    if (h) {
      const depth = h[1].length;
      stack.length = depth - 1;
      stack[depth - 1] = h[2].trim();
      sections.push({ heading: [...stack.filter(Boolean)], text: [line] });
    } else {
      sections[sections.length - 1].text.push(line);
    }
  }
  const chunks: Chunk[] = [];
  for (const s of sections) {
    const text = s.text.join("\n").trim();
    if (!text) continue;
    const heading_path = s.heading.join(" > ");
    if (text.length <= CHUNK_SIZE) {
      chunks.push({ content: text.replace(LONE_SURROGATE, ""), heading_path });
    } else {
      for (let i = 0; i < text.length; i += CHUNK_SIZE - CHUNK_OVERLAP) {
        chunks.push({ content: text.slice(i, i + CHUNK_SIZE).replace(LONE_SURROGATE, ""), heading_path });
      }
    }
  }
  return chunks;
}

// --- CSV (RFC 4180: quoted fields, embedded commas/newlines/quotes) ---
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const src = text.replace(/^﻿/, "");
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows;
}

// --- dataset schema inference (deterministic; no LLM — meaning stays 'inferred') ---
export interface InferredColumn {
  name: string;
  col_type: "text" | "number" | "bool" | "date";
  enum_values: string[] | null;
  example_values: string[];
}
export function inferSchema(header: string[], rows: string[][]): InferredColumn[] {
  return header.map((name, i) => {
    const values = rows.map((r) => (r[i] ?? "").trim()).filter((v) => v !== "");
    const distinct = [...new Set(values)];
    let col_type: InferredColumn["col_type"] = "text";
    if (values.length && values.every((v) => /^-?[\d,]+(\.\d+)?%?$/.test(v))) col_type = "number";
    else if (values.length && values.every((v) => /^(true|false|yes|no)$/i.test(v))) col_type = "bool";
    else if (values.length && values.every((v) => !isNaN(Date.parse(v)) && /\d{4}|\d{1,2}[/.-]\d{1,2}/.test(v))) col_type = "date";
    const isEnum = col_type === "text" && rows.length >= 10 && distinct.length > 0 && distinct.length <= 10;
    return {
      name: name.trim() || `column_${i + 1}`,
      col_type,
      enum_values: isEnum ? distinct : null,
      example_values: distinct.slice(0, 3),
    };
  });
}

// --- query plan: the restricted surface that replaces freehand SQL ---
// Evaluated in the worker over tenant-fetched rows.
// Trade-off: in-memory evaluation, fine to ~5k rows/dataset; compile to SQL RPC if datasets grow.
export interface QueryPlan {
  columns?: string[];
  filters?: { column: string; op: "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "contains"; value: string | number | boolean }[];
  aggregate?: { fn: "count" | "sum" | "avg" | "min" | "max"; column?: string };
  group_by?: string;
  order_by?: { column: string; desc?: boolean };
  limit?: number;
}

type Row = Record<string, unknown>;
const num = (v: unknown): number => {
  const n = typeof v === "number" ? v : parseFloat(String(v).replace(/[,%]/g, ""));
  return isNaN(n) ? 0 : n;
};

export function applyQueryPlan(rows: Row[], plan: QueryPlan, validColumns: string[]): { rows: Row[]; note?: string } {
  const valid = new Set(validColumns);
  for (const c of [...(plan.columns ?? []), plan.group_by, plan.order_by?.column, plan.aggregate?.column, ...(plan.filters ?? []).map((f) => f.column)]) {
    if (c && !valid.has(c)) return { rows: [], note: `Unknown column '${c}'. Valid columns: ${validColumns.join(", ")}` };
  }
  let out = rows;
  for (const f of plan.filters ?? []) {
    out = out.filter((r) => {
      const v = r[f.column];
      switch (f.op) {
        case "eq": return String(v).toLowerCase() === String(f.value).toLowerCase();
        case "neq": return String(v).toLowerCase() !== String(f.value).toLowerCase();
        case "gt": return num(v) > num(f.value);
        case "gte": return num(v) >= num(f.value);
        case "lt": return num(v) < num(f.value);
        case "lte": return num(v) <= num(f.value);
        case "contains": return String(v).toLowerCase().includes(String(f.value).toLowerCase());
      }
    });
  }
  if (plan.aggregate) {
    const agg = plan.aggregate;
    const compute = (group: Row[]): unknown => {
      if (agg.fn === "count") return group.length;
      const vals = group.map((r) => num(r[agg.column!]));
      if (!agg.column) return null;
      switch (agg.fn) {
        case "sum": return vals.reduce((a, b) => a + b, 0);
        case "avg": return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
        case "min": return vals.length ? Math.min(...vals) : null;
        case "max": return vals.length ? Math.max(...vals) : null;
      }
    };
    if (plan.group_by) {
      const groups = new Map<string, Row[]>();
      for (const r of out) {
        const k = String(r[plan.group_by]);
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k)!.push(r);
      }
      out = [...groups.entries()].map(([k, g]) => ({ [plan.group_by!]: k, [`${agg.fn}${agg.column ? `_${agg.column}` : ""}`]: compute(g) }));
    } else {
      out = [{ [`${agg.fn}${agg.column ? `_${agg.column}` : ""}`]: compute(out) }];
    }
  } else if (plan.columns?.length) {
    out = out.map((r) => Object.fromEntries(plan.columns!.map((c) => [c, r[c]])));
  }
  if (plan.order_by) {
    const { column, desc } = plan.order_by;
    out = [...out].sort((a, b) => {
      const av = a[column], bv = b[column];
      const cmp = typeof av === "number" && typeof bv === "number" ? av - bv : String(av).localeCompare(String(bv));
      return desc ? -cmp : cmp;
    });
  }
  return { rows: out.slice(0, Math.min(plan.limit ?? 50, 200)) };
}

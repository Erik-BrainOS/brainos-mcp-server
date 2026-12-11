import { describe, it, expect } from "vitest";
import {
  normalizePath, parsePage, extractLinks, chunkMarkdown, parseCsv, inferSchema, applyQueryPlan,
} from "../src/lib";

describe("normalizePath", () => {
  it("canonicalises OKF paths", () => {
    expect(normalizePath(" /Concepts/RAG.md ")).toBe("concepts/rag");
    expect(normalizePath("projects/my project")).toBe("projects/my-project");
  });
  it("rejects traversal and junk", () => {
    expect(normalizePath("../etc/passwd")).toBeNull();
    expect(normalizePath("a//b")).toBeNull();
    expect(normalizePath("")).toBeNull();
    expect(normalizePath("concepts/$(rm)")).toBeNull();
  });
});

describe("parsePage", () => {
  it("parses real YAML frontmatter", () => {
    const p = parsePage("---\ntype: concept\ntags: [a, b]\n---\n# Body\n");
    expect(p.frontmatter).toEqual({ type: "concept", tags: ["a", "b"] });
    expect(p.body).toBe("# Body\n");
  });
  it("reports invalid YAML instead of guessing", () => {
    expect(parsePage("---\ntype: [unclosed\n---\nx").error).toMatch(/invalid YAML/);
  });
  it("treats a page without frontmatter as body only", () => {
    expect(parsePage("# hi")).toEqual({ frontmatter: {}, body: "# hi" });
  });
});

describe("extractLinks", () => {
  it("keeps internal markdown links and wikilinks, drops external and anchors", () => {
    const links = extractLinks("See [RAG](/concepts/rag), [[people/Ada]], [site](https://x.com) and [top](#top). Again [r](/concepts/rag).");
    expect(links.map((l) => l.target_path)).toEqual(["concepts/rag", "people/ada"]);
  });
});

describe("chunkMarkdown", () => {
  it("splits by heading and keeps the heading path", () => {
    const chunks = chunkMarkdown("# A\nintro\n## B\nbody b\n## C\nbody c");
    expect(chunks.map((c) => c.heading_path)).toEqual(["A", "A > B", "A > C"]);
  });
  it("windows long sections with overlap and never emits lone surrogates", () => {
    const long = "😀".repeat(2000); // 4000 UTF-16 units, windows will cut pairs
    const chunks = chunkMarkdown(long);
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) expect(() => JSON.parse(JSON.stringify(c.content))).not.toThrow();
    for (const c of chunks) expect(c.content).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });
});

describe("parseCsv", () => {
  it("handles RFC 4180 quoting, embedded commas, newlines and BOM", () => {
    const rows = parseCsv('﻿name,note\r\n"Doe, Jane","said ""hi""\nthen left"\nbob,ok');
    expect(rows).toEqual([["name", "note"], ["Doe, Jane", 'said "hi"\nthen left'], ["bob", "ok"]]);
  });
});

describe("inferSchema", () => {
  it("infers number, bool, date and enum columns deterministically", () => {
    const rows = Array.from({ length: 12 }, (_, i) => [String(i * 10), i % 2 ? "yes" : "no", `2026-01-${String(i + 1).padStart(2, "0")}`, i % 3 ? "north" : "south"]);
    const s = inferSchema(["revenue", "active", "day", "region"], rows);
    expect(s.map((c) => c.col_type)).toEqual(["number", "bool", "date", "text"]);
    expect(s[3].enum_values?.sort()).toEqual(["north", "south"]);
  });
});

describe("applyQueryPlan (the no-freehand-SQL surface)", () => {
  const rows = [
    { month: "jan", revenue: "100", region: "north" },
    { month: "feb", revenue: "150", region: "north" },
    { month: "mar", revenue: "90", region: "south" },
  ];
  const cols = ["month", "revenue", "region"];

  it("aggregates", () => {
    expect(applyQueryPlan(rows, { aggregate: { fn: "sum", column: "revenue" } }, cols).rows).toEqual([{ sum_revenue: 340 }]);
  });
  it("filters, groups and orders", () => {
    const r = applyQueryPlan(rows, { aggregate: { fn: "sum", column: "revenue" }, group_by: "region", order_by: { column: "sum_revenue", desc: true } }, [...cols, "sum_revenue"]);
    expect(r.rows).toEqual([{ region: "north", sum_revenue: 250 }, { region: "south", sum_revenue: 90 }]);
    expect(applyQueryPlan(rows, { filters: [{ column: "revenue", op: "gt", value: 95 }], columns: ["month"] }, cols).rows).toEqual([{ month: "jan" }, { month: "feb" }]);
  });
  it("rejects unknown columns instead of guessing", () => {
    const r = applyQueryPlan(rows, { filters: [{ column: "workspace_id", op: "eq", value: "x" }] }, cols);
    expect(r.rows).toEqual([]);
    expect(r.note).toMatch(/Unknown column 'workspace_id'/);
  });
  it("caps the result size at 200", () => {
    const many = Array.from({ length: 500 }, (_, i) => ({ month: String(i), revenue: "1", region: "x" }));
    expect(applyQueryPlan(many, { limit: 1000 }, cols).rows).toHaveLength(200);
  });
});

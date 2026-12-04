import { expect, test, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { locate } from "../src/anchor.ts";
import { locatePdf, readLayout } from "../src/pdf.ts";

const MD = `# Rapid deployment

The **Minister** must publish a [standard draft by-law](https://example.com/law) within *two years*.

Municipalities may charge cost-based fees, but only for the work they actually do.

> Note: fees are reviewed every five years.

Municipalities may charge cost-based fees again here.
`;

test("finds a quote across bold, italic and link markup", () => {
  const m = locate(MD, "The Minister must publish a standard draft by-law within two years.", { markdown: true });
  if ("reason" in m) throw new Error(m.reason);
  expect(MD.slice(m.start, m.end)).toBe("The **Minister** must publish a [standard draft by-law](https://example.com/law) within *two years");
  expect(m.approx).toBe(false);
});

test("ignores case, smart quotes and line breaks", () => {
  const m = locate(MD, "“FEES are   reviewed\nevery five years”", { markdown: true });
  if ("reason" in m) throw new Error(m.reason);
  expect(MD.slice(m.start, m.end)).toBe("fees are reviewed every five years");
});

test("reports several occurrences and picks the one asked for", () => {
  const first = locate(MD, "Municipalities may charge cost-based fees", { markdown: true });
  const second = locate(MD, "Municipalities may charge cost-based fees", { markdown: true, occurrence: 2 });
  if ("reason" in first || "reason" in second) throw new Error("not found");
  expect(first.occurrences).toBe(2);
  expect(second.start).toBeGreaterThan(first.start);
});

test("places a quote with a word changed in the middle, marked approximate", () => {
  const m = locate(MD, "Municipalities may charge cost-based fees, but solely for the work they actually do.", { markdown: true });
  if ("reason" in m) throw new Error(m.reason);
  expect(m.approx).toBe(true);
  expect(MD.slice(m.start, m.end)).toBe("Municipalities may charge cost-based fees, but only for the work they actually do");
});

test("a made-up quote fails, with the nearest text when its start exists", () => {
  const gone = locate(MD, "The regulator shall impose penalties on operators.", { markdown: true });
  expect("reason" in gone).toBe(true);
  const near = locate(MD, "The Minister must publish guidance on something else entirely", { markdown: true });
  if (!("reason" in near) || !near.nearest) throw new Error("expected a nearest hint");
  expect(MD.slice(near.nearest.start, near.nearest.end)).toContain("Minister");
});

test("offsets are UTF-16, as TextView expects", () => {
  const text = "Intro 🎉 emoji. Ærlig talt må vi øke farten nå.";
  const m = locate(text, "ærlig talt ma vi oke farten");
  if ("reason" in m) throw new Error(m.reason);
  expect(text.slice(m.start, m.end)).toBe("Ærlig talt må vi øke farten");
});

test("PDF quotes map to word boxes, across line breaks", async () => {
  const layout = await readLayout(join(import.meta.dir, "sample.pdf"));
  const m = locatePdf(layout, "terms and conditions for sharing of municipal property and municipal infrastructure, including without limitation high sites, poles and ducts");
  if ("reason" in m) throw new Error(m.reason);
  expect(m.page).toBe(3);
  expect(m.rects.length).toBe(2);
  for (const r of m.rects) {
    expect(r.x).toBeGreaterThan(0);
    expect(r.x + r.w).toBeLessThanOrEqual(1);
    expect(r.h).toBeLessThan(0.05);
  }
  expect(locatePdf(layout, "the moon is made of cheese and nothing else")).toHaveProperty("reason");
});

let dir = "";
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "docmark-")); process.env.DOCMARK_STATE = join(dir, "state"); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("highlight writes a layer per document and numbers per chat", async () => {
  const { highlight, list, clear } = await import("../src/docmark.ts");
  const doc = join(dir, "doc.md");
  writeFileSync(doc, MD);
  const r = await highlight(doc, [
    { quote: "The Minister must publish a standard draft by-law", note: "who acts" },
    { quote: "nothing like this is in the text at all" },
  ], { chat: "a" });
  expect(r.highlights[0]).toMatchObject({ n: 1, line: 3, note: "who acts" });
  expect((r.highlights[0] as any).cite).toMatch(/^\[1\]\(docmark:h_[0-9a-f]{8}\)$/);
  expect(r.highlights[1]).toHaveProperty("error");
  await highlight(doc, [{ quote: "fees are reviewed every five years" }], { chat: "b" });
  const again = await highlight(doc, [{ quote: "only for the work they actually do" }], { chat: "a" });
  expect(again.highlights[0]).toMatchObject({ n: 2 });
  const layer = JSON.parse(readFileSync(r.layer, "utf8"));
  expect(layer.highlights.map((h: any) => `${h.chat}${h.n}`)).toEqual(["a1", "b1", "a2"]);
  expect(list(doc, "a").highlights.length).toBe(2);
  const replaced = await highlight(doc, [{ quote: "within two years" }], { chat: "a", replace: true });
  expect(replaced.highlights[0]).toMatchObject({ n: 1 });
  expect(clear(doc, undefined, "a").removed).toBe(1);
  expect(list(doc, "b").highlights.length).toBe(1);
});

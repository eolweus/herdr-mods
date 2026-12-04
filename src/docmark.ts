import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { locate } from "./anchor.ts";
import { locatePdf, readLayout, type Layout } from "./pdf.ts";
import { layerPath, load, newId, save, type Highlight, type Layer } from "./store.ts";

export type Ask = { quote: string; note?: string; kind?: string; occurrence?: number };

export function docType(path: string): Layer["type"] {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return ext === "pdf" ? "pdf" : ext === "md" || ext === "markdown" ? "markdown" : "text";
}

export function absolute(path: string) {
  return resolve(path.startsWith("~/") ? homedir() + path.slice(1) : path);
}

export function who() {
  let session: string | null = null;
  try {
    session = JSON.parse(readFileSync(`${homedir()}/.claude/sessions/${process.ppid}.json`, "utf8")).sessionId ?? null;
  } catch {}
  return { chat: process.env.HERDR_CHAT_KEY || session || "default", session };
}

const layouts = new Map<string, { stamp: string; layout: Layout }>();

async function pdfLayout(path: string) {
  const st = statSync(path), stamp = `${st.mtimeMs}:${st.size}`;
  const hit = layouts.get(path);
  if (hit?.stamp === stamp) return hit.layout;
  const layout = await readLayout(path);
  layouts.set(path, { stamp, layout });
  return layout;
}

const clip = (s: string, n = 80) => (s = s.replace(/\s+/g, " ").trim()).length > n ? s.slice(0, n - 1) + "…" : s;

export async function highlight(doc: string, asks: Ask[], opts: { replace?: boolean; chat?: string; session?: string | null } = {}) {
  const path = absolute(doc);
  const type = docType(path);
  const { chat, session } = opts.chat ? { chat: opts.chat, session: opts.session ?? null } : who();
  const layer = load(path, type);
  if (opts.replace) layer.highlights = layer.highlights.filter((h) => h.chat !== chat);
  let n = Math.max(0, ...layer.highlights.filter((h) => h.chat === chat).map((h) => h.n));
  const call = newId("c_"), at = Date.now();
  const text = type === "pdf" ? null : readFileSync(path, "utf8");
  if (text?.includes("\0")) throw new Error("This looks like a binary file; only text, Markdown and PDF can be highlighted.");
  const layout = type === "pdf" ? await pdfLayout(path) : null;
  if (layout && !layout.words.length) throw new Error("This PDF has no text layer (a scan?), so nothing in it can be highlighted.");
  const results = asks.map((a) => {
    const base = { quote: a.quote, note: a.note?.trim() || null, kind: a.kind?.trim() || null };
    if (layout) {
      const m = locatePdf(layout, a.quote, a.occurrence);
      if ("reason" in m) return { ...base, error: m.reason, ...(m.snippet ? { nearest: clip(m.snippet, 240), page: m.page } : {}) };
      const h: Highlight = { id: newId("h_"), n: ++n, chat, session, call, at, ...base, approx: m.approx, page: m.page, rects: m.rects };
      layer.highlights.push(h);
      return { ...base, h, occurrences: m.occurrences, matched: m.approx ? clip(m.text, 240) : undefined };
    }
    const m = locate(text!, a.quote, { markdown: type === "markdown", occurrence: a.occurrence });
    if ("reason" in m) return { ...base, error: m.reason, ...(m.nearest ? { nearest: clip(text!.slice(m.nearest.start, m.nearest.end), 240) } : {}) };
    const line = text!.slice(0, m.start).split("\n").length;
    const h: Highlight = { id: newId("h_"), n: ++n, chat, session, call, at, ...base, approx: m.approx, start: m.start, end: m.end };
    layer.highlights.push(h);
    return { ...base, h, line, occurrences: m.occurrences, matched: m.approx ? clip(text!.slice(m.start, m.end), 240) : undefined };
  });
  const file = results.some((r) => "h" in r) || opts.replace ? save(layer) : layerPath(path);
  return {
    doc: path,
    layer: file,
    chat,
    highlights: results.map((r) => "h" in r && r.h
      ? {
          id: r.h.id, n: r.h.n, cite: `[${r.h.n}](docmark:${r.h.id})`, ...(r.h.page ? { page: r.h.page } : { line: (r as any).line }),
          snippet: clip(r.quote, 60), ...(r.note ? { note: clip(r.note, 100) } : {}),
          ...(r.h.approx ? { approx: true, matched: r.matched } : {}),
          ...(r.occurrences > 1 ? { occurrences: r.occurrences } : {}),
        }
      : { snippet: clip(r.quote, 60), error: (r as any).error, ...((r as any).nearest ? { nearest: (r as any).nearest } : {}), ...((r as any).page ? { page: (r as any).page } : {}) }),
  };
}

export function list(doc: string, chat = who().chat) {
  const path = absolute(doc);
  const layer = load(path, docType(path));
  return { doc: path, layer: layerPath(path), chat, highlights: layer.highlights.filter((h) => h.chat === chat).map((h) => ({
    id: h.id, n: h.n, cite: `[${h.n}](docmark:${h.id})`, snippet: clip(h.quote, 60), ...(h.note ? { note: clip(h.note, 100) } : {}), ...(h.page ? { page: h.page } : {}),
  })) };
}

export function clear(doc: string, ids?: string[], chat = who().chat) {
  const path = absolute(doc);
  const layer = load(path, docType(path));
  const before = layer.highlights.length;
  layer.highlights = layer.highlights.filter((h) => h.chat !== chat || (ids?.length ? !ids.includes(h.id) : false));
  save(layer);
  return { doc: path, layer: layerPath(path), removed: before - layer.highlights.length };
}

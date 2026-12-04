import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Rect } from "./pdf.ts";

export type Highlight = {
  id: string;
  n: number;
  chat: string;
  session: string | null;
  call: string;
  at: number;
  quote: string;
  note: string | null;
  kind: string | null;
  approx: boolean;
  start?: number;
  end?: number;
  page?: number;
  rects?: Rect[];
};

export type Layer = { v: 1; path: string; type: "markdown" | "text" | "pdf"; highlights: Highlight[] };

export const stateDir = () => process.env.DOCMARK_STATE ?? join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local/state"), "docmark");

export const layerPath = (doc: string) => join(stateDir(), `${createHash("sha1").update(doc).digest("hex").slice(0, 16)}.json`);

export const newId = (prefix: string) => prefix + randomBytes(4).toString("hex");

export function load(doc: string, type: Layer["type"]): Layer {
  const file = layerPath(doc);
  if (existsSync(file)) {
    try {
      const l = JSON.parse(readFileSync(file, "utf8")) as Layer;
      if (l.v === 1 && l.path === doc) return { ...l, type };
    } catch {}
  }
  return { v: 1, path: doc, type, highlights: [] };
}

// Written whole and renamed into place, so a viewer never reads half a file.
export function save(layer: Layer) {
  mkdirSync(stateDir(), { recursive: true });
  const file = layerPath(layer.path), tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(layer));
  renameSync(tmp, file);
  return file;
}

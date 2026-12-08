import { div } from "gpui-kit";
import { v_flex, h_flex, TextView } from "gpui-base";
import { home, readTextFile, run, setShared, shared } from "herdr";

// Written by the "Claude Code features to review" scheduled run.
export const FEATURES = () => `${home()}/.local/state/herdr-claude/claude-code-features/features.json`;
export const REVIEWED = "claude-features:reviewed";

export async function readFeatures() {
  try { return JSON.parse((await readTextFile(FEATURES())) ?? "[]"); } catch { return []; }
}

export const pending = (list) => list.filter((f) => !(shared(REVIEWED) ?? []).includes(f.id));

const done = (ids) => setShared(REVIEWED, [...new Set([...(shared(REVIEWED) ?? []), ...ids])]);

function build(f) {
  const draft = `Add this Claude Code feature to herdr-chat: ${f.title}${f.version ? ` (${f.version})` : ""}. ${f.what}${f.idea ? `\n\nIdea: ${f.idea}` : ""}`;
  run("tab.new", { name: "Claude feature", mod: "herdr-chat", props: { cwd: `${home()}/projects/herdr-chat`, draft } });
  run("layout.select", { stack: "work-stack", child: "work" });
}

const md = (id, text, color, size = 12.5) => div().text_color(color).child(TextView.markdown(id, text).text_size(size));

const label = (text, t, color) => div().text_size(10.5).font_semibold().text_color(color ?? t.dim).child(text.toUpperCase());

function card(f, t, button) {
  return v_flex().id(`feature-${f.id}`).gap(10).p(14).rounded(10).bg(t.background).border_1().border_color(t.border)
    .child(h_flex().gap(10).items_center()
      .child(div().flex_1().min_w(0).child(md(`ft-${f.id}`, `**${f.title}**`, t.foreground, 14.5)))
      .when(Boolean(f.version), (el) => el.child(div().flex_none().px(7).py(1).rounded(5).bg(t.hover).text_size(11).font_medium().text_color(t.muted).child(f.version))))
    .child(v_flex().gap(3).child(label("What it is", t)).child(md(`fw-${f.id}`, f.what ?? "", t.muted)))
    .when(Boolean(f.idea), (el) => el.child(v_flex().gap(3).pl(10).border_l_2().border_color(t.accent)
      .child(label("In herdr-chat", t, t.accent)).child(md(`fi-${f.id}`, f.idea, t.foreground))))
    .child(h_flex().gap(6).pt(2)
      .child(button(`build-${f.id}`, "Build it", "Open a chat in herdr-chat with this as its draft", () => { done([f.id]); build(f); }, true))
      .child(button(`done-${f.id}`, "Done", "Take it off the list", () => done([f.id]))));
}

const day = (d) => (d ? new Date(`${d}T12:00:00`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" }) : "Earlier");

// Grouped by the run that found them, newest first.
export function featureRows(list, t, button) {
  const groups = new Map();
  for (const f of pending(list)) groups.set(f.date ?? "", [...(groups.get(f.date ?? "") ?? []), f]);
  return [...groups.entries()].sort((a, b) => b[0].localeCompare(a[0])).map(([d, fs]) => v_flex().gap(8)
    .child(h_flex().gap(8).items_center().pt(6)
      .child(div().text_size(13).font_semibold().text_color(t.foreground).child(`Found ${day(d)}`))
      .child(div().text_size(12).text_color(t.dim).child(`${fs.length} new`)))
    .children(fs.map((f) => card(f, t, button))));
}

export const allDone = (list) => done(list.map((f) => f.id));

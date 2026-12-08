import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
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

export function featureRows(list, t, button) {
  return pending(list).map((f) => h_flex().id(`feature-${f.id}`).gap(12).px(12).py(8).items_start().rounded(8).hover((s) => s.bg(t.hover))
    .child(v_flex().flex_1().min_w(0).gap(2)
      .child(h_flex().gap(8).items_center().min_w(0)
        .child(div().text_size(13).font_medium().text_color(t.foreground).child(f.title))
        .when(Boolean(f.version), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(f.version))))
      .child(div().text_size(12).text_color(t.muted).child(f.what ?? ""))
      .when(Boolean(f.idea), (el) => el.child(div().text_size(12).text_color(t.dim).child(`In herdr-chat: ${f.idea}`))))
    .child(h_flex().flex_none().gap(6)
      .child(button(`build-${f.id}`, "Build it", "Open a chat in herdr-chat with this as its draft", () => { done([f.id]); build(f); }))
      .child(button(`done-${f.id}`, "Done", "Take it off the list", () => done([f.id])))));
}

export const allDone = (list) => done(list.map((f) => f.id));

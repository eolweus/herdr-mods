import { div } from "gpui-kit";
import { v_flex, h_flex, TextView } from "gpui-base";
import { home, readTextFile, run, setShared, shared } from "herdr";

// Written by the "Claude Code features to review" scheduled run.
export const FEATURES = () => `${home()}/.local/state/herdr-claude/claude-code-features/features.json`;
export const REVIEWED = "claude-features:reviewed";

// reviewed.json beside features.json maps ids to why they're settled, so an agent can mark them too.
export async function settled() {
  try { return JSON.parse((await readTextFile(FEATURES().replace(/features\.json$/, "reviewed.json"))) ?? "{}") ?? {}; } catch { return {}; }
}

export async function readFeatures() {
  const off = await settled();
  try { return JSON.parse((await readTextFile(FEATURES())) ?? "[]").filter((f) => !(f.id in off)); } catch { return []; }
}

export const pending = (list) => list.filter((f) => !(shared(REVIEWED) ?? []).includes(f.id));

const done = (ids) => setShared(REVIEWED, [...new Set([...(shared(REVIEWED) ?? []), ...ids])]);

function build(list) {
  const items = list.map((f, i) => `${i + 1}. **${f.title}**${f.version ? ` (${f.version})` : ""}\n   What it is: ${f.what}${f.idea ? `\n   Idea for herdr-chat: ${f.idea}` : ""}`).join("\n\n");
  const draft = `Add ${list.length === 1 ? "this Claude Code feature" : "these Claude Code features"} to Herdr.

Before writing any code, look at what's already there: herdr-chat in this folder (mod/ is the chat pane, engine/ runs Claude through the Agent SDK), the Herdr app mods in ~/herdr-plugins/herdr-mods/mods, and the terminal Herdr plugins (\`herdr plugin list\`). For each feature, decide whether it fits best in herdr-chat, in an existing mod or plugin, or needs a new one, and tell me where and why before you build it.

${items}`;
  done(list.map((f) => f.id));
  run("tab.new", { name: list.length === 1 ? list[0].title.replace(/\`/g, "").slice(0, 40) : "Claude features", mod: "herdr-chat", props: { cwd: `${home()}/projects/herdr-chat`, draft, key: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}` } });
  run("layout.select", { stack: "work-stack", child: "work" });
}

const md = (id, text, color, size = 12.5) => div().text_color(color).child(TextView.markdown(id, text).text_size(size));

const label = (text, t, color) => div().text_size(10.5).font_semibold().text_color(color ?? t.dim).child(text.toUpperCase());

function check(on, t) {
  return div().flex_none().size(16).rounded(4).border_1().border_color(on ? t.accent : t.border).bg(on ? t.accent : t.background)
    .flex().items_center().justify_center().text_size(11).text_color(t.accent_foreground ?? "#ffffff").child(on ? "✓" : "");
}

function card(f, t, button, picked) {
  const on = picked.has(f.id);
  return v_flex().id(`feature-${f.id}`).gap(10).p(14).rounded(10).bg(t.background).border_1().border_color(on ? t.accent : t.border)
    .child(h_flex().gap(10).items_center()
      .child(div().id(`pick-${f.id}`).cursor_pointer().tooltip(on ? "Unselect" : "Select, to build or clear several at once")
        .on_click((_e, cx) => { on ? picked.delete(f.id) : picked.add(f.id); cx.notify(); }).child(check(on, t)))
      .child(div().flex_1().min_w(0).child(md(`ft-${f.id}`, `**${f.title}**`, t.foreground, 14.5)))
      .when(Boolean(f.version), (el) => el.child(div().flex_none().px(7).py(1).rounded(5).bg(t.hover).text_size(11).font_medium().text_color(t.muted).child(f.version))))
    .child(v_flex().gap(3).child(label("What it is", t)).child(md(`fw-${f.id}`, f.what ?? "", t.muted)))
    .when(Boolean(f.idea), (el) => el.child(v_flex().gap(3).pl(10).border_l_2().border_color(t.accent)
      .child(label("In herdr-chat", t, t.accent)).child(md(`fi-${f.id}`, f.idea, t.foreground))))
    .child(h_flex().gap(6).pt(2)
      .child(button(`build-${f.id}`, "Build it", "Open a chat in herdr-chat with this as its draft", () => build([f]), true))
      .child(button(`done-${f.id}`, "Done", "Take it off the list", () => done([f.id]))));
}

const day = (d) => (d ? new Date(`${d}T12:00:00`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" }) : "Earlier");

// Grouped by the run that found them, newest first.
export function featureToolbar(list, t, button, picked) {
  const left = pending(list), chosen = left.filter((f) => picked.has(f.id));
  const all = chosen.length === left.length;
  return h_flex().gap(8).items_center().pt(2)
    .child(div().id("features-pick-all").flex().gap(8).items_center().cursor_pointer()
      .on_click((_e, cx) => { if (all) picked.clear(); else left.forEach((f) => picked.add(f.id)); cx.notify(); })
      .child(check(all && left.length > 0, t)).child(div().text_size(12.5).text_color(t.foreground).child(all ? "Unselect all" : "Select all")))
    .child(div().flex_1())
    .when(chosen.length > 0, (el) => el
      .child(button("features-build", `Build ${chosen.length} selected`, "Open one chat in herdr-chat to build them together", () => { picked.clear(); build(chosen); }, true))
      .child(button("features-done", `Done with ${chosen.length}`, "Take them off the list", () => { picked.clear(); done(chosen.map((f) => f.id)); })));
}

export function featureRows(list, t, button, picked) {
  const groups = new Map();
  for (const f of pending(list)) groups.set(f.date ?? "", [...(groups.get(f.date ?? "") ?? []), f]);
  return [...groups.entries()].sort((a, b) => b[0].localeCompare(a[0])).map(([d, fs]) => v_flex().gap(8)
    .child(h_flex().gap(8).items_center().pt(6)
      .child(div().text_size(13).font_semibold().text_color(t.foreground).child(`Found ${day(d)}`))
      .child(div().text_size(12).text_color(t.dim).child(`${fs.length} new`)))
    .children(fs.map((f) => card(f, t, button, picked))));
}

export const allDone = (list) => done(list.map((f) => f.id));

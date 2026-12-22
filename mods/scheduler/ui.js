// Pieces the job dialogs share, styled like the new Claude run dialog.
import { div } from "gpui-kit";
import { v_flex, h_flex, Input } from "gpui-base";
import { closeOverlay, shared, spaces } from "herdr";

export const label = (t, text) => div().text_size(11.5).font_medium().text_color(t.muted).child(text);
export const hint = (t, text, bad) => div().text_size(11).text_color(bad ? t.blocked : t.dim).child(text);
export const machineColor = (m) => (shared("machine.colors") ?? {})[m ?? "local"] ?? null;

export const chip = (t, id, text, on, action, color) => div().id(id).px(9).py(4).rounded(6).border_1().cursor_pointer()
  .border_color(on ? color ?? t.accent : t.border).bg(on ? (color ? `${color}1f` : t.selected) : t.raised)
  .text_size(12).text_color(color ?? (on ? t.foreground : t.muted)).hover((s) => s.bg(t.hover))
  .on_click((_e, cx) => { action(cx); cx.notify(); }).child(text);

export const button = (t, id, text, primary, action) => h_flex().id(id).h(32).px(14).items_center().rounded(8)
  .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
  .text_color(primary ? t.solid_foreground : t.foreground).text_size(12.5).font_medium().cursor_pointer()
  .hover((s) => s.opacity(0.88)).on_click(action).child(text);

export const field = (t, state, bad) => Input.new(state).h(34).px(10).rounded(8).border_1()
  .border_color(bad ? t.blocked : t.input).bg(t.background).text_size(13).text_color(t.foreground);

export function dialog(t, id, title, overlay, handle) {
  return v_flex().id(id).track_focus(handle)
    .on_key_down((e, cx) => { if (e.key === "escape") { closeOverlay(overlay); cx.stop_propagation(); } })
    .w_full().p(18).gap(12).bg(t.popover).text_color(t.foreground)
    .child(div().text_size(15).font_semibold().truncate().child(title));
}

// The group tag: typed, or one of the groups other jobs use. Empty goes back to guessing from the name.
export function groupSection(t, state, groups, guessed) {
  return v_flex().gap(5).child(label(t, "Group"))
    .child(h_flex().gap(8).items_center()
      .child(div().w(200).child(field(t, state)))
      .child(h_flex().gap(5).flex_wrap().children(groups.map((g) => chip(t, `g-${g}`, g, state.value() === g, () => state.set_value(g))))))
    .when(Boolean(guessed), (el) => el.child(hint(t, `Empty puts it in ${guessed}, guessed from its name.`)));
}

// Where runs open: owner.sidebar is null (headless), "new" (a space of its own) or a space id on the job's machine.
export function sidebarSection(t, owner, machine) {
  const bare = (id) => id.split("/").pop();
  const list = spaces().filter((s) => (s.machine ?? null) === (machine ?? null));
  const gone = owner.sidebar && owner.sidebar !== "new" && !list.some((s) => bare(s.id) === owner.sidebar);
  const set = (v) => () => { owner.sidebar = v; };
  const note = gone ? "The space it was set to is gone, so runs don't open anywhere. Pick another."
    : !owner.sidebar ? "Runs in the background. Every run is listed under Scheduled runs in chat history."
    : "Each run opens as a chat you can follow up in. It runs in the chat engine's default permission mode.";
  return v_flex().gap(5).child(label(t, "Open runs in the sidebar"))
    .child(h_flex().gap(5).flex_wrap()
      .child(chip(t, "sb-off", "Off", !owner.sidebar, set(null)))
      .child(chip(t, "sb-new", "In its own space", owner.sidebar === "new", set("new")))
      .children(list.map((s) => chip(t, `sb-${bare(s.id)}`, `In ${s.name || bare(s.id)}`, owner.sidebar === bare(s.id), set(bare(s.id))))))
    .child(hint(t, note, gone));
}

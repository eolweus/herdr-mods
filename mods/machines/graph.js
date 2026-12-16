import { div, image } from "gpui-kit";
import { v_flex, h_flex, h_resizable, resizable_panel, Input, InputState } from "gpui-base";
import { appHome, exec, home, machines, notify, openOverlay, readTextFile, shared } from "herdr";
import * as fs from "fs/promises";

// What herdr-chat calls this computer (~/.config/herdr-chat/machine, else its host name).
const localName = () => shared("herdr-chat.machine") ?? "local";

// Everything here talks to herdr-chat: its engine for status, its CLIs for changes, which re-sign the member list.
const ENGINE = `-H "Authorization: Bearer $(cat ~/.config/herdr-chat/token 2>/dev/null)" http://127.0.0.1:\${HERDR_CHAT_PORT:-7777}`;
const MEMBERS = `curl -sf -m 5 ${ENGINE}/api/members`;
const MESSAGES = `curl -sf -m 5 ${ENGINE}/api/messages/list`;
const CLI = (cmd) => `PATH="$HOME/.local/bin:$PATH" ${cmd} 2>&1`;
const SCREEN_MODELS = ["haiku", "sonnet", "opus"];
const KINDS = ["chat", "term", "doc"];
const LABELS = {
  chat: { title: "Chats", noun: "chats", about: (m) => `Transcripts of chats that ran on ${m}, in the folders below` },
  term: { title: "Terminals", noun: "terminals", about: (m) => `What's on screen in ${m}'s terminals. They can show anything, so this needs your whole home folder.` },
  doc: { title: "Files", noun: "files", about: () => "Documents and code in the folders below" },
};
const ENDED = new Set(["done", "failed", "closed", "rejected", "archived", "refused"]);
const W = 340, H = 300, NODE_W = 132, NODE_H = 52;
const PANE_MAX = 1000;
const LATE_MS = 5 * 60_000;
const NAME = /^[\w.-]{1,64}$/;

const ago = (ms) => {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  return s < 60 ? `${Math.round(s)}s` : s < 3600 ? `${Math.round(s / 60)} min` : s < 86400 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} d`;
};
const hash = (s) => {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
};
const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

export const hubPill = (t) => h_flex().flex_none().gap(4).items_center().px(7).h(18).rounded(9).bg(t.accent)
  .child(div().text_size(10).font_semibold().text_color(t.solid_foreground).child("HUB"));

export class Graph {
  constructor(view) {
    this.view = view;
    this.selected = localStorage.getItem("graph.selected") || null;
    this.members = null;
    this.setup = {};
    this.messages = [];
    this.confirm = null;
    this.running = null;
    this.file = null;
    this.svg = null;
    this.pushedAt = 0;
  }

  poll(cx) {
    cx.spawn(async (cx) => {
      try { this.members = JSON.parse((await exec("sh", ["-c", MEMBERS], { timeout: 8000 })).stdout).list ?? null; } catch {}
      try { this.messages = JSON.parse((await exec("sh", ["-c", MESSAGES], { timeout: 8000 })).stdout).msgs ?? []; } catch {}
      try { this.setup = JSON.parse((await readTextFile(`${home()}/.config/herdr-chat/setup.json`)) ?? "{}"); } catch { this.setup = {}; }
      cx.notify();
    });
    // A machine that was offline when the list changed gets it the next time it's reachable.
    if (Date.now() - this.pushedAt > 120_000 && this.members && !this.running) {
      this.pushedAt = Date.now();
      exec("sh", ["-c", CLI("herdr-members push")], { timeout: 120_000 }).catch(() => {});
    }
  }

  me() { return this.view.hub?.machine ?? localName(); }
  hubName() { return this.view.hub?.chosen?.machine ?? this.view.hub?.hub ?? null; }
  machineOf(name) { return machines().find((m) => (m.name ?? this.me()) === name && !m.temporary) ?? null; }
  presence(name) { return this.view.hub?.members?.find((p) => p.machine === name) ?? null; }
  warningsOf(name) { return (this.view.hub?.warnings ?? []).filter((w) => w.machine === name); }
  paused(name) { return (this.view.hub?.paused ?? []).includes(name); }

  names() {
    const out = new Set([this.me()]);
    for (const m of this.members?.members ?? []) out.add(m.machine);
    for (const m of machines()) if (!m.temporary && m.name) out.add(m.name);
    for (const m of this.setup.isolated ?? []) out.delete(m);
    return [...out];
  }

  activity(name) {
    let reads = 0, handoffs = 0;
    for (const [pair, a] of Object.entries(this.view.hub?.activity ?? {})) {
      if (!pair.split(">").includes(name)) continue;
      reads += a.reads;
      handoffs += a.handoffs ?? 0;
    }
    return { reads, handoffs };
  }

  // "ok", "late" or "offline", for the line between a member and the hub.
  link(name) {
    if (name === this.hubName()) return "hub";
    const p = this.presence(name);
    if (p?.connected) return "ok";
    return p?.lastSeen && Date.now() - p.lastSeen < LATE_MS ? "late" : "offline";
  }

  layout() {
    const names = this.names(), hub = this.hubName();
    const ring = names.filter((n) => n !== hub);
    const r = Math.min(W, H) / 2 - NODE_H;
    const pos = {};
    if (hub && names.includes(hub)) pos[hub] = { x: W / 2, y: H / 2 };
    ring.forEach((n, i) => {
      const a = -Math.PI / 2 + (2 * Math.PI * i) / Math.max(ring.length, 1);
      pos[n] = { x: W / 2 + r * Math.cos(a), y: H / 2 + r * Math.sin(a) };
    });
    return pos;
  }

  lines(pos, t) {
    const hub = this.hubName(), me = this.me();
    const parts = [];
    for (const n of Object.keys(pos)) {
      if (n === me) continue;
      const a = pos[me], b = pos[n];
      if (a && b && n !== hub) parts.push(`<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke="${t.border}" stroke-width="1" stroke-dasharray="2 4"/>`);
    }
    if (hub && pos[hub]) {
      for (const n of Object.keys(pos)) {
        if (n === hub) continue;
        const state = this.link(n), a = pos[n], b = pos[hub];
        const stroke = state === "ok" ? t.accent : state === "late" ? t.working : t.dim;
        parts.push(`<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke="${stroke}" stroke-width="${state === "ok" ? 2 : 1.5}"${state === "late" ? ` stroke-dasharray="6 5"` : ""} stroke-opacity="${state === "offline" ? 0.6 : 1}"/>`);
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${parts.join("")}</svg>`;
  }

  ensureFile(svgText, cx) {
    const name = `data/machines/graph-${hash(svgText)}.svg`;
    if (this.svg === svgText || this.writing === name) return;
    this.writing = name;
    cx.spawn(async (cx) => {
      try {
        await fs.mkdir(`${appHome()}/data/machines`, { recursive: true });
        await fs.writeFile(`${appHome()}/${name}`, svgText);
        const old = this.file;
        this.file = name;
        this.svg = svgText;
        if (old && old !== name) fs.rm(`${appHome()}/${old}`).catch(() => {});
      } catch {}
      this.writing = null;
      cx.notify();
    });
  }

  select(name, cx) {
    this.selected = name;
    this.confirm = null;
    localStorage.setItem("graph.selected", name ?? "");
    cx.notify();
  }

  addFolder(target, reader, kinds, folders) {
    this.pick = { id: `machines-${Date.now().toString(36)}`, target, reader, kinds, folders };
    openOverlay({ mod: "folder-picker", kind: "dialog", width: 320, props: { id: this.pick.id, machine: target === this.me() ? null : target, folder: null } });
  }

  takePick(cx) {
    const r = shared("folder-picker.result"), p = this.pick;
    if (!p || r?.id !== p.id) return;
    this.pick = null;
    if (!r.folder) return;
    const f = r.folder.replace(/^\/(Users|home)\/[^/]+(?=\/|$)/, "~").replace(/\/$/, "") || "/";
    const kept = p.folders.filter((x) => x !== "~" && x !== f);
    const folders = f === "~" ? ["~"] : [...kept, f];
    cx.spawn(async (cx) => this.policy(p.target, p.reader, p.kinds, folders, cx));
  }

  ask(kind, target, cx) {
    this.confirm = { kind, target, input: InputState.new({ placeholder: `type ${target ?? "none"}` }) };
    cx.notify();
  }

  exec(label, cmd, cx, on = null) {
    if (this.running) return;
    this.running = label;
    this.confirm = null;
    cx.notify();
    cx.spawn(async (cx) => {
      let r = null, err = null;
      try { r = await exec("sh", ["-c", on ? cmd : CLI(cmd)], { ...(on ? { on } : {}), timeout: 240_000 }); } catch (e) { err = String(e?.message ?? e); }
      const out = (r?.stdout ?? "").trim().split("\n").slice(-4).join("\n");
      const ok = !err && r?.code === 0 && !/refused|herdr-\w+: /.test(out);
      notify({ title: ok ? label.replace(/…$/, "") : `${label.replace(/…$/, "")} didn't finish`, body: err ?? out ?? "", level: ok ? "success" : "error" });
      this.running = null;
      this.poll(cx);
      this.view.poll(cx);
      cx.notify();
    });
  }

  moveHub(target, cx) {
    if (target && !NAME.test(target)) return;
    this.exec(target ? `Moving the hub to ${target}…` : "Removing the hub…", target ? `herdr-hub use ${target} --yes` : "herdr-hub none --yes", cx);
  }

  isolate(target, cx) {
    if (!NAME.test(target)) return;
    this.exec(`Isolating ${target}…`, `herdr-members isolate ${target} --yes`, cx);
  }

  restore(target, cx) {
    if (!NAME.test(target)) return;
    this.exec(`Letting ${target} back on…`, `herdr-members restore ${target} && herdr-members sync`, cx);
  }

  setScreen(model, cx) {
    if (!SCREEN_MODELS.includes(model)) return;
    this.exec(`Screening with ${model}…`, `herdr-members screen ${model}`, cx);
  }

  clear(name, cx) {
    const hub = this.hubName();
    if (!hub || !NAME.test(name)) return;
    const body = JSON.stringify({ machine: name });
    this.exec(`Clearing ${name}'s warnings…`, `curl -sf -m 10 -X POST -H 'Content-Type: application/json' --data '${body}' ${ENGINE}/api/hub/clear`, cx, hub === this.me() ? null : hub);
  }

  policy(target, reader, kinds, folders, cx, sure = false) {
    if (!NAME.test(target) || !NAME.test(reader)) return;
    const was = this.members?.members?.find((x) => x.machine === target)?.reads?.[reader];
    const wider = kinds.some((k) => !was?.kinds?.includes(k)) || folders.some((f) => !was?.folders?.includes(f));
    // Letting another machine read the Mac is the one change here worth a second look.
    if (target === this.me() && wider && !sure) {
      this.confirm = { kind: "grant", target, reader, kinds, folders };
      return cx.notify();
    }
    if (!kinds.length) return this.exec(`${reader} can't read ${target}…`, `herdr-members policy ${target} ${reader} --none`, cx);
    this.exec(`Updating who reads ${target}…`, `herdr-members policy ${target} ${reader} --kinds ${kinds.join(",")} --folders ${quote(folders.join(","))}`, cx);
  }

  render(t, cx) {
    this.takePick(cx);
    const pos = this.layout();
    const svgText = this.lines(pos, t);
    this.ensureFile(svgText, cx);
    if (this.selected && !pos[this.selected]) this.selected = null;
    const saved = Number(localStorage.getItem("graph.width")) || W + 40;
    return h_resizable("machines-graph").flex_1().min_h(0)
      .on_resize((sizes) => localStorage.setItem("graph.width", String(Math.round(sizes[0]))))
      .child(resizable_panel().size(saved).size_range(W + 20, 1400).child(div().id("graph-area").size_full().flex().justify_center().pt(24).on_click((_e, cx) => this.select(null, cx))
        .child(div().relative().w(W).h(H).flex_none()
          .when(Boolean(this.file), (el) => el.child(image(this.file).absolute().left(0).top(0).w(W).h(H)))
          .children(this.labels(pos, t))
          .children(Object.entries(pos).map(([n, p]) => this.node(n, p, t)))
          .when(!this.hubName(), (el) => el.child(this.setHubButton(t))))))
      .child(resizable_panel().size_range(360).child(v_flex().id("graph-pane").size_full().min_h(0).overflow_y_scrollbar()
        .child(v_flex().w_full().max_w(PANE_MAX).gap(16).px(24).py(20).children(this.pane(t)))));
  }

  labels(pos, t) {
    const hub = this.hubName();
    if (!hub || !pos[hub]) return [];
    return Object.keys(pos).filter((n) => n !== hub).flatMap((n) => {
      const a = pos[n], b = pos[hub], state = this.link(n), act = this.activity(n);
      const text = state === "offline" ? (this.presence(n)?.lastSeen ? `last seen ${ago(this.presence(n).lastSeen)} ago` : "never connected")
        : act.reads || act.handoffs ? `${act.reads} reads · ${act.handoffs} msgs` : null;
      if (!text) return [];
      const x = (a.x + b.x) / 2, y = (a.y + b.y) / 2;
      return [div().absolute().left(x - 60).top(y - 9).w(120).flex().justify_center()
        .child(div().px(6).py(1).rounded(8).bg(t.canvas).border_1().border_color(t.border).text_size(10).text_color(state === "offline" ? t.dim : t.muted).child(text))];
    });
  }

  node(name, p, t) {
    const hub = this.hubName(), me = this.me();
    const m = this.machineOf(name);
    const color = (shared("machine.colors") ?? {})[name === me ? "local" : name] ?? t.dim;
    const warns = this.warningsOf(name).length;
    const sessions = this.view.sessions?.[m ? this.view.key(m) : ""]?.list?.length;
    const state = this.link(name);
    const seen = this.presence(name)?.lastSeen;
    const sub = [name === me ? "this computer" : null, sessions != null ? `${sessions} chat${sessions === 1 ? "" : "s"}` : null, name === hub ? "every machine connects here" : state === "ok" ? `seen ${ago(seen)} ago` : state === "late" ? "heartbeat late" : hub ? "offline" : null].filter(Boolean).join(" · ");
    const big = name === hub;
    // Boxes are placed by their centre, so their width is worked out from the text rather than measured.
    const fit = Math.max(name.length * (big ? 8.6 : 8) + (warns ? 22 : 0) + (big ? 40 : 0), sub.length * 6.2) + 44;
    const w = Math.max(big ? NODE_W + 24 : NODE_W, Math.ceil(fit)), h = big ? NODE_H + 10 : NODE_H;
    const sel = this.selected === name;
    return v_flex().id(`node-${name}`).absolute().left(p.x - w / 2).top(p.y - h / 2).w(w).h(h).justify_center().gap(3).px(12)
      .rounded(12).bg(t.popover).border_color(sel ? t.accent : this.paused(name) ? t.blocked : t.border).when(sel, (el) => el.border_2()).when(!sel, (el) => el.border_1())
      .shadow_md().cursor_pointer().hover((s) => s.border_color(t.accent))
      .on_click((_e, cx) => { cx.stop_propagation(); this.select(sel ? null : name, cx); })
      .child(h_flex().gap(7).items_center()
        .child(div().size(9).flex_none().rounded(5).bg(color))
        .child(div().whitespace_nowrap().text_size(big ? 14 : 13).font_semibold().text_color(t.foreground).child(name))
        .when(big, (el) => el.child(hubPill(t)))
        .child(div().flex_1())
        .when(warns > 0, (el) => el.child(div().flex_none().min_w(16).h(16).px(4).rounded(8).bg(t.blocked).flex().items_center().justify_center()
          .text_size(10).font_semibold().text_color(t.solid_foreground).child(String(warns)))))
      .child(div().whitespace_nowrap().text_size(11).text_color(state === "offline" && hub && name !== hub ? t.working : t.dim).child(sub || " "));
  }

  setHubButton(t) {
    return div().id("graph-set-hub").absolute().left(W / 2 - 55).top(H / 2 - 16).w(110).h(32).rounded(16).bg(t.solid).flex().items_center().justify_center()
      .cursor_pointer().text_size(12).font_semibold().text_color(t.solid_foreground).hover((s) => s.opacity(0.85))
      .on_click((_e, cx) => { cx.stop_propagation(); this.select(null, cx); })
      .child("Set a hub");
  }

  heading(text, t, extra) {
    return h_flex().justify_between().items_center()
      .child(div().text_size(11).font_semibold().text_color(t.dim).child(text.toUpperCase()))
      .when(Boolean(extra), (el) => el.child(extra));
  }

  button(id, label, t, fn, { primary = false, danger = false, disabled = false } = {}) {
    return div().id(id).px(10).h(26).flex().items_center().justify_center().rounded(7).text_size(12).font_medium()
      .bg(primary ? t.solid : t.raised).text_color(danger ? t.blocked : primary ? t.solid_foreground : t.foreground)
      .when(disabled, (el) => el.opacity(0.45)).when(!disabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.85)).on_click((_e, cx) => { cx.stop_propagation(); fn(cx); }))
      .child(label);
  }

  chip(id, label, on, t, fn, disabled = false) {
    return div().id(id).px(9).h(24).flex().items_center().rounded(12).text_size(11.5)
      .bg(on ? t.solid : t.background).text_color(on ? t.solid_foreground : disabled ? t.dim : t.muted).border_1().border_color(on ? t.solid : t.border)
      .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.85)).on_click((_e, cx) => { cx.stop_propagation(); fn(cx); }))
      .child(label);
  }

  grantBox(t) {
    const c = this.confirm;
    const terms = c.kinds.includes("term");
    return v_flex().gap(8).p(12).rounded(10).bg(t.background).border_1().border_color(t.blocked)
      .child(div().text_size(12.5).font_medium().text_color(t.foreground).child(`Let ${c.reader} see ${c.kinds.map((k) => LABELS[k].noun).join(", ")} on this Mac, ${c.folders.length === 1 && c.folders[0] === "~" ? "anywhere in your home folder" : `in ${c.folders.join(", ")}`}?`))
      .child(div().text_size(11.5).text_color(t.muted).child(`Chats on ${c.reader} could then read these whenever they're pointed at them. Passwords, keys and .env files stay private either way.`))
      .when(terms, (el) => el.child(div().text_size(11.5).text_color(t.blocked).child("Terminals show whatever is on screen in them, including anything you type or paste.")))
      .child(h_flex().gap(6).justify_end()
        .child(this.button("grant-cancel", "Cancel", t, (cx) => { this.confirm = null; cx.notify(); }))
        .child(this.button("grant-go", "Allow", t, (cx) => this.policy(c.target, c.reader, c.kinds, c.folders, cx, true), { danger: true })));
  }

  confirmBox(t) {
    const c = this.confirm;
    if (c.kind === "grant") return this.grantBox(t);
    const want = c.target ?? "none";
    const what = c.kind === "hub"
      ? `Move the hub from ${this.hubName() ?? "none"} to ${want}. Every machine follows the newly signed member list; one that's offline now is sent on when it comes back. Open handoffs stay on their machines and go out again through the new hub.`
      : `Take ${want} off every machine's member list. The hub drops it, and nobody takes its handoffs or reads until you let it back.`;
    const go = (cx) => {
      if (c.input.value().trim() !== want) return;
      c.kind === "hub" ? this.moveHub(c.target, cx) : this.isolate(c.target, cx);
    };
    return v_flex().gap(8).p(12).rounded(10).bg(t.background).border_1().border_color(c.kind === "hub" ? t.accent : t.blocked)
      .child(div().text_size(12).text_color(t.foreground).child(what))
      .child(div().text_size(11.5).text_color(t.muted).child(`Type ${want} to go on. The Mac signs the new list, which may ask for Touch ID.`))
      .child(div().h(30).px(8).rounded(7).bg(t.surface).border_1().border_color(t.border).flex().items_center().child(Input.new(c.input).flex_1().text_size(12.5)))
      .child(h_flex().gap(6).justify_end()
        .child(this.button("confirm-cancel", "Cancel", t, (cx) => { this.confirm = null; cx.notify(); }))
        .child(this.button("confirm-go", c.kind === "hub" ? "Move the hub" : "Isolate", t, go, { primary: c.kind === "hub", danger: c.kind !== "hub" })));
  }

  pane(t) {
    const out = [];
    if (this.running) out.push(h_flex().gap(8).items_center().p(10).rounded(9).bg(t.background).border_1().border_color(t.border)
      .child(div().text_size(12).text_color(t.muted).child(this.running)));
    if (this.confirm) out.push(this.confirmBox(t));
    const n = this.selected;
    if (!n) return [...out, ...this.setupPane(t)];
    return [...out, ...this.machinePane(n, t)];
  }

  hubPicker(t) {
    const hub = this.hubName(), me = this.me();
    const option = (name, label, note, disabled) => h_flex().id(`hub-opt-${name ?? "none"}`).gap(8).items_center().px(10).py(7).rounded(8)
      .bg((name ?? null) === hub ? t.background : t.surface).border_1().border_color((name ?? null) === hub ? t.accent : t.border)
      .when(!disabled && (name ?? null) !== hub, (el) => el.cursor_pointer().hover((s) => s.border_color(t.accent)).on_click((_e, cx) => this.ask("hub", name, cx)))
      .child(div().size(8).rounded(4).bg((name ?? null) === hub ? t.accent : t.border))
      .child(v_flex().flex_1().min_w(0)
        .child(div().text_size(12.5).text_color(disabled ? t.dim : t.foreground).child(label))
        .when(Boolean(note), (el) => el.child(div().text_size(11).text_color(t.dim).child(note))));
    return v_flex().gap(6)
      .child(option(null, "None", "each machine on its own", false))
      .children(this.names().map((name) => name === me
        ? option(name, `${name} · this computer`, "listens on 127.0.0.1 only, so it can't be the hub", true)
        : option(name, name, this.presence(name)?.connected || name === hub ? null : "not connected right now", false)));
  }

  setupPane(t) {
    const names = this.names(), hub = this.hubName();
    const up = names.filter((n) => n === hub || n === this.me() || this.presence(n)?.connected).length;
    const open = this.messages.filter((m) => !m.re && !ENDED.has(m.state?.status)).length;
    const screen = this.members?.screen ?? "haiku";
    const warnings = this.view.hub?.warnings ?? [];
    const isolated = this.setup.isolated ?? [];
    return [
      v_flex().gap(2)
        .child(div().text_size(15).font_semibold().text_color(t.foreground).child("Your machines"))
        .child(div().text_size(12).text_color(t.dim).child(`${names.length} machines · ${up} connected · ${open} open handoff${open === 1 ? "" : "s"}`)),
      v_flex().gap(8).child(this.heading("Hub", t)).child(this.hubPicker(t)),
      v_flex().gap(8).child(this.heading("Screening model", t))
        .child(div().text_size(11.5).text_color(t.dim).child("Screens incoming handoffs on every machine but the Mac, which holds them all for you. It can only hold one, never let one through."))
        .child(h_flex().gap(6).children(SCREEN_MODELS.map((m) => this.chip(`screen-${m}`, m, m === screen, t, (cx) => m !== screen && this.setScreen(m, cx))))),
      ...(warnings.length ? [v_flex().gap(6).child(this.heading("Warnings", t)).children(warnings.slice(-8).reverse().map((w) => this.warning(w, t)))] : []),
      ...(isolated.length ? [v_flex().gap(6).child(this.heading("Isolated", t)).children(isolated.map((m) => h_flex().justify_between().items_center()
        .child(div().text_size(12.5).text_color(t.foreground).child(m))
        .child(this.button(`restore-${m}`, "Let back on", t, (cx) => this.restore(m, cx)))))] : []),
    ];
  }

  warning(w, t) {
    return v_flex().gap(1).px(10).py(7).rounded(8).bg(t.background).border_1().border_color(t.border)
      .child(h_flex().justify_between()
        .child(div().text_size(12).font_medium().text_color(t.blocked).child(`${w.machine} · ${w.rule.replace("-", " ")}`))
        .child(div().text_size(11).text_color(t.dim).child(`${ago(w.at)} ago`)))
      .child(div().text_size(11.5).text_color(t.muted).child(w.detail));
  }

  machinePane(name, t) {
    const hub = this.hubName(), me = this.me();
    const p = this.presence(name), act = this.activity(name), warns = this.warningsOf(name);
    const m = this.machineOf(name);
    const role = name === hub ? "The hub: every machine connects through it to send handoffs and reads to each other." : name === me ? "This computer" : "Worker";
    const status = name === hub ? `the hub · ${(this.view.hub?.members ?? []).filter((x) => x.connected).length} connected`
      : !hub ? "no hub set"
      : p?.connected ? `connected to the hub · seen ${ago(p.lastSeen)} ago`
      : p?.lastSeen ? `not connected · last seen ${ago(p.lastSeen)} ago` : "never connected to the hub";
    const out = [
      v_flex().gap(2)
        .child(h_flex().gap(8).items_center()
          .child(div().text_size(15).font_semibold().text_color(t.foreground).child(name))
          .when(name === hub, (el) => el.child(hubPill(t))))
        .child(div().text_size(12).text_color(t.dim).child(role)),
      v_flex().gap(6).child(this.heading("Hub connection", t))
        .child(div().text_size(12).text_color(p?.connected || name === hub ? t.muted : t.working).child(status))
        .when(name === hub && Boolean(this.view.hub?.chosen?.url ?? this.view.hub?.url), (el) => el.child(div().text_size(11.5).text_color(t.dim).child(this.view.hub?.chosen?.url ?? this.view.hub?.url)))
        .child(div().text_size(12).text_color(t.muted).child(`last hour: ${act.reads} reads · ${act.handoffs} handoff messages`)),
    ];
    if (warns.length || this.paused(name)) {
      out.push(v_flex().gap(6)
        .child(this.heading("Warnings", t, this.button(`clear-${name}`, this.paused(name) ? "Clear and resume" : "Clear", t, (cx) => this.clear(name, cx))))
        .when(this.paused(name), (el) => el.child(div().text_size(12).text_color(t.blocked).child("Paused by the hub: its handoffs and reads aren't passed on.")))
        .children(warns.slice(-6).reverse().map((w) => this.warning(w, t))));
    }
    const actions = [];
    if (name === hub) actions.push(this.button("change-hub", "Change hub…", t, (cx) => this.select(null, cx)));
    else if (name !== me) actions.push(this.button(`make-hub-${name}`, "Make this the hub", t, (cx) => this.ask("hub", name, cx)));
    if (name !== me && name !== hub) actions.push(this.button(`isolate-${name}`, "Isolate…", t, (cx) => this.ask("isolate", name, cx), { danger: true }));
    if (actions.length) out.push(h_flex().gap(6).children(actions));
    out.push(this.readers(name, t));
    if (m) out.push(this.view.card(m, t));
    return out;
  }

  // Who may read this machine, from the signed member list.
  readers(name, t) {
    const entry = this.members?.members?.find((x) => x.machine === name);
    const others = (this.members?.members ?? []).map((x) => x.machine).filter((x) => x !== name);
    const reads = entry?.reads;
    const mac = name === this.me();
    const busy = Boolean(this.running);
    const atDefault = !reads || (mac && !Object.keys(reads).length);
    const reset = !atDefault ? this.button(`policy-default-${name}`, mac ? "Reset: nobody" : "Reset: everything", t,
      (cx) => this.exec(`Resetting what others see on ${name}…`, `herdr-members policy ${name} --default`, cx), { disabled: busy }) : null;
    const box = v_flex().gap(8)
      .child(this.heading(`What other machines can see on ${name}`, t, reset))
      .child(div().text_size(12).text_color(t.muted).child(`When a chat on another machine is given a reference to a chat, terminal or file on ${name}, it reads it through the hub, and ${name} checks this list first. Handoffs and ssh aren't affected. Passwords, keys, tokens and .env files are never shared, whatever you allow.`));
    if (!entry) return box.child(div().text_size(12).text_color(t.dim).child(`${name} isn't in the member list yet.`));
    if (!others.length) return box.child(div().text_size(12).text_color(t.dim).child("There are no other machines yet."));
    if (!reads) box.child(div().text_size(12).text_color(t.foreground).child("Nothing is limited yet: every machine can see everything in your home folder. Change anything below to limit it."));
    const where = (folders) => folders.length === 1 && folders[0] === "~" ? "anywhere in your home folder" : `in ${folders.join(", ")}`;
    const what = (kinds) => {
      const names = kinds.map((k) => LABELS[k].noun);
      return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];
    };
    return box.children(others.map((r) => {
      const p = reads ? reads[r] : { kinds: KINDS, folders: ["~"] };
      const kinds = p?.kinds ?? [];
      const folders = p?.folders ?? ["~"];
      const toggle = (k) => (cx) => this.policy(name, r, kinds.includes(k) ? kinds.filter((x) => x !== k) : [...kinds, k], folders, cx);
      const summary = kinds.length ? `${r} can see ${what(kinds)} ${where(folders)}.` : `${r} can't see anything on ${name}.`;
      const option = (k) => {
        const on = kinds.includes(k);
        return h_flex().id(`kind-${name}-${r}-${k}`).gap(10).items_start().py(4)
          .when(!busy, (el) => el.cursor_pointer().on_click((_e, cx) => { cx.stop_propagation(); toggle(k)(cx); }))
          .child(div().mt(1).size(16).flex_none().rounded(4).border_1().border_color(on ? t.solid : t.border).bg(on ? t.solid : t.surface)
            .flex().items_center().justify_center().text_size(11).font_semibold().text_color(t.solid_foreground).child(on ? "✓" : ""))
          .child(v_flex().gap(1)
            .child(div().text_size(12.5).text_color(t.foreground).child(LABELS[k].title))
            .child(div().text_size(11.5).text_color(t.dim).child(LABELS[k].about(name))));
      };
      return v_flex().gap(8).p(12).rounded(9).bg(t.background).border_1().border_color(t.border)
        .child(div().text_size(13).font_semibold().text_color(t.foreground).child(summary))
        .child(v_flex().gap(2).children(KINDS.map(option)))
        .when(!kinds.length, (el) => el.child(div().text_size(11.5).text_color(t.dim).child(`Tick something to let ${r} see it; you'll choose the folders next.`)))
        .when(kinds.length > 0, (el) => el.child(v_flex().gap(6).pt(2)
          .child(div().text_size(11.5).text_color(t.dim).child("Only in these folders:"))
          .child(h_flex().gap(6).flex_wrap().items_center()
            .children(folders.map((f) => h_flex().id(`folder-${name}-${r}-${f}`).gap(6).pl(9).pr(folders.length > 1 ? 4 : 9).h(24).items_center().rounded(12)
              .bg(t.surface).border_1().border_color(t.border).text_size(11.5).text_color(t.foreground)
              .child(f === "~" ? "your whole home folder" : f)
              .when(folders.length > 1 && !busy, (el) => el.child(div().id(`folder-x-${name}-${r}-${f}`).size(16).rounded(8).flex().items_center().justify_center()
                .text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.raised))
                .on_click((_e, cx) => { cx.stop_propagation(); this.policy(name, r, kinds, folders.filter((x) => x !== f), cx); })
                .child("×")))))
            .child(this.button(`folder-add-${name}-${r}`, "Add folder…", t, () => this.addFolder(name, r, kinds, folders), { disabled: busy })))));
    }));
  }
}

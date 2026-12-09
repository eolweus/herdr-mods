import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { appHome, checking, closeOverlay, exec, layout, machines, notify, openOverlay, props, run, setShared, shared, theme } from "herdr";
import {
  HTML, LISTEN, capture, freePort, hash, installService, investigate, launch, runStop, stopProcs, systemctl, unitStates, loadRegistry, openInChrome, parseHtml, parseListeners,
  machineIp, probe, reach, reachable, running, sh, slug, stop, updateRegistry, urlFor,
} from "./data.js";

const EVERY_MS = 10000;
const SCAN_MS = 60000;
const ICON = (name) => `mods/artifacts/${name}.svg`;
// Module state is shared by every copy of the page, so two copies never shoot the same thing at once.
const shooting = new Set();
const stopWhat = (g) => [...new Set(g.procs.map((p) => (p.docker ? `docker compose -p ${p.docker} stop` : p.unit ? `systemctl --user stop ${p.unit}` : `kill ${p.pid}`)))].join(", ");
// Bump to retake every stored shot with a better capture.
const SHOT_V = 3;
const shots = () => shared("artifacts.shots") ?? {};

function find(node, id) {
  if (node?.id === id) return node;
  for (const c of node?.children ?? []) {
    const hit = find(c, id);
    if (hit) return hit;
  }
  return null;
}

const shown = () => find(layout(), "work-stack")?.active === "artifacts-view";
const online = () => machines().filter((m) => m.layout !== "unavailable");
const machineLabel = (machine) => machine ?? "This computer";
const machineColor = (machine) => (shared("machine.colors") ?? {})[machine ?? "local"] ?? null;
const tilde = (p) => (p ?? "").replace(/^\/(Users|home)\/[^/]+/, "~");

function since(at) {
  const m = Math.round((Date.now() - at) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}

function machineChip(machine, t) {
  const c = machineColor(machine);
  return div().flex_none().px(5).rounded(4).border_1().text_size(10)
    .bg(c ? `${c}1f` : t.raised).border_color(c ? `${c}66` : t.border).text_color(c ?? t.muted)
    .child(machineLabel(machine));
}

export default class Artifacts extends View {
  init(_props, cx) {
    const p = props() ?? {};
    if (p.edit) return this.initEditor(p, cx);
    this.registry = { apps: [], links: [] };
    this.live = [];
    this.ready = new Set();
    this.listeners = {};
    this.units = {};
    this.html = {};
    this.pending = new Set();
    this.investigating = new Set();
    this.shotThisRun = new Set();
    this.armed = null;
    this.tab = p.tab ?? localStorage.getItem("artifacts.tab") ?? "apps";
    this.seen = shared("artifacts.changed") ?? 0;
    this.scannedAt = 0;
    if (checking()) return;
    this.refresh(cx, true);
    cx.timer.every(EVERY_MS, (cx) => this.refresh(cx));
  }

  refresh(cx, force = false) {
    if (!force && !shown()) return;
    cx.spawn(async (cx) => {
      try {
        const [{ data }, live] = await Promise.all([loadRegistry(), running()]);
        this.registry = data;
        this.live = live;
        this.error = null;
        cx.notify();
        const ready = new Set();
        await Promise.all(live.filter((r) => r.kind !== "tunnel").map(async (r) => { if (await probe(r.machine, r.port)) ready.add(r.address); }));
        this.ready = ready;
        await Promise.all(online().map(async (m) => {
          const k = m.name ?? "local";
          const units = [...new Set(this.registry.apps.filter((a) => (a.machine ?? null) === (m.name ?? null) && a.service).map((a) => a.service))];
          this.units[k] = await unitStates(m.name, units).catch(() => this.units[k] ?? { systemd: false, states: {} });
        }));
        this.autoShots(cx);
      } catch (e) {
        this.error = String(e?.message ?? e);
      }
      cx.notify();
    });
    if (force || Date.now() - this.scannedAt > SCAN_MS) this.scan(cx);
  }

  // Listening ports and Claude-written HTML on every machine: slower, so less often.
  scan(cx) {
    this.scannedAt = Date.now();
    for (const m of online()) {
      const k = m.name ?? "local";
      cx.spawn(async (cx) => {
        const [l, h] = await Promise.all([sh(LISTEN, [], m.name, 60000).catch(() => null), sh(HTML, [], m.name, 60000).catch(() => null)]);
        if (l) {
          const found = parseListeners(l.stdout, m.name);
          await Promise.all(found.map(async (p) => { p.direct = !m.name || (p.http.length > 0 && (await reachable(urlFor(m.name, p.port)))); }));
          this.listeners[k] = found;
          this.adopt();
        }
        if (h) this.html[k] = parseHtml(h.stdout, m.name);
        this.autoShots(cx);
        cx.notify();
      });
    }
  }

  // Screenshots

  shot(key) {
    return shots()[key]?.path ?? null;
  }

  takeShot(key, target, cx) {
    if (shooting.has(key)) return;
    shooting.add(key);
    this.shotThisRun.add(key);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const url = typeof target === "function" ? await target() : target;
        const path = await capture(appHome(), key, url);
        const all = shots();
        const old = all[key]?.path;
        setShared("artifacts.shots", { ...all, [key]: { path, at: Date.now(), v: SHOT_V } });
        if (old) exec("rm", ["-f", `${appHome()}/${old}`]).catch(() => null);
      } catch {}
      shooting.delete(key);
      cx.notify();
    });
  }

  // Running apps once per run and local HTML when there's no picture yet (or the file changed).
  autoShots(cx) {
    for (const app of this.registry.apps) {
      const svc = this.service(app);
      const r = svc ? null : this.liveApp(app);
      const ext = r ? null : this.outside(app);
      const port = r && this.ready.has(r.address) ? r.port : svc && !svc.on ? null : ext?.http[0];
      const key = `app:${app.id}`;
      const fresh = shots()[key]?.v === SHOT_V;
      if (port && !this.shotThisRun.has(key) && (r || !fresh)) this.takeShot(key, () => reach(app.machine, port, this.live).then((u) => u + (app.path ?? "/")), cx);
    }
    for (const h of this.html.local ?? []) {
      const key = `html:${h.id}`;
      if ((!this.shot(key) || shots()[key].at < h.mtime) && !this.shotThisRun.has(key)) this.takeShot(key, `file://${h.main}`, cx);
    }
  }

  // State and actions

  liveApp(app) {
    return this.live.find((r) => r.kind === "app" && r.id === app.id && r.machine === (app.machine ?? null));
  }

  // Saved apps found running as a systemd user service remember it, so the switch can start it again.
  adopt() {
    const found = this.registry.apps.filter((a) => !a.service).map((a) => [a.id, this.outside(a)?.procs.find((p) => p.unit)?.unit]).filter(([, u]) => u);
    if (found.length) updateRegistry((d) => {
      for (const [id, unit] of found) { const a = d.apps.find((x) => x.id === id); if (a && !a.service) a.service = unit; }
    }).catch(() => null);
  }

  service(app) {
    if (!app.service) return null;
    const s = this.units[app.machine ?? "local"]?.states[app.service];
    return { unit: app.service, on: /^(active|activating|reloading)$/.test(s?.active ?? ""), failed: s?.active === "failed", enabled: s?.enabled === "enabled", known: Boolean(s) };
  }

  // Herdr's own services are rewritten from the saved command on every start, so edits apply.
  startService(app, cx) {
    this.busy(app.id, cx, async () => {
      if (app.service.startsWith("herdr-app-")) await installService(app, app.port);
      await systemctl(app.machine, "start", app.service);
      this.shotThisRun.delete(`app:${app.id}`);
    });
  }

  // On: becomes (or stays) a systemd service that is enabled, so it restarts when it dies and starts at boot. Off: disabled.
  survive(app, on, cx) {
    this.busy(`svc:${app.id}`, cx, async () => {
      if (app.service) return systemctl(app.machine, on ? "enable" : "disable", app.service);
      if (!on) return;
      const r = this.liveApp(app);
      const ext = r ? null : this.outside(app);
      const port = app.port ?? r?.port ?? ext?.http[0] ?? (await freePort(app.machine));
      const unit = await installService(app, port);
      if (r) {
        if (app.stop) await runStop(app, r.port).catch(() => null);
        await stop(r.address);
      } else if (ext) {
        if (app.stop) await runStop(app, port); else await stopProcs(ext.machine, ext.procs);
      }
      await systemctl(app.machine, "enable", unit);
      if (r || ext) await systemctl(app.machine, "start", unit);
      await updateRegistry((d) => { const a = d.apps.find((x) => x.id === app.id); if (a) { a.service = unit; a.port = port; } });
    });
  }

  checkbox(id, on, busy, label, tip, onClick, t) {
    return h_flex().id(`check-${id}`).gap(6).items_center().pt(2).text_size(11.5).text_color(t.muted)
      .when(!busy, (el) => el.cursor_pointer().on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); }))
      .when(busy, (el) => el.opacity(0.5))
      .tooltip(tip)
      .child(div().size(13).flex_none().rounded(3).border_1().border_color(on ? t.accent : t.border).bg(on ? t.accent : t.background)
        .flex().items_center().justify_center()
        .when(on, (el) => el.child(div().text_size(9).text_color("#ffffff").child("✓"))))
      .child(label);
  }

  // A discovered server running out of the app's folder that Herdr didn't start.
  outside(app) {
    const f = app.folder;
    const within = (a, b) => a === b || a.startsWith(`${b}/`);
    return (this.listeners[app.machine ?? "local"] ?? []).find((g) =>
      (within(f, g.repo) && g.procs.some((p) => within(p.cwd, f) || within(f, p.cwd)))
      && !this.live.some((r) => r.machine === (app.machine ?? null) && g.ports.includes(r.port)));
  }

  // Discovered servers that aren't a saved app or one Herdr started.
  unsaved() {
    const within = (a, b) => a === b || a?.startsWith(`${b}/`);
    return Object.values(this.listeners).flat().filter((g) =>
      !this.registry.apps.some((a) => (a.machine ?? null) === g.machine && within(a.folder, g.repo))
      && !this.live.some((r) => r.machine === g.machine && g.ports.includes(r.port)));
  }

  stopOutside(app, g, cx) {
    this.busy(app?.id ?? g.id, cx, async () => {
      if (app?.stop) await runStop(app, g.port); else await stopProcs(g.machine, g.procs);
      const k = g.machine ?? "local";
      this.listeners[k] = (this.listeners[k] ?? []).filter((x) => x.id !== g.id);
      this.scannedAt = 0;
    });
  }

  liveHtml(item) {
    return this.live.find((r) => r.kind === "html" && r.id === hash(item.dir) && r.machine === item.machine);
  }

  busy(key, cx, work) {
    this.pending.add(key);
    this.armed = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try { await work(); } catch (e) { notify({ title: "Artifacts", body: String(e?.message ?? e), level: "error" }); }
      this.pending.delete(key);
      this.refresh(cx, true);
    });
  }

  start(app, cx) {
    this.busy(app.id, cx, async () => {
      const port = app.port ?? (await freePort(app.machine));
      await launch(`app-${app.id}-${port}`, app.machine, app.folder, app.command, port);
      this.shotThisRun.delete(`app:${app.id}`);
    });
  }

  stopIt(r, key, cx, app) {
    this.busy(key, cx, async () => {
      if (app?.stop) await runStop(app, r.port).catch(() => null);
      await stop(r.address);
    });
  }

  open(machine, port, path, key, cx) {
    this.busy(key, cx, async () => openInChrome((await reach(machine, port, this.live)) + (path ?? "/")));
  }

  copyUrl(machine, port, path, key, cx) {
    this.busy(`copy:${key}`, cx, async () => {
      const url = urlFor(await machineIp(machine), port, path ?? "/");
      cx.write_to_clipboard(url);
      notify({ title: "Copied", body: url });
    });
  }

  copyButton(machine, port, path, key, t) {
    return this.button(`copy-${key}`, this.pending.has(`copy:${key}`) ? "spinner" : "link", "Copy URL", (cx) => this.copyUrl(machine, port, path, key, cx), t);
  }

  // Local files open straight in Chrome; another machine's folder gets a static server first.
  openHtml(item, cx) {
    if (!item.machine) return void openInChrome(item.main);
    const file = item.main.slice(item.dir.length);
    const r = this.liveHtml(item);
    this.busy(item.id, cx, async () => {
      let port = r?.port;
      if (!port) {
        port = await freePort(item.machine);
        await launch(`html-${hash(item.dir)}-${port}`, item.machine, item.dir, 'exec python3 -m http.server "$PORT" --bind 0.0.0.0', port);
        for (let i = 0; i < 20 && !(await probe(item.machine, port)); i++) await exec("sleep", ["0.25"]);
      }
      const url = (await reach(item.machine, port, this.live)) + file;
      await openInChrome(url);
      if (!this.shot(`html:${item.id}`)) this.takeShot(`html:${item.id}`, url, cx);
    });
  }

  save(p, cx) {
    this.investigating.add(p.id);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const draft = await investigate(p);
        openOverlay({ mod: "artifacts", kind: "dialog", width: 560, props: { edit: "app", item: draft } });
      } catch (e) {
        notify({ title: "Couldn't work out how to start it", body: String(e?.message ?? e), level: "error" });
      }
      this.investigating.delete(p.id);
      cx.notify();
    });
  }

  remove(kind, id, cx) {
    this.busy(id, cx, () => updateRegistry((d) => { d[kind] = d[kind].filter((x) => x.id !== id); }));
  }

  edit(kind, item) {
    openOverlay({ mod: "artifacts", kind: "dialog", width: 560, props: { edit: kind, item } });
  }

  setTab(tab, cx) {
    this.tab = tab;
    localStorage.setItem("artifacts.tab", tab);
    cx.notify();
  }

  // UI pieces

  button(id, icon, label, action, t, tone) {
    const color = tone === "danger" ? t.blocked : tone === "accent" ? t.accent : null;
    return h_flex().id(id).h(24).px(7).gap(5).items_center().rounded(6).cursor_pointer()
      .border_1().border_color(color ?? t.border).bg(t.raised)
      .text_size(11).text_color(color ?? t.foreground)
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { cx.stop_propagation(); action(cx); })
      .when(Boolean(icon), (el) => el.child(icon === "spinner" ? svg(ICON(icon)).size(11).spin(900) : svg(ICON(icon)).size(11)))
      .when(Boolean(label), (el) => el.child(label));
  }

  primary(id, icon, label, action, t) {
    return h_flex().id(id).h(28).px(11).gap(6).items_center().rounded(7).cursor_pointer()
      .bg(t.solid).text_color(t.solid_foreground).text_size(12).font_medium()
      .hover((s) => s.opacity(0.88))
      .on_click((_e, cx) => action(cx))
      .child(svg(ICON(icon)).size(12)).child(label);
  }

  toggle(id, on, busy, tip, onClick, t) {
    return div().id(`toggle-${id}`).w(30).h(18).flex_none().rounded(9).p(2).flex().items_center()
      .bg(on ? t.accent : t.border)
      .when(!busy, (el) => el.cursor_pointer().on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); }))
      .when(busy, (el) => el.opacity(0.5))
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .child(div().size(14).rounded(7).bg("#ffffff").when(on, (el) => el.ml(12)));
  }

  badge(text, t, color) {
    return div().max_w(270).truncate().px(6).py(1).rounded(5).bg(t.background).border_1().border_color(t.border)
      .text_size(10.5).text_color(color ?? t.dim).flex_none().child(text);
  }

  tabs(t) {
    const count = (n) => (n ? ` ${n}` : "");
    const html = Object.values(this.html).flat().length + this.registry.links.length;
    const listeners = this.unsaved().length;
    const seg = (value, label) => div().id(`tab-${value}`).px(10).h(24).flex().items_center().rounded(5).cursor_pointer()
      .text_size(11.5).text_color(this.tab === value ? t.foreground : t.muted).when(this.tab === value, (el) => el.bg(t.raised))
      .on_click((_e, cx) => this.setTab(value, cx))
      .child(label);
    return h_flex().p(2).gap(2).rounded(7).border_1().border_color(t.border).bg(t.background)
      .child(seg("apps", `Apps${count(this.registry.apps.length)}`))
      .child(seg("artifacts", `Claude artifacts${count(html)}`))
      .child(seg("discover", `Discover${count(listeners)}`));
  }

  // A Plugins-style card: picture on top, then title, switch, description, badges and buttons.
  card(id, { key, title, sub, description, badges, extra, toggle, buttons, placeholder, retake, dim, picture: show = true }, t) {
    const path = key ? this.shot(key) : null;
    const taking = key && shooting.has(key);
    const picture = div().h(168).w_full().flex_none().bg(t.background).border_b_1().border_color(t.border).overflow_hidden()
      .flex().items_center().justify_center()
      .child(path ? image(path).w_full().h(168)
        : taking ? svg(ICON("spinner")).size(18).text_color(t.dim).spin(900)
        : placeholder ? svg(ICON(placeholder)).size(30).text_color(t.border)
        : div().text_size(32).font_semibold().text_color(t.border).child((title || "?").slice(0, 1).toUpperCase()));
    return v_flex().id(`card-${id}`).w(300).flex_none().rounded(12).bg(t.surface).border_1().border_color(t.border).overflow_hidden()
      .when(Boolean(dim), (el) => el.opacity(0.7))
      .when(show, (el) => el.child(picture))
      .child(v_flex().gap(6).p(14)
        .child(h_flex().gap(8).items_center()
          .child(v_flex().flex_1().min_w(0)
            .child(div().text_size(14).font_semibold().text_color(t.foreground).truncate().child(title))
            .when(Boolean(sub), (el) => el.child(sub)))
          .when(Boolean(toggle), (el) => el.child(toggle)))
        .when(Boolean(description), (el) => el.child(typeof description === "string" ? div().text_size(12).text_color(t.muted).max_h(34).overflow_hidden().child(description) : description))
        .when(badges?.length > 0, (el) => el.child(h_flex().flex_wrap().gap(5).pt(2).children(badges)))
        .when(Boolean(extra), (el) => el.child(extra))
        .when(buttons?.length > 0 || Boolean(retake), (el) => el.child(h_flex().pt(4).gap(5).flex_wrap()
          .children(buttons ?? [])
          .when(Boolean(retake), (x) => x.child(div().flex_1()).child(this.button(`shot-${id}`, taking ? "spinner" : "camera", null, retake, t))))));
  }

  subline(machine, text, t) {
    return h_flex().gap(6).items_center().min_w(0)
      .child(machineChip(machine, t))
      .child(div().text_size(11.5).text_color(t.dim).truncate().child(text));
  }

  gallery(title, extra, cards, t, empty) {
    return v_flex().gap(12)
      .when(Boolean(title), (el) => el.child(h_flex().gap(8).items_baseline()
        .child(div().text_size(15).font_semibold().text_color(t.foreground).child(title))
        .when(Boolean(extra), (x) => x.child(div().text_size(12).text_color(t.dim).child(extra)))))
      .child(cards.length ? h_flex().flex_wrap().items_start().gap(14).children(cards)
        : div().text_size(12.5).text_color(t.dim).child(empty));
  }

  appCard(app, t) {
    const svc = this.service(app);
    const r = svc ? null : this.liveApp(app);
    const ext = r ? null : this.outside(app);
    const busy = this.pending.has(app.id);
    const ready = r && this.ready.has(r.address);
    const deleting = this.armed === `del:${app.id}`;
    const key = `app:${app.id}`;
    const where = app.machine ?? "localhost";
    const on = svc ? svc.on : Boolean(r || ext);
    const port = r?.port ?? (on ? ext?.http[0] ?? app.port : null);
    const badges = [
      svc ? (svc.on ? this.badge(`running · ${where}:${port ?? "?"}`, t, t.done)
        : svc.failed ? this.badge(`${svc.unit} failed`, t, t.blocked) : this.badge(app.port ? `port ${app.port}` : "stopped", t))
        : r ? this.badge(ready ? `running · ${where}:${r.port}` : `starting on port ${r.port}…`, t, ready ? t.done : t.working)
        : ext ? this.badge(`running outside Herdr · ${where}:${ext.ports.join(", ")}`, t, t.done)
        : this.badge(app.port ? `port ${app.port}` : "any free port", t),
      svc && this.badge(svc.unit, t),
    ].filter(Boolean);
    const buttons = [
      port && this.button(`open-${app.id}`, "external", "Open", (cx) => this.open(app.machine, port, app.path, app.id, cx), t, "accent"),
      port && this.copyButton(app.machine, port, app.path, app.id, t),
      r && this.button(`logs-${app.id}`, "logs", "Logs", () => run("terminal.peek", { terminal: r.address }), t),
      this.button(`edit-${app.id}`, "pencil", "Edit", () => this.edit("app", app), t),
      deleting
        ? this.button(`del-${app.id}`, "x", "Remove?", (cx) => this.remove("apps", app.id, cx), t, "danger")
        : this.button(`del-${app.id}`, "x", null, (cx) => { this.armed = `del:${app.id}`; cx.notify(); }, t),
    ].filter(Boolean);
    const tip = svc ? `${on ? "Stop" : "Start"} it (systemctl --user ${on ? "stop" : "start"} ${svc.unit})`
      : r ? "Stop it" : ext ? `Stop it (${app.stop || stopWhat(ext)})` : "Start it";
    const flip = (cx) => svc
      ? (on ? this.busy(app.id, cx, () => systemctl(app.machine, "stop", svc.unit)) : this.startService(app, cx))
      : r ? this.stopIt(r, app.id, cx, app) : ext ? this.stopOutside(app, ext, cx) : this.start(app, cx);
    const systemd = this.units[app.machine ?? "local"]?.systemd;
    const survives = Boolean(svc?.enabled);
    const extra = systemd && this.checkbox(`svc-${app.id}`, survives, this.pending.has(`svc:${app.id}`), "Survive restarts",
      svc ? `${survives ? "Disable" : "Enable"} ${svc.unit}: when enabled it starts when ${where} boots`
        : `Run it as a systemd service on ${where} that restarts when it dies and starts at boot`,
      (cx) => this.survive(app, !survives, cx), t);
    return this.card(`app-${app.id}`, {
      key, title: app.name, sub: this.subline(app.machine ?? null, tilde(app.folder), t),
      description: app.notes || app.command, badges, buttons, extra,
      toggle: this.toggle(app.id, on, busy, tip, flip, t),
      retake: port && (ready || on) ? (cx) => this.takeShot(key, () => reach(app.machine, port, this.live).then((u) => u + (app.path ?? "/")), cx) : null,
      dim: !on,
    }, t);
  }

  discoverCard(p, t) {
    const looking = this.investigating.has(p.id);
    const badges = [
      p.machine && p.http.length > 0 && !p.direct && this.badge(`only on ${p.machine}: opens through ssh`, t),
    ].filter(Boolean);
    const buttons = [
      p.http.length > 0 && this.button(`dopen-${p.id}`, this.pending.has(p.id) ? "spinner" : "external", "Open", (cx) => this.open(p.machine, p.http[0], "/", p.id, cx), t),
      p.http.length > 0 && this.copyButton(p.machine, p.http[0], "/", p.id, t),
      this.button(`dsave-${p.id}`, looking ? "spinner" : "sparkle", looking ? "Working it out…" : "Save as app", (cx) => { if (!looking) this.save(p, cx); }, t, "accent"),
    ].filter(Boolean);
    return this.card(`disc-${p.id}`, {
      toggle: this.toggle(p.id, true, this.pending.has(p.id), `Stop it (${stopWhat(p)})`, (cx) => this.stopOutside(null, p, cx), t),
      title: p.repo.split("/").pop(), sub: this.subline(p.machine, tilde(p.repo), t),
      description: v_flex().gap(4).children(p.procs.map((x) => this.procRow(p, x, t))), badges, buttons,
      picture: false,
    }, t);
  }

  // A process in a discovered repo: where it runs, its command, and its ports (http ones open on click).
  procRow(g, x, t) {
    const chip = (port) => x.http.includes(port)
      ? div().id(`port-${g.id}-${port}`).px(6).py(1).rounded(5).cursor_pointer().bg(t.background).border_1().border_color(t.border)
        .text_size(10.5).text_color(t.accent).hover((s) => s.bg(t.hover)).tooltip(`Open port ${port}`)
        .on_click((_e, cx) => this.open(g.machine, port, "/", `${g.id}:${port}`, cx)).child(`:${port}`)
      : this.badge(`:${port} · not http`, t);
    const where = x.cwd === g.repo ? "" : `${x.cwd.slice(g.repo.length + 1)}  `;
    if (x.docker) return v_flex().gap(3).min_w(0)
      .child(div().text_size(11).text_color(t.muted).truncate().child(`${where}docker compose · ${x.docker}`))
      .children(x.services.map((svc) => h_flex().gap(5).items_center().min_w(0).pl(8)
        .child(div().text_size(11).text_color(t.foreground).flex_none().child(svc.name))
        .child(div().text_size(10.5).text_color(t.dim).truncate().flex_1().child(svc.image))
        .children(svc.ports.map(chip))));
    return v_flex().gap(3).min_w(0)
      .child(div().text_size(11).text_color(t.muted).truncate().child(`${where}${x.unit ? `systemd ${x.unit} · ` : ""}${x.args}`))
      .child(h_flex().gap(4).flex_wrap().children(x.ports.map(chip)));
  }


  htmlCard(item, t) {
    const r = item.machine ? this.liveHtml(item) : null;
    const busy = this.pending.has(item.id);
    const key = `html:${item.id}`;
    const more = item.files.length > 1 ? [this.badge(`+${item.files.length - 1} more file${item.files.length > 2 ? "s" : ""}`, t)] : [];
    const buttons = [
      this.button(`hopen-${item.id}`, busy ? "spinner" : "external", "Open", (cx) => this.openHtml(item, cx), t, "accent"),
      r && this.copyButton(item.machine, r.port, `/${item.main.split("/").pop()}`, item.id, t),
      r && this.button(`hstop-${item.id}`, "pause", "Stop server", (cx) => this.stopIt(r, item.id, cx), t),
    ].filter(Boolean);
    return this.card(`html-${item.id}`, {
      key, title: item.main.split("/").pop(), sub: this.subline(item.machine, since(item.mtime), t), description: tilde(item.dir),
      badges: [...more, ...(r ? [this.badge(`served on port ${r.port}`, t, t.done)] : [])], buttons,
      retake: !item.machine ? (cx) => this.takeShot(key, `file://${item.main}`, cx) : null,
      placeholder: "file",
    }, t);
  }

  linkCard(link, t) {
    const deleting = this.armed === `del:${link.id}`;
    const buttons = [
      this.button(`lopen-${link.id}`, "external", "Open", () => openInChrome(link.url), t, "accent"),
      this.button(`ledit-${link.id}`, "pencil", "Edit", () => this.edit("link", link), t),
      deleting
        ? this.button(`ldel-${link.id}`, "x", "Remove?", (cx) => this.remove("links", link.id, cx), t, "danger")
        : this.button(`ldel-${link.id}`, "x", null, (cx) => { this.armed = `del:${link.id}`; cx.notify(); }, t),
    ];
    return this.card(`link-${link.id}`, {
      title: link.name, sub: div().text_size(11.5).text_color(t.dim).truncate().child(link.url.replace(/^https?:\/\//, "")),
      buttons, placeholder: "link",
    }, t);
  }

  body(t) {
    if (this.tab === "discover") {
      const list = this.unsaved();
      const cards = (likely) => list.filter((p) => p.likely === likely).sort((a, b) => b.http.length - a.http.length).map((p) => this.discoverCard(p, t));
      return v_flex().gap(28)
        .child(this.gallery("Likely apps", "serve a web page", cards(true), t, "Nothing new serving a web page. Saved apps are under Apps."))
        .child(this.gallery("Less certain", "APIs, databases and other servers without a page at /", cards(false), t, "Nothing else is listening."));
    }
    if (this.tab === "artifacts") {
      const html = Object.values(this.html).flat().sort((a, b) => b.mtime - a.mtime);
      return v_flex().gap(28)
        .child(this.gallery("Pinned", "claude.ai artifacts and other links", this.registry.links.map((l) => this.linkCard(l, t)), t, "Nothing pinned yet. Pin a link from claude.ai."))
        .child(this.gallery("From Claude sessions", "HTML that sessions wrote in the last 30 days", html.map((h) => this.htmlCard(h, t)), t, "No HTML files from Claude sessions found."));
    }
    return this.gallery(null, null, this.registry.apps.map((a) => this.appCard(a, t)), t,
      "No apps yet. Add one, or find a running one under Discover and save it.");
  }

  actions(t) {
    if (this.tab === "apps") return [this.primary("add-app", "plus", "Add app", () => this.edit("app", null), t)];
    if (this.tab === "artifacts") return [
      this.button("open-claude-artifacts", "external", "claude.ai/artifacts", () => openInChrome("https://claude.ai/artifacts"), t),
      this.primary("pin-link", "link", "Pin link", () => this.edit("link", null), t),
    ];
    return [];
  }

  render(cx) {
    if (this.editor) return this.renderEditor();
    const visible = shown();
    const changed = shared("artifacts.changed") ?? 0;
    if ((visible && !this.wasShown) || changed !== this.seen) {
      this.seen = changed;
      if (!checking()) this.refresh(cx, true);
    }
    this.wasShown = visible;
    const t = theme();
    return v_flex().size_full().min_h(0).bg(t.canvas)
      .child(h_flex().h(42).flex_none().px(20).gap(10).items_center().bg(t.chrome).border_b_1().border_color(t.border)
        .child(div().text_size(14).font_semibold().text_color(t.foreground).child("Artifacts"))
        .child(this.tabs(t))
        .child(div().flex_1())
        .children(this.actions(t))
        .child(this.button("refresh", "reset", "Refresh", (cx) => this.refresh(cx, true), t)))
      .when(Boolean(this.error), (el) => el.child(div().px(20).py(6).text_size(12).text_color(t.blocked).child(this.error)))
      .child(div().id("artifacts-scroll").flex_1().min_h(0).overflow_y_scrollbar()
        .child(div().p(20).child(this.body(t))));
  }

  // The add/edit dialog, a second copy of this mod opened as an overlay.

  initEditor(p, cx) {
    const item = p.item ?? {};
    this.editor = p.edit;
    this.item = item;
    this.machine = item.machine ?? null;
    this.saving = false;
    this.problem = null;
    this.pickId = null;
    const field = (key, value, placeholder) => {
      const s = InputState.new({ value: value == null ? "" : String(value), placeholder });
      s.on("submit", (_e, cx) => this.saveEditor(cx));
      s.on("change", (_e, cx) => { this.problem = null; cx.notify(); });
      return [key, s];
    };
    this.fields = Object.fromEntries(p.edit === "link"
      ? [field("name", item.name, "My artifact"), field("url", item.url, "https://claude.ai/artifact/…")]
      : [field("name", item.name, "My app"), field("folder", item.folder, "/path/to/project"),
        field("command", item.command, "npm run dev -- --port $PORT"), field("stop", item.stop, "optional, e.g. docker compose stop"), field("port", item.port, "any free port"), field("path", item.path ?? "/", "/")]);
    this.fields.name.focus();
    cx.timer.after(300, () => this.fields.name.focus());
    this.handle = cx.focus_handle();
  }

  value(key) {
    return this.fields[key]?.value().trim() ?? "";
  }

  pickFolder() {
    this.pickId = `artifacts-${Date.now().toString(36)}`;
    openOverlay({ mod: "folder-picker", kind: "dialog", width: 320, props: { id: this.pickId, machine: this.machine, folder: this.value("folder") || null } });
  }

  takePick() {
    const r = shared("folder-picker.result");
    if (!this.pickId || r?.id !== this.pickId) return;
    this.pickId = null;
    if (r.folder) this.fields.folder.set_value(r.folder);
  }

  saveEditor(cx) {
    if (this.saving) return;
    const link = this.editor === "link";
    const name = this.value("name");
    const port = this.value("port");
    if (!name) return void (this.problem = "Give it a name.", cx.notify());
    if (link && !/^https?:\/\//.test(this.value("url"))) return void (this.problem = "The link needs to start with http:// or https://.", cx.notify());
    if (!link && (!this.value("folder") || !this.value("command"))) return void (this.problem = "Folder and command are needed.", cx.notify());
    if (!link && port && !/^\d{2,5}$/.test(port)) return void (this.problem = "The port is a number, or empty for any free port.", cx.notify());
    this.saving = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await updateRegistry((d) => {
          const list = link ? d.links : d.apps;
          const id = this.item.id ?? slug(name, new Set(list.map((x) => x.id)));
          const entry = link
            ? { id, name, url: this.value("url") }
            : { id, name, machine: this.machine, folder: this.value("folder"), command: this.value("command"),
              ...(this.value("stop") ? { stop: this.value("stop") } : {}), port: port ? Number(port) : null, path: this.value("path") || "/", ...(this.item.notes ? { notes: this.item.notes } : {}) };
          const at = list.findIndex((x) => x.id === id);
          if (at >= 0) list[at] = entry; else list.push(entry);
        });
        closeOverlay(props().overlay);
      } catch (e) {
        this.problem = String(e?.message ?? e);
        this.saving = false;
      }
      cx.notify();
    });
  }

  renderEditor() {
    this.takePick();
    const t = theme();
    const link = this.editor === "link";
    const input = (key) => Input.new(this.fields[key]).h(34).px(10).rounded(8).border_1().border_color(t.input)
      .bg(t.background).text_size(12.5).text_color(t.foreground);
    const labelled = (label, el, hint) => v_flex().gap(4)
      .child(div().text_size(11.5).font_medium().text_color(t.muted).child(label))
      .child(el)
      .when(Boolean(hint), (x) => x.child(div().text_size(11).text_color(t.dim).child(hint)));
    const button = (id, text, primary, action) => h_flex().id(id).h(32).px(14).items_center().rounded(8)
      .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(12.5).font_medium().cursor_pointer()
      .hover((s) => s.opacity(0.88)).on_click(action).child(text);
    const machinePicker = h_flex().gap(4).children(online().map((m) => {
      const on = (m.name ?? null) === this.machine;
      return div().id(`m-${m.name ?? "local"}`).px(9).py(4).rounded(6).border_1().cursor_pointer().text_size(12)
        .border_color(on ? t.accent : t.border).bg(on ? t.selected : t.raised).text_color(on ? t.foreground : t.muted)
        .on_click((_e, cx) => { this.machine = m.name ?? null; cx.notify(); })
        .child(machineLabel(m.name));
    }));
    const title = link ? (this.item.id ? "Edit link" : "Pin a link") : this.item.id ? `Edit ${this.item.name}` : this.item.name ? `Save ${this.item.name}` : "Add an app";
    return v_flex().id("artifacts-edit").track_focus(this.handle)
      .on_key_down((e, cx) => { if (e.key === "escape") { closeOverlay(props().overlay); cx.stop_propagation(); } })
      .w_full().p(18).gap(12).bg(t.popover).text_color(t.foreground)
      .child(h_flex().items_center()
        .child(div().flex_1().text_size(15).font_semibold().child(title))
        .child(div().text_size(11).text_color(t.dim).child("Esc")))
      .when(Boolean(this.item.notes), (el) => el.child(div().text_size(11.5).text_color(t.muted).child(`Claude: ${this.item.notes}`)))
      .child(labelled("Name", input("name")))
      .when(link, (el) => el.child(labelled("Link", input("url"))))
      .when(!link, (el) => el
        .child(labelled("Machine", machinePicker))
        .child(labelled("Folder", h_flex().gap(6).child(input("folder").flex_1())
          .child(button("pick", "Pick…", false, () => this.pickFolder()))))
        .child(labelled("Start command", input("command"), "Runs in the machine's login shell from the folder. $PORT holds the port."))
        .child(labelled("Stop command", input("stop"), "Runs before the start command's terminal is closed. Needed when that doesn't stop everything (docker compose)."))
        .child(h_flex().gap(10).items_start()
          .child(labelled("Port", input("port"), "Empty: a free port each time").w(200))
          .child(labelled("Open at", input("path")).flex_1())))
      .when(Boolean(this.problem), (el) => el.child(div().text_size(11.5).text_color(t.blocked).child(this.problem)))
      .child(h_flex().pt(4).gap(8).justify_end()
        .child(button("ed-cancel", "Cancel", false, () => closeOverlay(props().overlay)))
        .child(button("ed-save", this.saving ? "Saving…" : "Save", true, (_e, cx) => this.saveEditor(cx))));
  }
}

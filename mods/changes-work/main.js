import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar, v_virtual_list } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, watchFolder, theme, settings, window, props, shared, setShared, home } from "herdr";

// The panels share data in one VM, but their host tasks belong to separate copies.
const scans = globalThis[Symbol.for("herdr.repoStatus.v2")] ??= new Map();

async function repoStatus(root, on, { after, visiting, urgent, allowInactive }, cx, current) {
  const repo = JSON.stringify([on, root]), now = Date.now();
  for (const [key, scan] of scans) {
    if (scan.pollAt <= now || (!scan.pollAt && scan.task.is_done())) scans.delete(key);
  }
  while (current()) {
    let scan = scans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task.is_done();
    const reusable = scan?.status?.code === 0 && Date.now() < scan.pollAt
      && (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after))) {
      if (!allowInactive && window()?.active === false) return null;
      const next = {};
      next.task = cx.spawn(async cx => {
        await cx.sleep(25); // Let both listeners for a watch batch join before starting Git.
        if (!allowInactive && window()?.active === false) return;
        next.started = Date.now();
        try {
          next.status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd: root, on });
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now(), duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + delay;
          next.pollAt = finished + Math.max(10000, delay);
          if (next.status?.code !== 0 && scans.get(repo) === next) scans.delete(repo);
        }
      });
      scans.set(repo, next);
      scan = next;
    }
    // Resume through our own host task, so another copy's close cannot cancel our follow-up work.
    while (current() && !scan.pollAt && !scan.task.is_done()) await cx.sleep(50);
    if (!current()) return null;
    if (!scan.pollAt) continue; // The scanning copy closed or reloaded.
    return scan;
  }
  return null;
}

// herdr-chat's open chats: what each changed, by chat key.
const details = () => globalThis[Symbol.for("herdr-chat.details")];
// The repo and scope picked here or in the Context panel's Changes list, by pane.
const PINS = "changes-work:pins";
const name = (path) => path.split("/").pop();

function location() {
  const space = spaces().find((s) => s.active), f = focused(), all = panes(), chats = shared("herdr-chat:chats") ?? {};
  let pane = f?.pane ? all.find(p => p.pane === f.pane) : null;
  // A viewer or another pane without a folder: the chat beside it, if any.
  if (pane?.mod && !chats[pane.pane]) pane = all.find(p => p.tab === pane.tab && p.mod === "herdr-chat" && chats[p.pane]) ?? pane;
  const pin = pane ? shared(PINS)?.[pane.pane] : null;
  const chat = pane?.mod === "herdr-chat" ? chats[pane.pane] : null;
  if (chat) {
    const cwd = chat.cwd ?? (chat.machine ? null : chat.folder?.replace(/^~/, home())) ?? space?.folder;
    const repos = details()?.get(chat.key)?.repos ?? [];
    const choices = repos.map((r) => ({ root: r.root, info: r.paths ? r : null }));
    if (cwd && (!choices.length || (chat.branch && !choices.some((c) => cwd === c.root || cwd.startsWith(`${c.root}/`))))) choices.push({ root: cwd, info: null });
    const at = choices.find((c) => c.root === pin?.root) ?? choices[0];
    return { pane: pane.pane, cwd: at?.root, on: chat.machine ?? null, choices, info: at?.info ?? null, scope: pin?.scope, named: true };
  }
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  const cwd = pane?.cwd || f?.cwd || space?.folder;
  if (pin?.root && pin.cwd === (pane.cwd ?? null)) {
    const info = details()?.get(chats[pin.chat]?.key)?.repos?.find((r) => r.root === pin.root);
    return { pane: pane.pane, cwd: pin.root, on: pin.on, choices: [], info: info?.paths ? info : null, scope: pin.scope, named: true };
  }
  return { pane: pane?.pane ?? null, cwd, on, choices: [], info: null, scope: pin?.scope };
}
const SCOPES = [["chat", "This chat"], ["uncommitted", "Uncommitted"], ["branch", "Branch"]];
const scopeOf = (at) => (at.scope && (at.scope !== "chat" || at.info) ? at.scope : at.info ? "chat" : "uncommitted");
const ABOUT = {
  chat: "What this chat changed here, committed or not",
  uncommitted: "Everything not committed yet, whoever changed it",
  branch: "Everything since this branch left the default branch",
};
const EMPTY = { chat: "This chat hasn't changed anything here", uncommitted: "No uncommitted changes", branch: "Nothing beyond the default branch" };
const keyOf = (at) => JSON.stringify([at.cwd, at.on, scopeOf(at)]);
const key = () => keyOf(location());

function pick(at, change) {
  if (!at.pane) return;
  const live = new Set(panes().map((p) => p.pane));
  const pins = Object.fromEntries(Object.entries(shared(PINS) ?? {}).filter(([pane]) => live.has(pane)));
  setShared(PINS, { ...pins, [at.pane]: { ...pins[at.pane], ...change } });
}

// What a scope compares with: "branch" where it left the default branch, "chat" the last commit before the chat first touched the
// repo. herdr-chat's Context panel counts a chat's changes the same way.
const BASE_SH = `cd "$1" || exit 1
d=$(git symbolic-ref -q --short refs/remotes/origin/HEAD)
[ -n "$d" ] || for c in origin/main origin/master main master; do git rev-parse -q --verify "$c^{commit}" >/dev/null && d=$c && break; done
h=$(git rev-parse -q --verify HEAD); m=; [ -n "$d" ] && m=$(git merge-base HEAD "$d" 2>/dev/null)
if [ "$4" = branch ]; then b=$m; else
b=$(git rev-list -1 --first-parent --before="$2" HEAD 2>/dev/null)
[ "$3" = 1 ] && [ -n "$m" ] && [ "$m" != "$h" ] && { [ -z "$b" ] || git merge-base --is-ancestor "$b" "$m"; } && b=$m
[ -n "$b" ] || b=$(git hash-object -t tree /dev/null)
fi
printf %s "$b"`;
// Reads write nothing under .git (no index refresh or lock, no fsmonitor cookie):
// the folder watch would see it, and every refresh would start the next one.
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
const countLines = (text) => text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;
const wideGlyph = /[\p{Ideographic}\p{Emoji_Presentation}\p{Extended_Pictographic}\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6]/gu;

// Keep room for spacing marks and give wide glyphs at least two columns.
function displayColumns(text) {
  let columns = text.length;
  for (const glyph of text.match(wideGlyph) ?? []) {
    if (glyph.length === 1) columns++;
  }
  return columns;
}

// The diff was laid out for 11px text: 20px rows, 7px characters.
const rowHeight = size => Math.ceil(size * 1.8), charWidth = size => size * 0.64;

// Text draws a tab as nothing: pad each to the next 4-column stop.
const untab = (text) => text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4));

// Numbers each diff line once, so a frame only draws the rows on screen.
function diffRows(lines) {
  let old = 0, next = 0;
  return lines.map((line) => {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (match) { old = +match[1]; next = +match[2]; return { kind: "@", text: line }; }
    const kind = line[0];
    if (kind === "-") return { kind, number: old++, text: untab(line.slice(1)) || " " };
    if (kind === "+") return { kind, number: next++, text: untab(line.slice(1)) || " " };
    if (kind === " ") { old++; return { kind, number: next++, text: untab(line.slice(1)) || " " }; }
    return { kind: "", text: line };
  });
}

export default class Changes extends View {
  init(_props, cx) {
    this.files = []; this.rows = []; this.longest = 0; this.gutterChars = 4; this.message = ""; this.handle = cx.focus_handle();
    this.input = InputState.new({ placeholder: "Commit message" });
    this.input.on("change", (_e, cx) => {
      const hadMessage = Boolean(this.message.trim());
      this.message = this.input.value();
      if (hadMessage !== Boolean(this.message.trim())) cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.commit(cx));
    this.input.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    this.refresh(cx);
    cx.timer.every(500, cx => this.refreshIfDue(cx));
  }

  refreshIfDue(cx) {
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
    if (!active || this.loading || this.busy) return;
    const now = Date.now();
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refresh(cx);
  }

  watch(root, context, cx) {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async cx => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (paths.length && context.watch === watch && this.current(context)) {
            context.dirtyAt = Date.now() + 1;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  // One visit to a folder: results from an earlier visit to the same folder are stale too.
  current(context) {
    return this.context === context && key() === context.key;
  }

  refresh(cx, force = false) {
    const at = location(), { cwd, on } = at, scope = scopeOf(at), next = keyOf(at);
    const visiting = next !== this.context?.key;
    if (visiting) {
      this.context?.watch?.pending?.cancel();
      this.context = { key: next, on, dirtyAt: 0 }; this.root = null; this.files = []; this.open = null;
      this.setLines([]); this.message = ""; this.input.set_value(""); this.error = null; this.note = null; this.closed = false; this.limited = false;
      this.loading = false;
    }
    // A load left behind in another folder (a slow git, a read that never ends) must not hold this one.
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading || this.busy) return;
    if (force || (context.catchUp && !context.dirtyAt)) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: force || visiting || context.catchUp,
      allowInactive: force || visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        if (!this.current(context)) return;
        if (top?.code !== 0) { this.root = null; this.files = []; this.setLines([]); this.open = null; this.error = top ? "Not a git repository" : `Can't open ${cwd}${on ? ` on ${on}` : ""}`; return; }
        const root = top.stdout.trim(), git = (args) => exec("git", [...READ, ...args], { cwd: root, on });
        this.watch(root, context, cx);
        const scan = await repoStatus(root, on, request, cx, () => this.context === context);
        if (!scan || !this.current(context)) return;
        const { status, started, pollAt, watchAt } = scan;
        context.lastStatus = started;
        context.pollAt = pollAt;
        context.watchAt = watchAt;
        // A failed scan still answers the edit that asked for it: retrying at once would spin.
        if (context.dirtyAt <= started) context.dirtyAt = 0;
        if (scan.error) throw scan.error;
        if (status.code !== 0) throw new Error(status.stderr);
        if (request.urgent && request.after > started) context.catchUp = true;
        const entries = status.stdout.split("\0").filter(Boolean), shown = entries.slice(0, 1000);
        const tracked = shown.some(entry => !entry.startsWith("??"));
        if (scope !== "uncommitted") return await this.compare({ root, on, git, scope, entries, context });
        const hasHead = tracked && (await git(["rev-parse", "--verify", "HEAD"])).code === 0;
        const stats = {};
        const results = !tracked ? [] : hasHead ? [await git(["diff", "HEAD", "--numstat", "-z", "--no-renames"])] : [await git(["diff", "--cached", "--numstat", "-z", "--no-renames"]), await git(["diff", "--numstat", "-z", "--no-renames"])];
        for (const result of results) {
          if (result.code !== 0) throw new Error(result.stderr);
          for (const entry of result.stdout.split("\0")) {
            const [a, d, ...parts] = entry.split("\t");
            if (!parts.length) continue;
            const path = parts.join("\t"), old = stats[path] ?? { add: 0, del: 0 };
            stats[path] = { add: old.add + (Number(a) || 0), del: old.del + (Number(d) || 0), binary: a === "-" };
          }
        }
        const files = [];
        for (const entry of shown) {
          const xy = entry.slice(0, 2), path = entry.slice(3), fresh = xy === "??";
          const conflict = xy.includes("U") || xy === "AA" || xy === "DD";
          const s = conflict ? "U" : xy.includes("D") ? "D" : fresh || xy.includes("A") ? "A" : "M";
          const stat = stats[path] ?? { add: 0, del: 0 };
          files.push({ path, status: s, fresh, ...stat });
        }
        await this.show({ root, on, base: hasHead ? "HEAD" : null, files, limited: entries.length > 1000 }, context);
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  // Committed and uncommitted work since the scope's base.
  async compare({ root, on, git, scope, entries, context }) {
    const { info } = location(), paths = scope === "chat" && !info?.whole ? new Set(info?.paths) : null;
    const since = new Date(info?.since ?? Date.now()).toISOString();
    const base = (await exec("sh", ["-c", BASE_SH, "sh", root, since, info?.whole ? "1" : "0", scope], { on })).stdout.trim();
    if (!this.current(context)) return;
    if (!base) { this.root = root; this.files = []; this.open = null; this.setLines([]); this.error = "No default branch to compare with"; return; }
    const [stat, names] = await Promise.all(["--numstat", "--name-status"].map((how) => git(["diff", base, how, "-z", "--no-renames", "--no-ext-diff"])));
    for (const r of [stat, names]) if (r.code !== 0) throw new Error(r.stderr);
    const stats = new Map(stat.stdout.split("\0").filter(Boolean).map((entry) => { const [a, d, ...p] = entry.split("\t"); return [p.join("\t"), { add: Number(a) || 0, del: Number(d) || 0, binary: a === "-" }]; }));
    const files = [], list = names.stdout.split("\0");
    for (let i = 0; i + 1 < list.length; i += 2) files.push({ path: list[i + 1], status: "ADU".includes(list[i][0]) ? list[i][0] : "M", fresh: false, add: 0, del: 0, ...stats.get(list[i + 1]) });
    for (const entry of entries) if (entry.startsWith("??")) files.push({ path: entry.slice(3), status: "A", fresh: true, add: 0, del: 0 });
    const mine = paths ? files.filter((f) => paths.has(f.path)) : files;
    await this.show({ root, on, base, files: mine.slice(0, 1000), limited: mine.length > 1000 }, context);
  }

  async show({ root, on, base, files, limited }, context) {
    if (!this.current(context)) return;
    this.root = root; this.on = on; this.base = base; this.files = files; this.limited = limited; this.error = null;
    if (this.open && !files.some((f) => f.path === this.open)) { this.open = null; this.setLines([]); }
    // The first file's diff shows until you pick another.
    if (!this.open && !this.closed && files.length) this.open = files[0].path;
    if (this.open) {
      try { await this.load(this.open, context); }
      catch { if (this.current(context)) this.setLines(["Cannot preview this diff (too large or unreadable)"]); }
    }
  }

  async load(path, context) {
    const file = this.files.find((f) => f.path === path), root = this.root, on = this.on;
    if (!file) return;
    let lines;
    if (file.fresh || (!this.base && file.status === "A")) {
      const text = await readTextFile(`${root}/${path}`, { on }).catch(() => null);
      if (text === null) lines = ["Cannot preview this file (binary, too large, or unreadable)"];
      else if (text.includes("\0")) lines = ["Binary file · no text diff"];
      else {
        file.add = countLines(text);
        lines = [`@@ -0,0 +1,${file.add} @@`, ...text.slice(0, 400000).replace(/\n$/, "").split("\n").slice(0, 1500).map(l => `+${l}`)];
      }
    } else {
      const r = await exec("git", [...READ, "diff", ...(this.base ? [this.base] : []), "--no-ext-diff", "--no-textconv", "--no-color", "--", path], { cwd: root, on });
      if (r.code !== 0) throw new Error(r.stderr);
      const all = r.stdout.replace(/\n$/, "").split("\n"), first = all.findIndex((l) => l.startsWith("@@"));
      lines = first < 0 ? [file.binary ? "Binary file changed" : "No text diff available"] : all.slice(first);
    }
    if (this.current(context) && this.open === path) this.setLines(lines.slice(0, 1500).map(line => line.length > 4000 ? line.slice(0, 4000) + "… (line truncated)" : line));
  }

  setLines(lines) {
    this.rows = diffRows(lines);
    this.longest = Math.max(0, ...this.rows.map(row => displayColumns(row.text)));
    this.gutterChars = Math.max(4, String(Math.max(0, ...this.rows.map(row => row.number ?? 0))).length);
  }

  pick(path, cx) {
    this.open = this.open === path ? null : path; this.setLines([]); this.note = null;
    this.closed = !this.open;
    const context = this.context;
    if (this.open) cx.spawn(async (cx) => {
      try { await this.load(path, context); }
      catch (e) { if (this.current(context) && this.open === path) this.note = `Cannot preview this diff (too large or unreadable): ${e}`; }
      cx.notify();
    });
    cx.notify();
  }

  commit(cx) {
    if (scopeOf(location()) !== "uncommitted" || !this.message.trim() || !this.root || this.busy || this.loading || this.context?.key !== key()) return;
    const root = this.root, on = this.on, context = this.context, message = this.message.trim();
    this.busy = true; this.note = null;
    cx.spawn(async (cx) => {
      try {
        for (const args of [["add", "-A"], ["commit", "-m", message]]) {
          const r = await exec("git", args, { cwd: root, on });
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        }
        if (this.current(context)) { this.message = ""; this.input.set_value(""); }
      } catch (e) { if (this.current(context)) this.note = `Commit failed: ${e}`; }
      finally { this.busy = false; this.refresh(cx, true); cx.notify(); }
    });
    cx.notify();
  }

  gutter(size) { return Math.ceil(this.gutterChars * charWidth(size)) + 2; }

  diffRow({ kind, number, text }, t, size) {
    const height = rowHeight(size);
    if (kind === "@") return div().w_full().px(12).h(height).flex_none().truncate().bg(t.raised).text_color(t.dim).child(text);
    return h_flex().w_full().h(height).flex_none().gap(10).when(kind === "+", (e) => e.bg(t.ansi2 + "18")).when(kind === "-", (e) => e.bg(t.ansi1 + "18"))
      .child(div().w(this.gutter(size)).flex_none().text_right().text_color(t.dim).child(number === undefined ? "" : String(number)))
      .child(div().flex_1().min_w(0).truncate().child(text));
  }

  choice(id, label, on, t) {
    return div().id(id).px(8).h(22).flex().flex_none().max_w(220).items_center().rounded(6).text_size(11.5).cursor_pointer()
      .border_1().border_color(on ? t.accent : t.border).text_color(on ? t.foreground : t.muted).when(on, el => el.bg(t.selected)).hover(s => s.bg(t.hover))
      .child(div().truncate().child(label));
  }

  render(cx) {
    if (key() !== this.context?.key) this.refresh(cx);
    else this.refreshIfDue(cx);
    const t = theme(), size = settings().font_size, add = this.files.reduce((n, f) => n + f.add, 0), del = this.files.reduce((n, f) => n + f.del, 0);
    const at = location(), scope = scopeOf(at);
    const enabled = Boolean(this.message.trim() && this.root && !this.busy && !this.loading);
    const bare = props()?.bare === true;
    return v_flex().id("changes").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape" && this.typing) { this.typing = false; this.handle.focus(); cx.stop_propagation(); cx.notify(); }
      })
      .child(h_flex().h(bare ? 32 : 42).flex_none().px(14).gap(8).items_center()
        .when(bare, el => el.text_size(12.5))
        .when(!bare, el => el.border_b(1).border_color(t.border))
        .child((bare ? div().font_medium() : div().font_semibold()).min_w(0).truncate().child(at.named && at.cwd ? name(at.cwd) : "Changes"))
        .child(div().px(5).py(1).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted).child(`${this.files.length} files`))
        .child(div().flex_1()).child(div().text_size(11).text_color(t.ansi2).child(`+${add}`)).child(div().text_size(11).text_color(t.ansi1).child(`−${del}`)))
      .when(at.choices.length > 1, el => el.child(h_flex().flex_none().flex_wrap().px(14).pt(8).gap(6).children(at.choices.map((c, i) => this.choice(`repo-${i}`, name(c.root), c.root === at.cwd, t)
        .tooltip(c.root).on_click((_e, cx) => { pick(at, { root: c.root, on: at.on, scope: undefined }); cx.notify(); })))))
      .when(Boolean(at.pane), el => el.child(h_flex().flex_none().px(14).py(8).gap(6).children(SCOPES.filter(([id]) => id !== "chat" || at.info).map(([id, label]) => this.choice(`scope-${id}`, label, id === scope, t)
        .tooltip(ABOUT[id]).on_click((_e, cx) => { pick(at, { root: at.cwd, on: at.on, scope: id }); cx.notify(); })))))
      // overflow_y_scrollbar() wraps the list, so its flex sizing never reached the panel's layout.
      .child(div().flex_1().min_h(44).max_h(this.files.length * 28 + 12).relative().border_b(1).border_color(t.border)
        .child(v_flex().id("changes-list").absolute().inset_0().overflow_y_scroll().p(6).children(this.files.map((f) => {
        const parts = f.path.split("/"), name = parts.pop();
        return h_flex().id(`change-${f.path}`).h(28).flex_none().px(8).gap(8).items_center().rounded(7).cursor_pointer().when(this.open === f.path, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.pick(f.path, cx))
          .child(div().w(14).text_size(11).text_color(f.status === "A" ? t.ansi2 : f.status === "D" ? t.ansi1 : f.status === "U" ? t.ansi1 : t.blocked).child(f.status))
          .child(h_flex().flex_1().min_w(0).child(div().text_color(t.dim).truncate().child(parts.length ? parts.join("/") + "/" : "")).child(div().max_w(260).min_w(0).truncate().child(name)))
          .when(f.add > 0, (e) => e.child(div().text_size(11).text_color(t.ansi2).child(`+${f.add}`))).when(f.del > 0, (e) => e.child(div().text_size(11).text_color(t.ansi1).child(`−${f.del}`)));
      })).when(!this.files.length, (e) => e.child(div().p(8).text_color(t.dim).child(this.error || (this.loading ? "Loading changes…" : this.root ? EMPTY[scope] : "No folder")))))
        .child(Scrollbar.vertical("changes-list").absolute().inset_0()))
      .when(this.limited, el => el.child(div().px(12).py(4).text_size(11).text_color(t.dim).child("Showing the first 1,000 changed files")))
      .child(div().flex_1().min_h(0).relative().font_family(settings().font_family ?? "JetBrains Mono").text_size(size)
        .child(div().id("changes-diff-x").size_full().overflow_x_scrollbar()
          .child(div().w_full().min_w(Math.max(300, this.longest * charWidth(size) + this.gutter(size) + 20)).h_full().child(v_virtual_list("changes-diff", this.rows.length, rowHeight(size), (i) => String(i),
            (range) => this.rows.slice(range.start, range.end).map((row) => this.diffRow(row, t, size))).size_full())))
        .child(Scrollbar.vertical("changes-diff").viewport_from_layout().absolute().inset_0())
        .when(!this.open && this.files.length > 0, (e) => e.child(div().absolute().top(6).px(12).text_size(11).text_color(t.dim).child("Select a file to view its changes"))))
      .when(Boolean(this.note), (e) => e.child(div().px(10).pb(8).text_size(11).text_color(t.ansi1).child(this.note)))
      // A commit takes everything uncommitted, so it's only offered where all of that is listed.
      .when(scope === "uncommitted", el => el.child(h_flex().flex_none().p(10).gap(8).border_t(1).border_color(t.border)
        .child(div().id("commit-message").flex_1().min_w(0).h(32).px(10).flex().items_center().rounded(8).border_1().border_color(this.typing ? t.accent : t.border).cursor_text().on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Input.new(this.input).h_full().text_size(12).text_color(t.foreground)))
        .child(div().id("commit").h(32).px(14).flex().items_center().rounded(8).bg(enabled ? t.solid : t.raised).text_color(enabled ? t.solid_foreground : t.dim).text_size(12).when(enabled, (e) => e.cursor_pointer()).on_click((_e, cx) => this.commit(cx)).child(this.busy ? "Committing…" : "Commit"))));
  }
}

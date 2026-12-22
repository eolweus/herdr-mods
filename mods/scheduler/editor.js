// Editing a job the scheduler didn't make: its schedule, group and, for scheduled-chat scripts, where runs open.
import { div } from "gpui-kit";
import { v_flex, h_flex, InputState } from "gpui-base";
import { closeOverlay, exec, openOverlay, setShared, theme } from "herdr";
import { act, parseLaunchd, systemdCalendar } from "./jobs.js";
import { setSidebar } from "./claude.js";
import { button, chip, dialog, field, groupSection, hint, label, machineColor, sidebarSection } from "./ui.js";

const PRESETS = {
  systemd: ["*:0/15", "*:0/30", "hourly", "*-*-* 09:00", "Mon..Fri 09:00", "Sun 18:00"],
  launchd: ["every 30m", "every 1h", "daily 09:00", "Mon-Fri 09:00"],
  cron: ["*/30 * * * *", "0 * * * *", "0 9 * * *", "0 9 * * 1-5"],
};
const HINTS = {
  systemd: "systemd calendar: Mon..Fri 09:15, *:0/30 (every 30 min), daily, *-*-01 08:00. \"every 30m\" works too.",
  launchd: "every 30m / every 2h, daily 09:15, Mon-Fri 09:15, Sat,Sun 10:00.",
  cron: "Five cron fields: minute hour day month weekday.",
};
const WHERE = {
  systemd: "Saved as drop-ins next to the timer; the unit file stays as it is.",
  launchd: "Saved into the plist.",
  cron: "Saved into the crontab line.",
};

export function openJobEditor(job, groups) {
  openOverlay({ mod: "scheduler", kind: "dialog", width: 600, modal: true, props: { field: "job", edit: job, groups } });
}

export class JobEditor {
  constructor(p, cx) {
    const job = p.edit;
    this.p = p;
    this.job = job;
    this.groups = (p.groups ?? []).filter((g) => g !== job.tag);
    this.value = job.editable ?? "";
    this.sidebar = job.sidebar ?? null;
    this.error = null;
    this.preview = null;
    this.saving = false;
    this.schedule = InputState.new({ value: this.value });
    this.schedule.on("change", (_e, cx) => { this.value = this.schedule.value(); this.check(cx); cx.notify(); });
    this.schedule.on("submit", (_e, cx) => this.save(cx));
    this.group = InputState.new({ value: job.tag ?? "", placeholder: "No group" });
    this.schedule.focus();
    cx.timer.after(300, () => this.schedule.focus());
    this.check(cx);
  }

  // What the typed schedule means, before saving: systemd asks the machine itself.
  check(cx) {
    const job = this.job;
    const v = this.value.trim().replace(/[\r\n]/g, "");
    this.error = null;
    if (job.kind === "launchd") {
      const p = parseLaunchd(v);
      this.preview = p ? (p.key === "StartInterval" ? `Every ${p.value} seconds` : `At ${JSON.stringify(p.value)}`) : null;
      if (!p && v) this.error = "Not understood.";
      return;
    }
    if (job.kind === "cron") {
      const ok = /^(@\w+|(\S+\s+){4}\S+)$/.test(v);
      this.preview = ok ? `${v}  ${job.command}` : null;
      if (!ok && v) this.error = "Needs five fields.";
      return;
    }
    const nonce = (this.nonce ?? 0) + 1;
    this.nonce = nonce;
    cx.timer.after(350, (cx) => {
      if (nonce !== this.nonce) return;
      cx.spawn(async (cx) => {
        const r = await exec("sh", ["-c", `systemd-analyze calendar "$1" 2>&1 | sed -n 's/^ *\\(Normalized form\\|Next elapse\\): //p'`, "sh", systemdCalendar(v)], { on: job.machine, timeout: 30000 }).catch(() => null);
        if (nonce !== this.nonce) return;
        const lines = r?.stdout.trim().split("\n").filter(Boolean) ?? [];
        this.preview = lines.length === 2 ? `${lines[0]} · next ${lines[1]}` : null;
        this.error = lines.length === 2 || !v ? null : "systemd doesn't understand this.";
        cx.notify();
      });
    });
  }

  save(cx) {
    if (this.saving) return;
    const job = this.job;
    const v = this.value.trim().replace(/[\r\n]/g, "");
    const g = this.group.value().trim();
    let when = null;
    if (v && v !== (job.editable ?? "")) {
      when = job.kind === "systemd" ? systemdCalendar(v) : job.kind === "launchd" ? parseLaunchd(v) : `${v} ${job.command}`;
      if (!when) { this.error = "The schedule isn't understood."; return cx.notify(); }
    }
    if (g && !/^[\w.@ -]+$/.test(g)) { this.error = "Group: letters, digits, spaces and . - _ @ only."; return cx.notify(); }
    this.saving = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (when) await act(job, "schedule", when);
        if (g !== (job.tag ?? "")) await act(job, "group", g);
        if (job.sidebarId && this.sidebar !== (job.sidebar ?? null)) await setSidebar(job, this.sidebar);
        setShared("scheduler.changed", Date.now());
        closeOverlay(this.p.overlay);
      } catch (e) {
        this.error = String(e?.message ?? e);
        this.saving = false;
        cx.notify();
      }
    });
  }

  render(handle) {
    const t = theme();
    const job = this.job;
    return dialog(t, "job-edit", `Edit · ${job.name}`, this.p.overlay, handle)
      .child(h_flex().gap(14)
        .child(v_flex().gap(5).child(label(t, "Machine")).child(chip(t, "m-fixed", job.machine ?? "This computer", true, () => {}, machineColor(job.machine))))
        .child(v_flex().flex_1().min_w(0).gap(5).child(label(t, "Runs"))
          .child(div().h(30).px(10).flex().items_center().rounded(7).border_1().border_color(t.border).bg(t.raised)
            .child(div().truncate().text_size(12.5).text_color(t.muted).child(job.about || job.name)))))
      .child(v_flex().gap(5).child(label(t, "Schedule"))
        .child(h_flex().gap(8).items_center()
          .child(div().w(200).child(field(t, this.schedule, Boolean(this.error))))
          .child(h_flex().gap(5).flex_wrap().children(PRESETS[job.kind].map((p) => chip(t, `s-${p}`, p, false, (cx) => { this.schedule.set_value(p); this.value = p; this.check(cx); })))))
        .child(hint(t, this.error ?? this.preview ?? HINTS[job.kind], Boolean(this.error))))
      .child(groupSection(t, this.group, this.groups, job.tag ? null : job.group || null))
      .when(Boolean(job.sidebarId), (el) => el.child(sidebarSection(t, this, job.machine)))
      .child(h_flex().pt(4).gap(8).items_center()
        .child(div().flex_1().text_size(11).text_color(t.dim).child(WHERE[job.kind]))
        .child(button(t, "je-cancel", "Cancel", false, () => closeOverlay(this.p.overlay)))
        .child(button(t, "je-save", this.saving ? "Saving…" : "Save", true, (_e, cx) => this.save(cx))));
  }
}

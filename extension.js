/*
 * PlainTasks Bar — GNOME Shell extension showing a PlainTasks .todo in the top bar.
 * Copyright (C) 2026 jairhdez
 *
 * This program is free software: you can redistribute it and/or modify it
 * under the terms of the GNU General Public License as published by the Free
 * Software Foundation, either version 3 of the License, or (at your option)
 * any later version.
 *
 * This program is distributed in the hope that it will be useful, but WITHOUT
 * ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or
 * FITNESS FOR A PARTICULAR PURPOSE. See the GNU General Public License for
 * more details.
 *
 * You should have received a copy of the GNU General Public License along
 * with this program. If not, see <https://www.gnu.org/licenses/>.
 */

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {
    resolveTodoFilePath, ensureSeedTemplates, readTodo, parseTodo, markTaskDone,
} from './parser.js';

const DEBOUNCE_MS = 300;
const WRITE_SUPPRESS_MS = 900;
const BAR_WIDTH = 12;

const PERIODS = [
    {nick: 'today', label: 'Today'},
    {nick: 'week', label: 'This Week'},
    {nick: 'month', label: 'This Month'},
    {nick: 'global', label: 'All'},
];

// ---------------------------------------------------------------------------
// Pure date / formatting helpers (UI owns all period bucketing, SPEC §11)
// ---------------------------------------------------------------------------

function startOfDay(d) {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function isSameDay(a, b) {
    return a.getFullYear() === b.getFullYear()
        && a.getMonth() === b.getMonth()
        && a.getDate() === b.getDate();
}

// Monday–Sunday week containing `now` (SPEC §16.3).
function weekRange(now) {
    const start = startOfDay(now);
    const offset = (now.getDay() + 6) % 7; // 0 = Monday
    start.setDate(start.getDate() - offset);
    const end = new Date(start);
    end.setDate(end.getDate() + 7);
    return {start, end};
}

function inThisMonth(d, now) {
    return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
}

function pendingInPeriod(task, period, now) {
    if (period === 'global')
        return true;
    if (task.today)
        return true; // @today is due today → also within week/month
    if (!task.due)
        return false;
    if (period === 'today')
        return isSameDay(task.due, now);
    if (period === 'week') {
        const {start, end} = weekRange(now);
        return task.due >= start && task.due < end;
    }
    if (period === 'month')
        return inThisMonth(task.due, now);
    return false;
}

// A done task counts toward a period by its @done date (SPEC §6.3).
function doneInPeriod(task, period, now) {
    if (period === 'global')
        return true;
    if (!task.done)
        return false;
    if (period === 'today')
        return isSameDay(task.done, now);
    if (period === 'week') {
        const {start, end} = weekRange(now);
        return task.done >= start && task.done < end;
    }
    if (period === 'month')
        return inThisMonth(task.done, now);
    return false;
}

function bar(percent) {
    const clamped = Math.min(100, Math.max(0, percent));
    const filled = Math.round((clamped / 100) * BAR_WIDTH);
    return '▰'.repeat(filled) + '▱'.repeat(BAR_WIDTH - filled);
}

function formatRelative(mtimeSeconds, now) {
    if (!mtimeSeconds)
        return '';
    const deltaMin = Math.floor((now.getTime() / 1000 - mtimeSeconds) / 60);
    if (deltaMin < 1)
        return 'modified just now';
    if (deltaMin < 60)
        return `modified ${deltaMin} min ago`;
    const hours = Math.floor(deltaMin / 60);
    if (hours < 24)
        return `modified ${hours} h ago`;
    const days = Math.floor(hours / 24);
    return `modified ${days} d ago`;
}

function formatDoneDate(date) {
    if (!date)
        return '';
    return date.toLocaleString(undefined,
        {year: '2-digit', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'});
}

function truncate(text, max) {
    if (text.length <= max)
        return text;
    return `${text.slice(0, Math.max(1, max - 1))}…`;
}

function priorityClass(priority) {
    if (priority === 'critical')
        return 'plaintasks-prio-critical';
    if (priority === 'high')
        return 'plaintasks-prio-high';
    if (priority === 'low')
        return 'plaintasks-prio-low';
    return null;
}

// ---------------------------------------------------------------------------
// Panel indicator
// ---------------------------------------------------------------------------

const PlainTasksIndicator = GObject.registerClass(
    class PlainTasksIndicator extends PanelMenu.Button {
        _init(extension) {
            super._init(0.5, 'PlainTasks Bar');

            this._extension = extension;
            this._settings = extension.getSettings();
            this._model = null;
            this._readMeta = {etag: '', mtime: 0};
            this._period = this._settings.get_string('default-period');
            this._monitor = null;
            this._monitorId = 0;
            this._debounceId = 0;
            this._suppressUntil = 0;

            // Panel button: notes-with-check icon + compact label.
            const box = new St.BoxLayout({style_class: 'plaintasks-box'});
            const iconFile = Gio.File.new_for_path(
                `${extension.path}/icons/notes-check-symbolic.svg`);
            this._icon = new St.Icon({
                gicon: new Gio.FileIcon({file: iconFile}),
                style_class: 'system-status-icon',
            });
            this._label = new St.Label({
                text: '—',
                y_align: Clutter.ActorAlign.CENTER,
                style_class: 'plaintasks-label',
            });
            box.add_child(this._icon);
            box.add_child(this._label);
            this.add_child(box);

            // Dynamic section (header, period, progress, last done, list).
            this._section = new PopupMenu.PopupMenuSection();
            this.menu.addMenuItem(this._section);

            // Static actions.
            this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            const openItem = new PopupMenu.PopupMenuItem('Open in Sublime Text');
            openItem.connect('activate', () => this._openInSublime());
            this.menu.addMenuItem(openItem);
            const refreshItem = new PopupMenu.PopupMenuItem('Refresh');
            refreshItem.connect('activate', () => this._refresh());
            this.menu.addMenuItem(refreshItem);
            const prefsItem = new PopupMenu.PopupMenuItem('Preferences');
            prefsItem.connect('activate', () => this._extension.openPreferences());
            this.menu.addMenuItem(prefsItem);

            this._settingsChangedId = this._settings.connect('changed',
                (_s, key) => this._onSettingChanged(key));

            this._setupMonitor();
            this._refresh();
        }

        // -- file access -----------------------------------------------------

        _filePath() {
            return resolveTodoFilePath(this._settings);
        }

        _setupMonitor() {
            this._teardownMonitor();
            try {
                const file = Gio.File.new_for_path(this._filePath());
                this._monitor = file.monitor(Gio.FileMonitorFlags.NONE, null);
                this._monitorId = this._monitor.connect('changed',
                    () => this._onFileChanged());
            } catch (e) {
                logError(e, 'plaintasks-bar: could not set up file monitor');
            }
        }

        _teardownMonitor() {
            if (this._monitor) {
                if (this._monitorId)
                    this._monitor.disconnect(this._monitorId);
                this._monitor.cancel();
                this._monitor = null;
                this._monitorId = 0;
            }
        }

        _onFileChanged() {
            // Ignore the echo of our own write.
            if (GLib.get_monotonic_time() / 1000 < this._suppressUntil)
                return;
            if (this._debounceId)
                GLib.source_remove(this._debounceId);
            this._debounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, DEBOUNCE_MS, () => {
                this._debounceId = 0;
                this._refresh();
                return GLib.SOURCE_REMOVE;
            });
        }

        _onSettingChanged(key) {
            if (key === 'todo-file-name' || key === 'todo-file-path')
                this._setupMonitor();
            if (key === 'default-period')
                this._period = this._settings.get_string('default-period');
            this._refresh();
        }

        async _refresh() {
            const filePath = this._filePath();
            try {
                const {text, etag, mtime} = await readTodo(filePath);
                this._readMeta = {etag, mtime};
                this._model = parseTodo(text, {
                    filePath,
                    mtime,
                    etag,
                    countArchived: this._settings.get_boolean('count-archived'),
                });
                this._render();
            } catch (e) {
                // Structural error only — never file content.
                this._model = null;
                this._label.text = '—';
                this._section.removeAll();
                const item = new PopupMenu.PopupMenuItem(
                    `File not found:\n${filePath}`, {reactive: false});
                item.label.add_style_class_name('plaintasks-detail');
                this._section.addMenuItem(item);
            }
        }

        // -- writing ---------------------------------------------------------

        async _onToggleDone(task, group) {
            this._suppressUntil = GLib.get_monotonic_time() / 1000 + WRITE_SUPPRESS_MS;
            try {
                await markTaskDone(
                    this._filePath(), task.line, group.sectionLine, this._readMeta);
            } catch (e) {
                if (e.code === 'FILE_CHANGED')
                    log('plaintasks-bar: file changed underneath, reloading instead of writing');
                else
                    logError(e, 'plaintasks-bar: could not mark task done');
            }
            this._refresh();
        }

        _openInSublime() {
            if (!this._model)
                return;
            const cmd = this._settings.get_string('sublime-command') || 'subl';
            const argv = cmd.split(/\s+/).filter(Boolean).concat([this._filePath()]);
            try {
                Gio.Subprocess.new(argv, Gio.SubprocessFlags.NONE);
            } catch (e) {
                logError(e, 'plaintasks-bar: could not launch the editor');
            }
        }

        // -- rendering -------------------------------------------------------

        _render() {
            if (!this._model)
                return;
            const now = new Date();
            const m = this._model;
            this._section.removeAll();

            // Panel label: "<percent|fraction> · <pending in period>".
            this._label.text = this._panelLabel(now);

            // Header: file name + modified time.
            const fileName = GLib.path_get_basename(m.filePath);
            const header = new PopupMenu.PopupMenuItem(
                `${fileName} — ${formatRelative(m.mtime, now)}`, {reactive: false});
            header.label.add_style_class_name('plaintasks-header');
            this._section.addMenuItem(header);

            this._addPeriodSelector();

            // Progress bar: reflects the selected period (done vs. done+pending
            // within the period). 'global' uses the whole-file totals.
            const t = this._periodProgress(now);
            const barItem = new PopupMenu.PopupMenuItem(
                `${bar(t.percent)}  ${t.done}/${t.total} (${t.percent}%)`, {reactive: false});
            barItem.label.add_style_class_name('plaintasks-bar-line');
            this._section.addMenuItem(barItem);

            // Last done task.
            if (m.lastDone) {
                const last = new PopupMenu.PopupMenuItem(
                    `Last: ${truncate(m.lastDone.title, 40)} @done (${formatDoneDate(m.lastDone.date)})`,
                    {reactive: false});
                last.label.add_style_class_name('plaintasks-detail');
                this._section.addMenuItem(last);
            }

            this._section.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            this._addPendingList(now);
        }

        _panelLabel(now) {
            // 'global' (default): whole-file totals, constant across periods.
            // 'period': mirror the menu bar, reflecting the selected period.
            const scope = this._settings.get_string('panel-scope');
            const t = scope === 'period' ? this._periodProgress(now) : this._model.totals;
            const fmt = this._settings.get_string('panel-label-format');
            const pct = fmt === 'fraction' ? `${t.done}/${t.total}` : `${t.percent}%`;

            const pending = this._allPending();
            const anyDate = pending.some(task => task.today || task.due);
            let countText;
            if (pending.length === 0) {
                // Nothing open anywhere in scope → everything is completed.
                countText = 'all done';
            } else if (this._period === 'global' || !anyDate) {
                countText = `${pending.length} pending`;
            } else {
                const n = pending.filter(task => pendingInPeriod(task, this._period, now)).length;
                const word = {today: 'due today', week: 'due this week', month: 'due this month'}[this._period];
                countText = `${n} ${word}`;
            }
            return `${pct} · ${countText}`;
        }

        // The Archive: section counts toward pending/progress only when the
        // "count archived" setting is on — kept consistent with the file
        // totals computed in parseTodo (SPEC §7).
        _countArchived() {
            return this._settings.get_boolean('count-archived');
        }

        _allPending() {
            const countArchived = this._countArchived();
            const out = [];
            for (const g of this._model.projects) {
                for (const task of g.tasks) {
                    if (task.archived && !countArchived)
                        continue;
                    if (task.status === 'open')
                        out.push(task);
                }
            }
            return out;
        }

        _periodProgress(now) {
            // {done, total, percent} for the selected period. 'global' is the
            // whole-file total; the others count done/pending tasks that fall in
            // the period (done by @done date, pending by @due/@today).
            if (this._period === 'global')
                return this._model.totals;
            const countArchived = this._countArchived();
            let done = 0;
            let pending = 0;
            for (const g of this._model.projects) {
                for (const task of g.tasks) {
                    if (task.archived && !countArchived)
                        continue;
                    if (task.status === 'done' && doneInPeriod(task, this._period, now))
                        done++;
                    else if (task.status === 'open' && pendingInPeriod(task, this._period, now))
                        pending++;
                }
            }
            const total = done + pending;
            const percent = total > 0 ? Math.round((done / total) * 100) : 0;
            return {done, total, percent};
        }

        _addPeriodSelector() {
            const item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
            const row = new St.BoxLayout({style_class: 'plaintasks-period-box'});
            for (const p of PERIODS) {
                const btn = new St.Button({
                    label: p.label,
                    style_class: this._period === p.nick
                        ? 'plaintasks-period-button plaintasks-period-active'
                        : 'plaintasks-period-button',
                });
                btn.connect('clicked', () => {
                    this._period = p.nick;
                    this._settings.set_string('default-period', p.nick);
                    this._render();
                });
                row.add_child(btn);
            }
            item.add_child(row);
            this._section.addMenuItem(item);
        }

        _addPendingList(now) {
            // Build per-group pending lists for the current period, active first.
            // Archived groups follow the same count-archived rule as the totals.
            const countArchived = this._countArchived();
            const groups = this._model.projects
                .filter(g => countArchived || !g.archived)
                .map(g => ({
                    group: g,
                    tasks: g.tasks.filter(task =>
                        task.status === 'open' && pendingInPeriod(task, this._period, now)),
                }))
                .filter(entry => entry.tasks.length > 0);

            groups.sort((a, b) => (b.group.active === true) - (a.group.active === true));

            if (groups.length === 0) {
                const empty = new PopupMenu.PopupMenuItem('No pending tasks', {reactive: false});
                empty.label.add_style_class_name('plaintasks-detail');
                this._section.addMenuItem(empty);
                return;
            }

            const maxChars = this._settings.get_int('panel-title-max-chars');
            const descMax = this._settings.get_int('panel-desc-max-chars');
            const showTip = this._settings.get_boolean('show-description-tooltip');

            for (const {group, tasks} of groups) {
                const name = group.name || group.section || 'Tasks';
                const headerText = group.active ? `${name}  ●` : name;
                const ph = new PopupMenu.PopupMenuItem(headerText, {reactive: false});
                ph.label.add_style_class_name('plaintasks-project');
                if (group.active)
                    ph.label.add_style_class_name('plaintasks-project-active');
                this._section.addMenuItem(ph);

                for (const task of tasks)
                    this._addTaskRow(task, group, maxChars, showTip, descMax);
            }
        }

        _addTaskRow(task, group, maxChars, showDesc, descMax) {
            const item = new PopupMenu.PopupBaseMenuItem({reactive: true, can_focus: false});
            const taskBox = new St.BoxLayout({style_class: 'plaintasks-task-box', x_expand: true});

            const withDesc = showDesc && task.description;

            const check = new St.Button({
                label: '☐',
                style_class: 'plaintasks-check',
                // Align to the top when a description line follows, so the check
                // sits next to the title rather than centred over both lines.
                y_align: withDesc ? Clutter.ActorAlign.START : Clutter.ActorAlign.CENTER,
            });
            check.connect('clicked', () => this._onToggleDone(task, group));
            taskBox.add_child(check);

            // Title, with the description shown below it as a dimmed, wrapped
            // line (SPEC §8.2 plan B — replaces the fragile floating tooltip).
            const textCol = new St.BoxLayout({
                vertical: true,
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            const label = new St.Label({text: truncate(task.title, maxChars)});
            const cls = priorityClass(task.priority);
            if (cls)
                label.add_style_class_name(cls);
            textCol.add_child(label);

            if (withDesc) {
                // Note collapsed to a single dimmed line, truncated to the
                // configured length and ellipsized so it never expands the menu.
                const desc = new St.Label({
                    text: truncate(task.description.replace(/\s*\n\s*/g, ' '), descMax),
                    style_class: 'plaintasks-note',
                });
                desc.clutter_text.line_wrap = false;
                desc.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                textCol.add_child(desc);
            }
            taskBox.add_child(textCol);

            item.add_child(taskBox);
            this._section.addMenuItem(item);
        }

        destroy() {
            if (this._debounceId) {
                GLib.source_remove(this._debounceId);
                this._debounceId = 0;
            }
            this._teardownMonitor();
            if (this._settingsChangedId) {
                this._settings.disconnect(this._settingsChangedId);
                this._settingsChangedId = 0;
            }
            this._settings = null;
            this._model = null;
            super.destroy();
        }
    },
);

export default class PlainTasksBarExtension extends Extension {
    enable() {
        // First run: seed the template files in Documents if missing.
        try {
            ensureSeedTemplates(this.path, this.getSettings());
        } catch (e) {
            logError(e, 'plaintasks-bar: seeding failed');
        }
        this._indicator = new PlainTasksIndicator(this);
        // Agreed panel order, clock -> Quick Settings: claude-voice-control,
        // claude-meter, plaintasks-bar, net speed. Insert right after the
        // last of its left-side neighbors already in the panel (index 0
        // otherwise); load order does not matter, the order converges.
        const siblings = Main.panel._rightBox.get_children();
        let position = 0;
        for (const role of ['claude-voice-control', 'claude-meter']) {
            const container = Main.panel.statusArea[role]?.container;
            const index = container ? siblings.indexOf(container) : -1;
            if (index >= 0)
                position = Math.max(position, index + 1);
        }
        Main.panel.addToStatusArea('plaintasks-bar', this._indicator, position);
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}

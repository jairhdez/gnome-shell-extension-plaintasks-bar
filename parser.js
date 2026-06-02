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
 *
 * --------------------------------------------------------------------------
 * THE SINGLE DATA FRONTIER (SPEC §3): this is the ONLY module that touches the
 * user's .todo file, both reading and writing. No other file performs disk I/O
 * on user data, and nothing here ever logs file content — only structural
 * errors. Keep it that way.
 */

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

Gio._promisify(Gio.File.prototype, 'load_contents_async', 'load_contents_finish');
Gio._promisify(Gio.File.prototype, 'replace_contents_async', 'replace_contents_finish');

const SCISSORS = '✄';        // ✄
const BULLET_OPEN = '☐';     // ☐
const BULLET_DONE = '✔';     // ✔
const BULLET_CANCELLED = '✘'; // ✘

const PRIORITIES = new Set(['critical', 'high', 'low']);

// @tag or @tag(value); \s* before the paren lets "@done (date)" match too.
const TAG_RE = /@([A-Za-z_]+)(?:\s*\(([^)]*)\))?/g;

// ---------------------------------------------------------------------------
// Path resolution and first-run seeding
// ---------------------------------------------------------------------------

function documentsDir() {
    return GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOCUMENTS)
        || GLib.get_home_dir();
}

// Resolve the target .todo path: an absolute todo-file-path wins; otherwise it
// is <Documents>/<todo-file-name>. Documents is always resolved via XDG, never
// hardcoded, so it works regardless of locale.
export function resolveTodoFilePath(settings) {
    const abs = settings.get_string('todo-file-path');
    if (abs && abs.trim() !== '')
        return abs.trim();
    const name = settings.get_string('todo-file-name') || 'tasks.todo';
    return GLib.build_filenamev([documentsDir(), name]);
}

// First-run seeding (SPEC §4.2): if the target files are missing in Documents,
// copy them from the bundled templates/. Never overwrite an existing file.
// Only runs when no absolute todo-file-path override is set.
export function ensureSeedTemplates(extensionPath, settings) {
    if ((settings.get_string('todo-file-path') || '').trim() !== '')
        return;

    const docs = documentsDir();
    const mainName = settings.get_string('todo-file-name') || 'tasks.todo';
    const pairs = [
        ['tasks.todo', mainName],
        ['template.todo', 'template.todo'],
    ];

    for (const [srcName, destName] of pairs) {
        try {
            const dest = Gio.File.new_for_path(GLib.build_filenamev([docs, destName]));
            if (dest.query_exists(null))
                continue;
            const src = Gio.File.new_for_path(
                GLib.build_filenamev([extensionPath, 'templates', srcName]));
            if (!src.query_exists(null))
                continue;
            src.copy(dest, Gio.FileCopyFlags.NONE, null, null);
        } catch (e) {
            // Structural error only — never the file content.
            logError(e, `plaintasks-bar: could not seed template ${destName}`);
        }
    }
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

// Read the file asynchronously. Returns {text, etag, mtime} or throws.
// mtime is epoch seconds; etag may be '' on filesystems that lack it.
export async function readTodo(filePath) {
    const file = Gio.File.new_for_path(filePath);
    const [contents, etag] = await file.load_contents_async(null);
    const text = new TextDecoder().decode(contents);

    let mtime = 0;
    try {
        const info = file.query_info('time::modified',
            Gio.FileQueryInfoFlags.NONE, null);
        const dt = info.get_modification_date_time();
        if (dt)
            mtime = dt.to_unix();
    } catch (e) {
        // mtime is best-effort; the race check falls back to etag.
    }

    return {text, etag: etag || '', mtime};
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

function leadingIndentLevel(line) {
    const m = line.match(/^[\t ]*/);
    const ws = m ? m[0] : '';
    const tabs = (ws.match(/\t/g) || []).length;
    if (tabs > 0)
        return tabs;
    // Space-only fallback: ~4 spaces per level (SPEC §5.2; tab is canonical).
    return Math.floor(ws.length / 4);
}

function parseTags(text) {
    const tags = [];
    let m;
    TAG_RE.lastIndex = 0;
    while ((m = TAG_RE.exec(text)) !== null)
        tags.push({name: m[1].toLowerCase(), value: m[2] !== undefined ? m[2].trim() : null});
    return tags;
}

function stripTags(text) {
    return text.replace(TAG_RE, '').replace(/\s{2,}/g, ' ').trim();
}

// Parse a PlainTasks date: "YY-MM-DD HH:MM", "YY.MM.DD", optional time.
// 2-digit year expands to 2000+YY. Returns a local Date or null.
function parseDate(value) {
    if (!value)
        return null;
    const m = value.match(/(\d{2})[-.](\d{1,2})[-.](\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?/);
    if (!m)
        return null;
    const year = 2000 + parseInt(m[1], 10);
    const month = parseInt(m[2], 10) - 1;
    const day = parseInt(m[3], 10);
    const hour = m[4] !== undefined ? parseInt(m[4], 10) : 0;
    const min = m[5] !== undefined ? parseInt(m[5], 10) : 0;
    const d = new Date(year, month, day, hour, min, 0, 0);
    return isNaN(d.getTime()) ? null : d;
}

// Parse a @due value. Supports explicit dates plus the simple shortcuts
// @due(0) (today) and @due(+) (tomorrow); anything else → null (treated as
// no date → Global). `now` lets callers/tests pin the reference moment.
function parseDue(value, now) {
    if (value === null || value === undefined)
        return null;
    const v = value.trim();
    if (v === '')
        return null;
    if (v === '0' || v === 'today')
        return new Date(now.getFullYear(), now.getMonth(), now.getDate());
    if (v === '+') {
        const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        d.setDate(d.getDate() + 1);
        return d;
    }
    return parseDate(v);
}

function bulletStatus(trimmed) {
    if (trimmed.startsWith(BULLET_OPEN))
        return {status: 'open', rest: trimmed.slice(BULLET_OPEN.length).trim()};
    if (trimmed.startsWith(BULLET_DONE))
        return {status: 'done', rest: trimmed.slice(BULLET_DONE.length).trim()};
    if (trimmed.startsWith(BULLET_CANCELLED))
        return {status: 'cancelled', rest: trimmed.slice(BULLET_CANCELLED.length).trim()};
    let m = trimmed.match(/^\[\s?\]\s*/);            // [ ] or []
    if (m)
        return {status: 'open', rest: trimmed.slice(m[0].length).trim()};
    m = trimmed.match(/^\[[xX]\]\s*/);               // [x] or [X]
    if (m)
        return {status: 'done', rest: trimmed.slice(m[0].length).trim()};
    return null;
}

// Parse the label and @active flag out of a scissors separator line, e.g.
// "--- ✄ Project 1 @active --------" → {label: 'Project 1', active: true}.
function parseScissors(trimmed) {
    const idx = trimmed.indexOf(SCISSORS);
    let rest = idx === -1 ? '' : trimmed.slice(idx + SCISSORS.length);
    rest = rest.replace(/[\s-]+$/, '').trim(); // drop the decorative filler dashes
    const tags = parseTags(rest);
    const active = tags.some(t => t.name === 'active');
    const label = stripTags(rest);
    return {label, active};
}

// Parse the whole file text into the data model (SPEC §11). Pure: given the
// same text + options + now, returns the same model. `now` defaults to the
// real clock (allowed in the extension runtime, SPEC §5.7).
export function parseTodo(text, {filePath = '', mtime = 0, etag = '',
    countArchived = true, now = new Date()} = {}) {

    const lines = text.split('\n');

    let section = {label: null, active: false, line: null};
    let projectStack = [];   // [{level, name}]
    let lastTask = null;     // for attaching notes
    let inArchive = false;

    const groups = [];       // output projects[]
    const groupIndex = new Map();
    const allTasks = [];

    const currentProjectPath = () => projectStack.map(p => p.name).join(' / ');

    const groupFor = () => {
        const path = currentProjectPath();
        const name = path || section.label || '';
        const key = `${section.label || ''} ${path} ${section.line ?? ''}`;
        let g = groupIndex.get(key);
        if (!g) {
            g = {
                name,
                section: section.label,
                active: section.active,
                sectionLine: section.line,
                archived: inArchive,
                tasks: [],
            };
            groupIndex.set(key, g);
            groups.push(g);
        }
        return g;
    };

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();

        if (trimmed === '') {
            lastTask = null; // a blank line ends a note block
            continue;
        }

        // Scissors separator → new top-level project/section. Must START with
        // dashes (SPEC §5.5) so a task that merely mentions ✄ is not consumed.
        if (/^-{2,}/.test(trimmed) && trimmed.includes(SCISSORS)) {
            const {label, active} = parseScissors(trimmed);
            section = {label, active, line: i};
            projectStack = [];
            lastTask = null;
            inArchive = false;
            continue;
        }

        // Full-width / ASCII underscore divider → the Archive divider line.
        if (/^[_＿]{5,}$/.test(trimmed)) {
            lastTask = null;
            continue;
        }

        // Task line (Unicode bullet or ASCII fallback).
        const b = bulletStatus(trimmed);
        if (b) {
            const tags = parseTags(b.rest);
            let priority = null;
            let today = false;
            let due = null;
            let done = null;
            for (const t of tags) {
                if (PRIORITIES.has(t.name) && !priority)
                    priority = t.name;
                else if (t.name === 'today')
                    today = true;
                else if (t.name === 'due')
                    due = parseDue(t.value, now);
                else if (t.name === 'done')
                    done = parseDate(t.value);
            }
            const task = {
                status: b.status,
                title: stripTags(b.rest),
                description: null,
                priority,
                due,
                today,
                done,
                line: i,
                archived: inArchive,
            };
            groupFor().tasks.push(task);
            allTasks.push(task);
            lastTask = task;
            continue;
        }

        // Project title: any line ending in ':' that is not a task/scissors.
        if (trimmed.endsWith(':')) {
            const name = trimmed.replace(/:\s*$/, '').trim();
            const level = leadingIndentLevel(line);
            while (projectStack.length && projectStack[projectStack.length - 1].level >= level)
                projectStack.pop();
            projectStack.push({level, name});
            lastTask = null;
            if (name.toLowerCase() === 'archive')
                inArchive = true;
            continue;
        }

        // Otherwise it is a note: attach to the nearest preceding task.
        if (lastTask) {
            lastTask.description = lastTask.description
                ? `${lastTask.description}\n${trimmed}`
                : trimmed;
        }
    }

    // Totals (SPEC §7): cancelled excluded; archived counts only if enabled.
    let done = 0, pending = 0, cancelled = 0;
    let lastDone = null;
    for (const t of allTasks) {
        if (t.archived && !countArchived)
            continue;
        if (t.status === 'done') {
            done++;
            if (t.done && (!lastDone || t.done.getTime() > lastDone.date.getTime()))
                lastDone = {title: t.title, date: t.done};
        } else if (t.status === 'cancelled') {
            cancelled++;
        } else {
            pending++;
        }
    }
    const total = done + pending;
    const percent = total === 0 ? 0 : Math.round((done / total) * 100);

    return {
        filePath,
        mtime,
        etag,
        totals: {done, pending, cancelled, total, percent},
        lastDone,
        projects: groups,
    };
}

// ---------------------------------------------------------------------------
// Writing (SPEC §9.1) — interactive, line-targeted, atomic, race-checked.
// ---------------------------------------------------------------------------

function stamp(now) {
    const dt = GLib.DateTime.new_local(
        now.getFullYear(), now.getMonth() + 1, now.getDate(),
        now.getHours(), now.getMinutes(), 0);
    return dt.format('%y-%m-%d %H:%M');
}

function markLineDone(line, s) {
    let out = line.replace(new RegExp(`^(\\s*)(${BULLET_OPEN}|\\[\\s?\\])`), `$1${BULLET_DONE}`);
    if (out === line)
        return line; // not an open task; leave untouched
    if (!/@done\b/.test(out))
        out = out.replace(/\s*$/, '') + ` @done (${s})`;
    return out;
}

// Insert/remove @active on a scissors line, preserving the decorative dashes.
function setActiveOnScissors(line, active) {
    const ci = line.indexOf(SCISSORS);
    if (ci === -1)
        return line;
    const head = line.slice(0, ci + SCISSORS.length);
    const rest = line.slice(ci + SCISSORS.length);
    const tail = (rest.match(/[\s-]*$/) || [''])[0];
    let mid = rest.slice(0, rest.length - tail.length);
    mid = mid.replace(/\s*@active\b/g, '');
    if (active)
        mid = `${mid.replace(/\s+$/, '')} @active`;
    return head + mid + tail;
}

// Mark the task at taskLine as done in place and move @active to its section.
// `expected` = {etag, mtime} captured when the model was read; if the file
// changed underneath us (e.g. Sublime saved), we abort instead of clobbering.
export async function markTaskDone(filePath, taskLine, sectionLine, expected, now = new Date()) {
    const fresh = await readTodo(filePath);

    const etagChanged = expected.etag && fresh.etag && expected.etag !== fresh.etag;
    const mtimeChanged = expected.mtime && fresh.mtime && expected.mtime !== fresh.mtime;
    if (etagChanged || mtimeChanged) {
        const err = new Error('file-changed');
        err.code = 'FILE_CHANGED';
        throw err;
    }

    const lines = fresh.text.split('\n');
    if (taskLine < 0 || taskLine >= lines.length) {
        const err = new Error('line-out-of-range');
        err.code = 'LINE_OOR';
        throw err;
    }

    lines[taskLine] = markLineDone(lines[taskLine], stamp(now));

    // Move @active onto this task's scissors section, clear it elsewhere.
    if (sectionLine !== null && sectionLine !== undefined) {
        for (let i = 0; i < lines.length; i++) {
            if (lines[i].includes(SCISSORS))
                lines[i] = setActiveOnScissors(lines[i], i === sectionLine);
        }
    }

    const out = lines.join('\n');
    const file = Gio.File.new_for_path(filePath);
    const bytes = new TextEncoder().encode(out);
    await file.replace_contents_async(
        bytes, fresh.etag || null, false,
        Gio.FileCreateFlags.NONE, null);
}

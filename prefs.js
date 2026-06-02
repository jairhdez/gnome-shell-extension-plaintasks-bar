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

import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gio from 'gi://Gio';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {resolveTodoFilePath} from './parser.js';

const PERIODS = ['today', 'week', 'month', 'global'];
const PERIOD_LABELS = ['Today', 'This Week', 'This Month', 'All'];
const FORMATS = ['percent', 'fraction'];
const FORMAT_LABELS = ['Percentage (73%)', 'Fraction (95/129)'];
const SCOPES = ['global', 'period'];
const SCOPE_LABELS = ['Whole file (constant)', 'Selected period'];

// Open a native file chooser and write the picked absolute path into the
// "Absolute file path" row (which persists it to todo-file-path on change).
function chooseTodoFile(window, pathRow) {
    const dialog = new Gtk.FileDialog({title: 'Select your .todo file', modal: true});

    const todoFilter = new Gtk.FileFilter({name: 'PlainTasks (*.todo)'});
    todoFilter.add_pattern('*.todo');
    const anyFilter = new Gtk.FileFilter({name: 'All files'});
    anyFilter.add_pattern('*');
    const filters = new Gio.ListStore({item_type: Gtk.FileFilter});
    filters.append(todoFilter);
    filters.append(anyFilter);
    dialog.set_filters(filters);
    dialog.set_default_filter(todoFilter);

    const current = pathRow.get_text().trim();
    if (current)
        dialog.set_initial_file(Gio.File.new_for_path(current));

    dialog.open(window, null, (dlg, res) => {
        try {
            const file = dlg.open_finish(res);
            if (file)
                pathRow.set_text(file.get_path());
        } catch (e) {
            // Dismissed or cancelled — nothing to do.
        }
    });
}

function comboRow(title, subtitle, labels, values, settings, key) {
    const row = new Adw.ComboRow({
        title,
        subtitle,
        model: Gtk.StringList.new(labels),
    });
    const current = settings.get_string(key);
    const idx = Math.max(0, values.indexOf(current));
    row.set_selected(idx);
    row.connect('notify::selected', () => {
        settings.set_string(key, values[row.get_selected()]);
    });
    return row;
}

export default class PlainTasksBarPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        // Open tall enough that every group is visible without resizing.
        window.set_default_size(720, 950);

        const page = new Adw.PreferencesPage();
        window.add(page);

        // --- File ---
        const fileGroup = new Adw.PreferencesGroup({title: 'File'});
        page.add(fileGroup);

        const pathRow = new Adw.EntryRow({title: 'Todo file'});
        // Show the path actually in use: the stored override, or the resolved
        // default (Documents/tasks.todo). Set the text BEFORE connecting the
        // handler so prefilling the default does not itself persist a value —
        // todo-file-path stays empty (= "follow the default") until the user
        // picks or types one.
        const storedPath = settings.get_string('todo-file-path').trim();
        pathRow.set_text(storedPath || resolveTodoFilePath(settings));
        pathRow.connect('notify::text',
            () => settings.set_string('todo-file-path', pathRow.get_text()));

        const browseBtn = new Gtk.Button({
            icon_name: 'document-open-symbolic',
            valign: Gtk.Align.CENTER,
            tooltip_text: 'Choose a .todo file',
            css_classes: ['flat'],
        });
        browseBtn.connect('clicked', () => chooseTodoFile(window, pathRow));
        pathRow.add_suffix(browseBtn);
        fileGroup.add(pathRow);

        const cmdRow = new Adw.EntryRow({title: 'Editor command'});
        cmdRow.set_text(settings.get_string('sublime-command'));
        cmdRow.connect('notify::text',
            () => settings.set_string('sublime-command', cmdRow.get_text()));
        fileGroup.add(cmdRow);

        // --- Display ---
        const displayGroup = new Adw.PreferencesGroup({title: 'Display'});
        page.add(displayGroup);

        displayGroup.add(comboRow(
            'Default period', 'Period selected when the menu opens',
            PERIOD_LABELS, PERIODS, settings, 'default-period'));

        displayGroup.add(comboRow(
            'Panel progress scope', 'Whether the top-bar progress is the whole file or the selected period',
            SCOPE_LABELS, SCOPES, settings, 'panel-scope'));

        displayGroup.add(comboRow(
            'Panel percentage format', 'How the progress shows in the top bar',
            FORMAT_LABELS, FORMATS, settings, 'panel-label-format'));

        const maxRow = new Adw.SpinRow({
            title: 'Max title characters',
            subtitle: 'Titles longer than this are truncated with …',
            adjustment: new Gtk.Adjustment({
                lower: 10, upper: 200, step_increment: 1, page_increment: 10,
                value: settings.get_int('panel-title-max-chars'),
            }),
        });
        maxRow.connect('notify::value',
            () => settings.set_int('panel-title-max-chars', maxRow.get_value()));
        displayGroup.add(maxRow);

        const descRow = new Adw.SpinRow({
            title: 'Max description characters',
            subtitle: 'Descriptions are shown on a single line, truncated with …',
            adjustment: new Gtk.Adjustment({
                lower: 20, upper: 200, step_increment: 1, page_increment: 10,
                value: settings.get_int('panel-desc-max-chars'),
            }),
        });
        descRow.connect('notify::value',
            () => settings.set_int('panel-desc-max-chars', descRow.get_value()));
        displayGroup.add(descRow);

        const tipRow = new Adw.SwitchRow({
            title: 'Show task descriptions',
            subtitle: 'Show each task note as a dimmed line under its title',
        });
        settings.bind('show-description-tooltip', tipRow, 'active',
            Gio.SettingsBindFlags.DEFAULT);
        displayGroup.add(tipRow);

        // --- Counting ---
        const countGroup = new Adw.PreferencesGroup({title: 'Counting'});
        page.add(countGroup);

        const archRow = new Adw.SwitchRow({
            title: 'Count archived tasks',
            subtitle: 'Include the Archive: section in the done/total progress',
        });
        settings.bind('count-archived', archRow, 'active',
            Gio.SettingsBindFlags.DEFAULT);
        countGroup.add(archRow);
    }
}

# PlainTasks Bar

A GNOME Shell extension that reads a [PlainTasks](https://github.com/aziz/PlainTasks)
`.todo` file and shows, in the top bar:

- **Global progress** (`done/total`, `%`) — the same metric as PlainTasks' status bar.
- **Pending tasks grouped by project**, with priorities highlighted by color.
- A **period selector**: Today / This Week / This Month / All.
- The **last completed task** (`@done`).
- A button to **open the file in Sublime Text**.

Clicking a task's checkbox in the menu marks it `@done` in place (like `ctrl+D`
in Sublime) and removes it from the list.

## Screenshots

The menu with the **All** period selected, next to the same file in Sublime Text
— projects, sub-projects, notes and priority colors:

![Menu with the All period, showing the task list grouped by project](docs/menu-all.png)

The **Today** period filtering by `@due(0)`, and the preferences window:

![Today period and the preferences window](docs/prefs-today.png)

## Panel button

The top-bar label shows the global percentage and the pending count for the
selected period, e.g.:

```
[≡✓] 73% · 10 due today
```

The percentage is always global (it never changes with the period). The count
shows pending tasks due in the selected period; if no pending task has a date,
it falls back to the total number of pending tasks.

## Install

This extension is installed locally by symlink (it is not published to
extensions.gnome.org).

```bash
./install.sh
```

`install.sh` compiles the GSettings schema and symlinks the repo into
`~/.local/share/gnome-shell/extensions/plaintasks-bar@jairhdez`.

Then reload GNOME Shell:

- **X11:** `Alt+F2`, type `r`, Enter.
- **Wayland:** log out and back in.

Enable and open preferences:

```bash
gnome-extensions enable plaintasks-bar@jairhdez
gnome-extensions prefs plaintasks-bar@jairhdez
```

## The `.todo` file

By default the extension uses `<Documents>/tasks.todo` (Documents is
resolved via XDG, so it works in any locale). On first run, if that file is
missing, two starter templates are copied into Documents: `tasks.todo`
(the one you edit) and `template.todo` (a reference copy). Existing files are
never overwritten.

In the preferences you can point the extension at any `.todo` file: the **Todo
file** field shows the path in use and a button next to it opens a file chooser.
Leave it at the default to keep using `<Documents>/tasks.todo`. You can also set
the editor command and more there.

### Format

This extension targets the default PlainTasks format:

- Bullets: `☐` pending, `✔` done, `✘` cancelled (ASCII `[ ]` / `[x]` are also
  tolerated).
- **Projects** are lines ending in `:`, nested by **tab** indentation.
- **Scissors separators** `--- ✄ Name ---` divide top-level projects. A `@active`
  tag on a scissors line (`--- ✄ Project 1 @active ---`) pins that project to the
  top of the list; it moves to whichever project you last interacted with.
- **Notes** are plain indented lines under a task; they show as a dimmed line
  below the task title (truncated to one line), keeping the title itself short.
- **Tags**: `@critical` (red), `@high` (orange), `@low` (dimmed), `@today`,
  `@due(...)`, `@done (YY-MM-DD HH:MM)`.

### Period semantics

In typical use, pending tasks carry only priorities, not dates — so the global
progress bar (built from `@done`) is the reliable metric and stays global. The
period selector filters the pending list and the panel count by `@due`/`@today`.
Tasks without a date appear only under **All**. To make the period useful,
schedule pending tasks with `@due(...)` (the template shows how).

Supported `@due` forms in v1: explicit `@due(YY-MM-DD)` / `@due(YY-MM-DD HH:MM)`
and the shortcuts `@due(0)` (today) and `@due(+)` (tomorrow). Other forms are
recognized but treated as "no date".

## Privacy

The `.todo` file may contain sensitive information. `parser.js` is the only
module that touches it (read and write), everything stays local, there is no
network access, and file content is never logged.

## License

GPL-3.0-or-later. See [LICENSE](LICENSE).

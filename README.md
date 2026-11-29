# Daily Todos

Daily Todos replaces and extends the built-in `Daily notes` plugin. Unfinished to-dos roll into the next note with their headings and formatting intact, and scheduled tasks are added from the template. Older notes stay behind as a history you can search.

![](example/preview.gif)

## How to use

Fill in the settings, point the template setting at a note, then click the carrot icon in the sidebar or run **Open today's note**. If today's note exists, it is opened; otherwise a new one is created from the template.

See the [example template](example/daily_note.md) and the [settings walkthrough](example/settings.gif). The date format may include folders, such as `YYYY/MM-MMMM/YYYY-MM-DD`. The archive function does not remove directories, so nested archive formats are safe.

## Today and Yesterday notes

Enable **Use Today and Yesterday note names** to keep two files instead of one per day:

```
<New file directory>/Today.md
<New file directory>/Yesterday.md
```

* The first run creates `Today.md` from the template. If date-named notes already exist, unfinished to-dos are rolled in from the newest one. If today's date-named note exists, it is renamed to `Today.md`.
* On a new day, opening either file rolls the pair forward: the old `Today.md` becomes `Yesterday.md`, and a new `Today.md` is created. The previous `Yesterday.md` is replaced, or archived first if archiving is on.
* The plugin records which day `Today.md` represents, so rollover only happens when that day is no longer today.
* File names ignore the date format in this mode. `!today`, `!tomorrow` and `!yesterday` still follow the day each note represents. Habit streaks can only look back through `Yesterday.md`.

The setting is off by default.

## Startup and navigation

**Run on startup** performs the rollover when the vault opens. The nested **Open daily note on startup** option controls whether the new note is also opened and focused. **Run on startup** is off by default; **Open daily note on startup** is on by default and only applies when the parent option is enabled.

Four commands can be bound in **Settings > Hotkeys**:

* **Open yesterday's note** / **Open tomorrow's note** open those notes only if they already exist.
* **Go to previous daily note** / **Go to next daily note** open the nearest existing note before or after the active daily note, starting from today if the active file is not a daily note.

Dates are read from the note path, so navigation also works with nested date folders.

## Rolling behaviour

By default, unfinished to-dos are moved into the new note and removed from the previous one, while completed to-dos and the rest of the old note stay in place. Turn off **Move to-dos to the new note** to keep a copy in both notes.

* **Don't rollover todos from template** uses the template's copy when an unfinished to-do in the previous note matches one in the template. The comparison ignores the bullet, checkbox state and indentation; the remaining text must match.
* **Only !STREAK tagged Todos** narrows that rule to `!STREAK` lines, so habits stay template-driven while other to-dos roll over normally.

Excluded to-dos remain in the previous note with their children.

## Template macros

* `{{date}}`, `{{time}}` and `{{title}}` insert the current values. Moment formats are supported, for example `{{date:YYYY-MM-DD}}`.
* `{{previous_note}}` and `{{previous_note_path}}` link back to the previous note; they are blank when none exists.
* `{{next_note}}` and `{{next_note_path}}` are written into the previous note when a new note is made.
* `{{ obligate * * * }}` schedules a line using day-of-month, month and day-of-week fields, like cron. Step values such as `{{ obligate 1/3 * * }}` are supported.
* `{{ every ... }}` adds the following line when the date matches on any day between the previous note and today. It covers days, weekdays, months, weeks and years, for example `{{ every day }}`, `{{ every monday }}`, `{{ every 2 week }}`, `{{ every 3 month }}` and `{{ every year 2028 }}`.

The full syntax list is in the [example template](example/daily_note.md).

## Habit streaks

Add `!STREAK` to a to-do to replace the tag with a flame pill in reading view and live preview:

```markdown
- [ ] Wake early !STREAK
```

The tag may appear anywhere in the line, and a line containing only `!STREAK` still gets a pill. The habit name is the rest of the line, matched case-insensitively with whitespace collapsed. The count covers consecutive completed days ending today and updates as soon as a checkbox changes. Only `- [x]` counts; `- [-]` stops the streak just like an empty box.

Pill colours come from the active theme and can be changed with CSS snippets using `.habit-streak`.

## Due dates and times

Add a due token to a to-do line to get a coloured pill in reading view and live preview:

| You write | Meaning |
| --------- | ------- |
| `!2026-10-10` | exact date |
| `!10-12-2026` | exact date, day first |
| `!today` | the note's own date |
| `!tomorrow` | the day after the note's date |
| `!yesterday` | the day before the note's date |
| `!upcoming` | no fixed date yet |
| `!15:30` | due time on the note's date |

A date and a time can be used together on one line. Relative aliases follow the note's date rather than the current day, and are rewritten when a to-do rolls forward so the due day does not drift.

Checking a to-do adds the real completion date to a due date token and the real completion time to a due time token; unchecking removes them. To-dos without a due token use **Append completion date** (on by default) and **Append completion time** (off by default). Checking works from reading view, live preview, Vim replacements and direct typing.

**Due date text** selects exact date, relative, days countdown or relative countdown wording. **Due date text type** switches between `Due` and `Remaining`. **Re-arrange rollovered todos by due date** sorts rolled to-dos closest-first under each heading.

## Development

`npm install` installs dependencies, `npm run build` bundles `main.js`, and `npm run dev` rebuilds on change. Restart Obsidian or toggle the plugin to load changes. `npm version patch` (or `minor` / `major`) updates version files and creates a tag; `npm run release` builds and pushes it.

import {
	Notice,
	Plugin,
	PluginSettingTab,
	TFolder,
	TFile,
	MarkdownView,
	debounce,
	normalizePath
} from 'obsidian';
import type {
	App,
	Debouncer,
	MomentFormatComponent,
	Setting,
	SettingDefinition,
	SettingDefinitionGroup,
	SettingDefinitionItem,
	SettingDefinitionRender,
	TAbstractFile,
	WorkspaceLeaf
} from 'obsidian';
import type { Moment } from 'moment';

import {
	HEADING_REGEX_GLOBAL,
	OBLIGATION_REGEX,
	HABIT_TAG_REGEX,
	structurize,
	destructure,
	merge_structure,
	filter_structure,
	should_trigger_obligation,
	strip_frontmatter,
	split_lines,
	task_text,
	is_unfinished_line,
	drop_todos,
	collect_unfinished_task_texts,
	replace_section
} from "./note_utils";

import {
	register_habit_streaks,
	clear_streak_cache,
	refresh_live_preview_streaks
} from "./streaks";

import {
	register_due_pills,
	refresh_due_pills
} from "./due_pills";

import {
	sort_structure_by_due,
	pin_aliases_in_structure
} from "./due";

import {
	register_completion_annotations
} from "./completion";

import type { ObligatorSettings, Structure } from "./types";

const DEFAULT_SETTINGS: ObligatorSettings = {
	initial: "",
	terminal: "",
	date_format: "YYYY-MM-DD",
	template_path: "",
	note_path: "",
	rolling_notes: false,
	rolling_today_date: "",
	archive: false,
	archive_path: "",
	archive_date_format: "YYYY/MM-MMMM/YYYY-MM-DD",
	delete_empty_headings: true,
	keep_template_headings: true,
	run_on_startup: false,
	open_note_on_startup: true,
	keep_until_parent_complete: false,
	move_todos: true,
	dont_rollover_template: false,
	dont_rollover_only_habit: false,
	rearrange_by_due: true,
	due_date_text_type: "due",
	due_date_text: "relative",
	due_date_format: "MMM D, YYYY",
	append_completion_date: true,
	append_completion_time: false
};

type MomentSettingKey = "date_format" | "archive_date_format" | "due_date_format";

// A render definition may also carry `disabled`, which Obsidian honours even
// though the public type only declares it on action definitions.
type RenderSettingDefinition = SettingDefinitionRender & {
	disabled?: boolean | (() => boolean);
};

type SettingDefinitionInput = SettingDefinition | RenderSettingDefinition;

export default class Obligator extends Plugin {
	settings: ObligatorSettings = { ...DEFAULT_SETTINGS };
	refresh_reading_views?: Debouncer<[], void>;

	async onload(): Promise<void> {
		await this.loadSettings();

		const run_obligator = async (open_note = true): Promise<void> => {

			// ----------------------------------------------------------------
			// Basic logical overview
			// ----------------------------------------------------------------
			// 1. Check that all of the settings are correctly set, and
			//    initialize some basic values we'll need later.
			// 2. Switch to today's note if it already exists.
			// 3. Process the last note, if there is one.
			// 4. Process the template file.
			// 5. Merge the contents of the last note into the template.
			//    Do the last_note templates, archiving, and open the new file.
			// ----------------------------------------------------------------
			// Step 1
			// ----------------------------------------------------------------

			// Make sure the note path is set, if not, error.
			if (["", null].includes(this.settings.note_path)) {
				new Notice(`You must specify a note path in the settings.`);
				return;
			}

			// Make sure the note folder exists
			const NOTE_FOLDER = this.app.vault.getAbstractFileByPath(normalizePath(this.settings.note_path));
			if (NOTE_FOLDER == undefined) {
				new Notice(`The note path "${this.settings.note_path}" specified in the settings does not exist, aborting...`);
				return;
			}

			// Make sure that the template file exists. The declarative file
			// control stores the full path including the extension, while older
			// settings stored the path without it, so accept both.
			const template_path = this.settings.template_path;
			const TEMPLATE_FILE = template_path
				? this.app.vault.getAbstractFileByPath(template_path)
					|| this.app.vault.getAbstractFileByPath(`${template_path}.md`)
				: null;
			if (TEMPLATE_FILE == null) {
				if (!template_path) {
					new Notice(`You must specify a template file in the settings.`);
				} else {
					new Notice(`The template file "${template_path}" specified in the settings does not exist.`);
				}
				return;
			}
			if (!(TEMPLATE_FILE instanceof TFile)) {
				new Notice(`${template_path} is not a regular file! Aborting.`);
				return;
			}

			// Read the template contents here for checking. It will primarily
			// be used in step 4, though.
			let template_contents = await this.app.vault.read(TEMPLATE_FILE);

			// Make sure the initial / terminal settings are valid.
			if (!this.settings.initial) {
				this.settings.initial = "";
			}
			if (!this.settings.terminal) {
				this.settings.terminal = "";
			}
			await this.saveSettings();
			if (this.settings.terminal != "" && this.settings.initial != "") {
				const check_template_lines = template_contents.split('\n');
				const initial_index = check_template_lines.indexOf(this.settings.initial);
				const terminal_index = check_template_lines.indexOf(this.settings.terminal);
				if (terminal_index <= initial_index) {
					new Notice("The initial heading must preceed the terminal heading. Aborting.");
					return;
				}
			}


			// Make sure that the archive path is set if the archive option is on.
			if (this.settings.archive) {
				if (["", null].includes(this.settings.archive_path)) {
					new Notice("The archive path must be specified when the archive option is turned on, aborting.");
					return;
				}
			}

			// Make sure the default value is applied if it's left blank
			const NOW: Moment = window.moment();
			const DATE_FORMAT = this.settings.date_format || DEFAULT_SETTINGS.date_format;
			// In rolling mode the two notes always live directly in the note
			// folder and ignore the date format for their file names.
			const ROLLING = this.settings.rolling_notes;
			const NOTE_NAME = ROLLING ? "Today" : NOW.format(DATE_FORMAT);
			const YESTERDAY_PATH = normalizePath(`${this.settings.note_path}/Yesterday.md`);
			const ACTIVE_LEAF: WorkspaceLeaf = this.app.workspace.getLeaf();

			// ----------------------------------------------------------------
			// Step 2
			// Context: settings are valid
			// ----------------------------------------------------------------
			const NEW_NOTE_PATH = `${this.settings.note_path}/${NOTE_NAME}.md`;
			let output_file: TAbstractFile | null = this.app.vault.getAbstractFileByPath(NEW_NOTE_PATH);
			if (output_file != undefined && output_file instanceof TFile) {
				if (!ROLLING) {
					if (open_note) await ACTIVE_LEAF.openFile(output_file);
					return;
				}
				// Rolling mode: Today.md only counts as today's note when the
				// recorded day matches. Otherwise it is yesterday's note now and
				// is rolled below before a new Today.md is created.
				const recorded = this.stored_rolling_date();
				if (!recorded) {
					// A pre-existing Today.md without a recorded day is treated as
					// today's note, so enabling the mode never loses content.
					this.settings.rolling_today_date = NOW.format("YYYY-MM-DD");
					await this.saveSettings("rolling_today_date");
					if (open_note) await ACTIVE_LEAF.openFile(output_file);
					return;
				}
				if (recorded.isSame(NOW, "day")) {
					if (open_note) await ACTIVE_LEAF.openFile(output_file);
					return;
				}
			}

			// Rolling mode: when the mode is switched on after today's date-named
			// note was already created, adopt that note as Today.md instead of
			// starting from an empty template.
			if (ROLLING && !(output_file instanceof TFile)) {
				const todays_date_note = this.app.vault.getAbstractFileByPath(
					normalizePath(`${this.settings.note_path}/${NOW.format(DATE_FORMAT)}.md`)
				);
				if (todays_date_note instanceof TFile) {
					await this.app.fileManager.renameFile(todays_date_note, NEW_NOTE_PATH);
					this.settings.rolling_today_date = NOW.format("YYYY-MM-DD");
					await this.saveSettings("rolling_today_date");
					if (open_note) await ACTIVE_LEAF.openFile(todays_date_note);
					return;
				}
			}

			// ----------------------------------------------------------------
			// Step 3
			// Context: settings are valid, new note doesn't exist.
			// ----------------------------------------------------------------
			let last_note: TFile | null = null;
			let last_note_moment: Moment | null = null;
			// Today.md is only renamed once the new note is about to be created,
			// so an abort earlier in the run leaves it untouched.
			let pending_yesterday_rollover: TFile | null = null;
			// The final archival step is skipped when the previous note is one of
			// the two rolling files, since those stay in place by design.
			let archive_last_note = true;

			if (ROLLING) {
				const today_file = output_file instanceof TFile ? output_file : null;
				const yesterday_abstract = this.app.vault.getAbstractFileByPath(YESTERDAY_PATH);
				const yesterday_file = yesterday_abstract instanceof TFile ? yesterday_abstract : null;
				const recorded = this.stored_rolling_date();

				if (today_file && recorded) {
					// A new day has started: the old Today.md becomes Yesterday.md
					// when the new note is created below.
					last_note = today_file;
					last_note_moment = recorded;
					pending_yesterday_rollover = today_file;
					archive_last_note = false;
				} else if (yesterday_file) {
					// Today.md is missing, so start the new day from Yesterday.md.
					last_note = yesterday_file;
					last_note_moment = recorded
						? recorded.clone().subtract(1, "day")
						: NOW.clone().subtract(1, "day");
					archive_last_note = false;
				} else {
					// No rolling notes yet: pick up the newest date-named note so
					// switching the mode on keeps the rollover going.
					const latest = this.latest_note_before(NOW);
					if (latest) {
						last_note = latest.file;
						last_note_moment = latest.date;
					}
				}
			} else {
				const latest = this.latest_note_before(NOW);
				if (latest) {
					last_note = latest.file;
					last_note_moment = latest.date;
				}
			}

			let last_note_structure: Structure | null = null;
			let last_note_section_lines: string[] | null = null;
			let last_note_remaining_lines: string[] | null = null;

			if (last_note) {
				const last_note_content = await this.app.vault.read(last_note);
				const { lines: last_note_all_lines } = split_lines(last_note_content);
				const last_note_lines = strip_frontmatter(last_note_all_lines);
				let last_note_initial_index = last_note_lines.indexOf(this.settings.initial);
				if (this.settings.initial === "") {
					last_note_initial_index = 0;
				} else if (last_note_initial_index === -1) {
					new Notice(`${last_note.basename} does not contain the specified initial heading... aborting.`);
					return;
				}
				let last_note_terminal_index = last_note_lines.indexOf(this.settings.terminal, last_note_initial_index);
				if (this.settings.terminal === "") {
					last_note_terminal_index = last_note_lines.length;
				} else if (last_note_terminal_index === -1) {
					new Notice(`${last_note.basename} does not contain the specified terminal heading... aborting.`);
					return;
				}
				last_note_section_lines = last_note_lines.slice(last_note_initial_index, last_note_terminal_index);
				last_note_structure = structurize(last_note_section_lines);

				// The lines which should stay behind are worked out in step 5,
				// once the template tells us which to-dos are excluded from
				// rollover.
			}

			// ----------------------------------------------------------------
			// Step 4
			// Context: settings are valid, new note doesn't exist,
			//          last note has been processed
			// ----------------------------------------------------------------

			// ------------------------------------------------------------
			// {{ date }} macro
			// ------------------------------------------------------------
			template_contents = template_contents.replace(/{{\s*date:?(.*?)\s*}}/g, (_match: string, format: string) => {
				if (format) {
					return NOW.format(format);
				} else {
					// default format
					return NOW.format("YYYY-MM-DD");
				}
			});

			// ------------------------------------------------------------
			// {{ time }} macro
			// ------------------------------------------------------------
			template_contents = template_contents.replace(/{{\s*time:?(.*?)\s*}}/g, (_match: string, format: string) => {
				if (format) {
					return NOW.format(format);
				} else {
					// default format
					return NOW.format("HH:mm");
				}
			});

			// ------------------------------------------------------------
			// {{ title }} macro
			// ------------------------------------------------------------
			template_contents = template_contents.replace(/{{\s*title\s*}}/g, NOTE_NAME);

			// ------------------------------------------------------------
			// {{ previous_note }} and {{ previous_note_path }} macros
			// ------------------------------------------------------------
			if (last_note === null) {
				template_contents = template_contents.replace(/{{\s*previous_note\s*}}/g, "");
				template_contents = template_contents.replace(/{{\s*previous_note_path\s*}}/g, "");
			} else {
				// The old Today.md has not been renamed yet, but it will be
				// Yesterday.md by the time the new note exists.
				const previous_note_name = pending_yesterday_rollover ? "Yesterday" : last_note.basename;
				const previous_note_path = pending_yesterday_rollover ? YESTERDAY_PATH : last_note.path;
				template_contents = template_contents.replace(/{{\s*previous_note\s*}}/g, previous_note_name);
				template_contents = template_contents.replace(/{{\s*previous_note_path\s*}}/g, previous_note_path);
			}

			// ------------------------------------------------------------
			// {{ obligate }} macro
			// ------------------------------------------------------------
			const template_lines = template_contents.split('\n');
			const processed_lines: string[] = [];
			for (let i = 0; i < template_lines.length; i++) {
				const line = template_lines[i];
				// If this is an obligator line, then go ahead and run the
				// logic which deterimnes if we should now obligate
				if (OBLIGATION_REGEX.test(line)) {
					// Increment the iterator so we skip over the next line
					i++;
					let should_trigger = should_trigger_obligation(line, NOW);
					// If there is no source note, then we would only
					// trigger above.
					if (!should_trigger && last_note && last_note_moment) {
						// Walk forward from the source note date (+1) and
						// check every skipped date.
						let skipped_moment = last_note_moment.clone();
						while (skipped_moment.add(1, 'd').isBefore(NOW) && !should_trigger) {
							should_trigger = should_trigger_obligation(line, skipped_moment);
						}
					}
					if (should_trigger) {
						// This is the NEXT line, since we incremented the
						// iterator above. Reading past the end of an array
						// returns undefined rather than throwing, so this has
						// to be checked explicitly.
						if (i >= template_lines.length) {
							new Notice(`Template malformed, "${line}" must be followed by another line`);
							return;
						}
						processed_lines.push(template_lines[i]);
					}
					// Not an obligator line, so just add it.
				} else {
					processed_lines.push(line);
				}
			}

			let processed_initial_index = processed_lines.indexOf(this.settings.initial);
			if (this.settings.initial === "") {
				processed_initial_index = 0;
			} else if (processed_initial_index === -1) {
				new Notice(`${TEMPLATE_FILE.basename} does not contain the specified initial heading... aborting.`);
				return;
			}
			let processed_terminal_index = processed_lines.indexOf(this.settings.terminal);
			if (this.settings.terminal === "") {
				processed_terminal_index = processed_lines.length;
			} else if (processed_terminal_index === -1) {
				new Notice(`${TEMPLATE_FILE.basename} does not contain the specified terminal heading... aborting.`);
				return;
			}
			const template_structure = structurize(processed_lines.slice(processed_initial_index, processed_terminal_index));
			const OUTPUT_INITIAL_LINES = processed_lines.slice(0, processed_initial_index);
			const OUTPUT_TERMINAL_LINES = processed_lines.slice(processed_terminal_index);

			// To-dos which the template already provides are not rolled over
			// from the previous note; the template's own copy is used instead.
			// With "Only !STREAK tagged Todos" on, that applies to habit lines
			// only and every other to-do rolls over as usual. Matching is done
			// on the task text with the bullet, checkbox state and indentation
			// stripped, so yesterday's "- [x] Wake early !STREAK" still matches
			// the template's "- [ ] Wake early !STREAK".
			const template_task_texts = this.settings.dont_rollover_template
				? collect_unfinished_task_texts(template_structure, new Set<string>())
				: new Set<string>();

			const skip_rollover = (line: string): boolean => {
				if (template_task_texts.size === 0) return false;
				if (this.settings.dont_rollover_only_habit
					&& !HABIT_TAG_REGEX.test(line)) {
					return false;
				}
				const text = task_text(line);
				return text !== null && template_task_texts.has(text);
			};

			// ----------------------------------------------------------------
			// Step 5
			// Context: settings are valid, new note doesn't exist,
			//          last note has been processed,
			//          template has been processed
			// ----------------------------------------------------------------
			// Work out what the previous note keeps. To-dos which really move
			// are removed from it; the ones excluded from rollover stay behind
			// with everything nested under them.
			if (this.settings.move_todos && last_note_section_lines !== null) {
				last_note_remaining_lines = destructure(
					drop_todos(
						structurize(last_note_section_lines),
						(line) => is_unfinished_line(line) && !skip_rollover(line),
						(line) => is_unfinished_line(line) && skip_rollover(line)
					)
				);
			}

			// Keep the excluded to-dos out of the merge, so they don't appear
			// twice in the new note.
			if (last_note_structure) {
				last_note_structure = drop_todos(
					last_note_structure,
					(line) => is_unfinished_line(line) && skip_rollover(line)
				);
			}

			// Delete from last_note_structure only if this setting is true
			if (last_note_structure) {
				if (this.settings.keep_template_headings) {
					filter_structure(last_note_structure,
						this.settings.delete_empty_headings,
						this.settings.keep_until_parent_complete,
						this.settings.move_todos);
				}
				merge_structure(
					template_structure,
					last_note_structure
				);
			}

			// Freeze relative aliases (!today, !tomorrow, ...) coming from the
			// previous note to the calendar day they meant there, so a to-do
			// due today doesn't drift to "tomorrow" again in the new note.
			// This runs after the merge: to-dos copied verbatim are still the
			// same objects here, while to-dos the template already provides
			// keep the template's relative wording on purpose.
			if (last_note_structure && last_note_moment) {
				pin_aliases_in_structure(
					last_note_structure,
					last_note_moment.toDate(),
					NOW.toDate()
				);
			}

			// Delete from the merged structure is false
			if (!this.settings.keep_template_headings) {
				filter_structure(template_structure,
					this.settings.delete_empty_headings,
					this.settings.keep_until_parent_complete,
					this.settings.move_todos);
			}

			// Bring the closest due dates to the top of each heading.
			if (this.settings.rearrange_by_due) {
				sort_structure_by_due(template_structure, NOW.toDate());
			}

			const new_note_lines = OUTPUT_INITIAL_LINES.concat(destructure(template_structure)).concat(OUTPUT_TERMINAL_LINES);

			// Rolling mode: only now that the new note is ready does the old
			// Today.md become Yesterday.md. Archive or replace the old
			// Yesterday.md first so the rename has a free target.
			if (pending_yesterday_rollover) {
				const yesterday_abstract = this.app.vault.getAbstractFileByPath(YESTERDAY_PATH);
				if (yesterday_abstract instanceof TFile) {
					if (this.settings.archive && last_note_moment) {
						await this.archive_note(yesterday_abstract, last_note_moment.clone().subtract(1, "day"));
					}
					// Archival may have been skipped because the target exists;
					// the old Yesterday.md still has to make room for Today.md.
					if (this.app.vault.getAbstractFileByPath(YESTERDAY_PATH) instanceof TFile) {
						await this.app.fileManager.trashFile(yesterday_abstract);
					}
				}
				await this.app.fileManager.renameFile(pending_yesterday_rollover, YESTERDAY_PATH);
				pending_yesterday_rollover = null;
			}

			const directories = NEW_NOTE_PATH.split('/').slice(0, -1);
			for (let i = 1; i <= directories.length; i++) {
				const sub_path = directories.slice(0, i).join('/');
				const abstract = this.app.vault.getAbstractFileByPath(normalizePath(sub_path));
				if (abstract === null) {
					void this.app.vault.createFolder(sub_path);
				}
			}

			output_file = await this.app.vault.create(NEW_NOTE_PATH, new_note_lines.join('\n'));

			// Remember which day this Today.md represents, so the next run can
			// tell whether a new day has started.
			if (ROLLING) {
				this.settings.rolling_today_date = NOW.format("YYYY-MM-DD");
				await this.saveSettings("rolling_today_date");
			}

			// Open up the new file
			if (open_note && output_file != undefined && output_file instanceof TFile) {
				await ACTIVE_LEAF.openFile(output_file);
			}

			// Apply the next_note and next_note_path macros to the old file
			if (last_note instanceof TFile) {
				await this.app.vault.process(last_note, (data) => {
					let updated = data;
					if (this.settings.move_todos && last_note_remaining_lines !== null) {
						updated = replace_section(
							updated,
							this.settings.initial,
							this.settings.terminal,
							last_note_remaining_lines
						);
					}
					if (output_file instanceof TFile) {
						updated = updated.replace(/{{\s*next_note\s*}}/g, output_file.basename);
						updated = updated.replace(/{{\s*next_note_path\s*}}/g, output_file.path);
					}
					return updated;
				});
			}

			if (this.settings.archive && archive_last_note && last_note && last_note_moment) {
				await this.archive_note(last_note, last_note_moment);
			}

		};

		// A rollover renames and rewrites notes, so the ribbon, the command and
		// the automatic file-open check must never run two rollovers at once.
		let rollover_running = false;
		const rollover = async (open_note = true): Promise<void> => {
			if (rollover_running) return;
			rollover_running = true;
			try {
				await run_obligator(open_note);
			} finally {
				rollover_running = false;
			}
		};

		// This creates an icon in the left ribbon.
		// This function is called when the user clicks the icon.
		this.addRibbonIcon('carrot', `Open today's Daily Todos`, () => {
			void rollover();
		});

		// Add the command to open today's Obligator note
		this.addCommand({
			id: "obligator-run",
			name: "Open today's note",
			callback: () => rollover()
		});

		// Daily-note navigation. Yesterday and tomorrow only open notes that
		// already exist; previous and next walk to the nearest existing note.
		this.addCommand({
			id: "obligator-open-yesterday",
			name: "Open yesterday's note",
			callback: () => this.open_relative_day(-1)
		});
		this.addCommand({
			id: "obligator-open-tomorrow",
			name: "Open tomorrow's note",
			callback: () => this.open_relative_day(1)
		});
		this.addCommand({
			id: "obligator-previous-note",
			name: "Go to previous daily note",
			callback: () => this.open_neighbor_note(-1)
		});
		this.addCommand({
			id: "obligator-next-note",
			name: "Go to next daily note",
			callback: () => this.open_neighbor_note(1)
		});

		// In Today/Yesterday mode the two files have fixed names, so they can be
		// opened without the plugin: from the file explorer, a link or the quick
		// switcher. Roll the day forward whenever one of them is opened while the
		// recorded day is no longer today; otherwise the pair goes stale until
		// the user happens to run the command.
		const roll_if_stale = (file: TFile | null): void => {
			// Do not rewrite notes while the workspace is still restoring.
			if (!this.app.workspace.layoutReady) return;
			if (this.should_roll_on_open(file)) {
				void rollover();
			}
		};
		this.registerEvent(this.app.workspace.on('file-open', roll_if_stale));
		// Switching back to an already open note also counts as opening it,
		// which matters when Obsidian stays open across midnight.
		this.registerEvent(this.app.workspace.on('active-leaf-change', () => {
			roll_if_stale(this.app.workspace.getActiveFile());
		}));

		this.app.workspace.onLayoutReady(async () => {
			// A stale rolling note can be restored with the workspace, in which
			// case no file-open event fires for it. This is still a startup
			// rollover, so honour the "Open daily note on startup" sub-option
			// when "Run on startup" is enabled.
			if (this.should_roll_on_open(this.app.workspace.getActiveFile())) {
				void rollover(
					this.settings.run_on_startup ? this.settings.open_note_on_startup : true
				);
				return;
			}
			// Run obligator if the user has enabled the startup setting.
			if (this.settings.run_on_startup) {
				void rollover(this.settings.open_note_on_startup);
			}
		});

		// This adds a settings tab so the user can configure various aspects of the plugin
		this.addSettingTab(new ObligatorSettingTab(this.app, this));

		// Reading-view pills are drawn by markdown post-processors, which only
		// run when the note is rendered. Re-render open reading views when a
		// setting changes, debounced so typing a moment format does not
		// re-render every open note on each keystroke.
		this.refresh_reading_views = debounce<[], void>(() => {
			for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
				const view = leaf.view as MarkdownView;
				if (view && view.getMode?.() === "preview") {
					view.previewMode?.rerender(true);
				}
			}
		}, 150, true);

		// Habit streaks: render a pill next to !STREAK to-dos in reading view and
		// in live preview.
		register_habit_streaks(this);

		// Due date and due time pills: !2026-10-10, !today, !15:30 and friends
		// become coloured pills in reading view and live preview.
		register_due_pills(this);

		// Completion stamps: when a to-do is checked, append !duedate@compdate
		// (or !compdate@compdate if there is no due date). Unchecking removes
		// the marker again.
		register_completion_annotations(this);

		const invalidate_streaks = (): void => {
			clear_streak_cache();
			refresh_live_preview_streaks();
		};
		this.registerEvent(this.app.vault.on('modify', invalidate_streaks));
		this.registerEvent(this.app.vault.on('create', invalidate_streaks));
		this.registerEvent(this.app.vault.on('delete', invalidate_streaks));
		this.registerEvent(this.app.vault.on('rename', invalidate_streaks));

	}

	onunload(): void {
		this.refresh_reading_views?.cancel();
	}

	/** Every Markdown file under the daily-note folder, recursively. */
	find_all_notes(path: string): TFile[] {
		const abstract = this.app.vault.getAbstractFileByPath(normalizePath(path));
		let notes: TFile[] = [];
		if (abstract instanceof TFile && abstract.extension === "md") {
			notes.push(abstract);
		} else if (abstract instanceof TFolder) {
			for (const child of abstract.children) {
				notes = notes.concat(this.find_all_notes(`${path}/${child.name}`));
			}
		}
		return notes;
	}

	/**
	 * The newest date-named note before `now`, used as the rollover source when
	 * Today.md/Yesterday.md do not exist yet.
	 */
	latest_note_before(now: Moment): { file: TFile; date: Moment } | null {
		const date_format = this.settings.date_format || DEFAULT_SETTINGS.date_format;
		const notes = this.find_all_notes(this.settings.note_path);
		notes.sort((a, b) => {
			const a_name = a.path.slice(this.settings.note_path.length + 1);
			const b_name = b.path.slice(this.settings.note_path.length + 1);
			return window.moment(b_name, date_format).valueOf()
				- window.moment(a_name, date_format).valueOf();
		});
		for (const note of notes) {
			// Remove the ".md" extension
			const sub_path = note.path.slice(this.settings.note_path.length + 1).slice(0, -3);
			// The final boolean makes the moment parse in strict mode
			const note_moment = window.moment(sub_path, date_format, true);
			if (note_moment.isValid() && note_moment.isBefore(now, "day")) {
				return { file: note, date: note_moment };
			}
		}
		return null;
	}

	/** The day recorded for Today.md, or null when it has never been set. */
	stored_rolling_date(): Moment | null {
		if (!this.settings.rolling_today_date) return null;
		const date = window.moment(this.settings.rolling_today_date, "YYYY-MM-DD", true);
		return date.isValid() ? date : null;
	}

	/** The day Today.md currently represents (today when nothing is recorded). */
	rolling_today_moment(): Moment {
		return this.stored_rolling_date() || window.moment().startOf("day");
	}

	/**
	 * Whether opening `file` should roll a stale Today/Yesterday pair forward.
	 * Only the two rolling notes qualify, and only when the day recorded for
	 * Today.md is no longer the current day.
	 */
	should_roll_on_open(file: TFile | null): boolean {
		if (!file || !this.settings.rolling_notes || !this.settings.note_path) {
			return false;
		}
		const note_path = normalizePath(this.settings.note_path);
		if (file.path !== normalizePath(`${note_path}/Today.md`)
			&& file.path !== normalizePath(`${note_path}/Yesterday.md`)) {
			return false;
		}
		const recorded = this.stored_rolling_date();
		return recorded !== null && !recorded.isSame(window.moment(), "day");
	}

	/**
	 * The calendar day a daily note represents, read from its path. Date-named
	 * notes are parsed with the configured date format; rolling notes map
	 * Today.md to the recorded day and Yesterday.md to the day before.
	 * Returns null for files that are not daily notes.
	 */
	note_date_for_path(path: string): Moment | null {
		const note_path = normalizePath(this.settings.note_path);
		if (!note_path || !path.endsWith(".md")) {
			return null;
		}
		const prefix = note_path.endsWith("/") ? note_path : `${note_path}/`;
		if (!path.startsWith(prefix)) {
			return null;
		}
		if (this.settings.rolling_notes) {
			const today = this.rolling_today_moment();
			if (path === `${prefix}Today.md`) return today;
			if (path === `${prefix}Yesterday.md`) return today.clone().subtract(1, "day");
			return null;
		}
		const name = path.slice(prefix.length, -3);
		const date_format = this.settings.date_format || DEFAULT_SETTINGS.date_format;
		const date = window.moment(name, date_format, true);
		return date.isValid() ? date : null;
	}

	note_date(file: TFile): Moment | null {
		return this.note_date_for_path(file.path);
	}

	/** Move a note into the archive directory, creating its folders first. */
	async archive_note(file: TFile, date: Moment): Promise<boolean> {
		if (!this.settings.archive_path) {
			new Notice("The archive path must be specified when the archive option is turned on, archival skipped.");
			return false;
		}
		const format = this.settings.archive_date_format || DEFAULT_SETTINGS.archive_date_format;
		const archive_note_path = `${this.settings.archive_path}/${date.format(format)}.md`;
		try {
			const archive_directories = archive_note_path.split('/').slice(0, -1);
			for (let i = 1; i <= archive_directories.length; i++) {
				const sub_path = archive_directories.slice(0, i).join('/');
				const abstract = this.app.vault.getAbstractFileByPath(normalizePath(sub_path));
				if (abstract === null) {
					await this.app.vault.createFolder(sub_path);
				}
			}
			await this.app.fileManager.renameFile(file, archive_note_path);
			return true;
		} catch {
			new Notice(`A file called ${archive_note_path} already exists, archival skipped.`);
			return false;
		}
	}

	private has_note_path(): boolean {
		if (["", null].includes(this.settings.note_path)) {
			new Notice(`You must specify a note path in the settings.`);
			return false;
		}
		return true;
	}

	/**
	 * Open the daily note for a given day, if it exists. Returns whether the
	 * note was found.
	 */
	async open_note_for_date(date: Moment): Promise<boolean> {
		let note_path: string;
		if (this.settings.rolling_notes) {
			const today = this.rolling_today_moment();
			if (date.isSame(today, "day")) {
				note_path = `${this.settings.note_path}/Today.md`;
			} else if (date.isSame(today.clone().subtract(1, "day"), "day")) {
				note_path = `${this.settings.note_path}/Yesterday.md`;
			} else {
				return false;
			}
		} else {
			const date_format = this.settings.date_format || DEFAULT_SETTINGS.date_format;
			note_path = `${this.settings.note_path}/${date.format(date_format)}.md`;
		}
		const file = this.app.vault.getAbstractFileByPath(normalizePath(note_path));
		if (!(file instanceof TFile)) {
			return false;
		}
		await this.app.workspace.getLeaf(false).openFile(file);
		return true;
	}

	/** "Open yesterday's/tomorrow's note": only opens an existing note. */
	async open_relative_day(offset: number): Promise<void> {
		if (!this.has_note_path()) return;
		const date = window.moment().add(offset, "day");
		if (!await this.open_note_for_date(date)) {
			if (this.settings.rolling_notes) {
				new Notice(offset < 0
					? "No Yesterday note exists yet."
					: "Today/Yesterday mode only keeps a note for yesterday and today.");
			} else {
				const date_format = this.settings.date_format || DEFAULT_SETTINGS.date_format;
				new Notice(`No daily note exists for ${date.format(date_format)}.`);
			}
		}
	}

	/**
	 * The day to navigate from: the active daily note, or today when the
	 * active file isn't one.
	 */
	reference_date(): Moment {
		const active = this.app.workspace.getActiveFile();
		if (active) {
			const date = this.note_date(active);
			if (date) return date;
		}
		return window.moment();
	}

	/**
	 * "Go to previous/next daily note": opens the nearest existing daily note
	 * before (-1) or after (1) the reference day, falling back to today.
	 */
	async open_neighbor_note(direction: -1 | 1): Promise<void> {
		if (!this.has_note_path()) return;
		const reference = this.reference_date().clone().startOf("day");

		let best: { file: TFile; date: Moment } | null = null;
		for (const file of this.find_all_notes(this.settings.note_path)) {
			const date = this.note_date(file);
			if (!date) continue;
			const day = date.clone().startOf("day");
			if (direction < 0 ? !day.isBefore(reference) : !day.isAfter(reference)) {
				continue;
			}
			if (!best
				|| (direction < 0 ? date.isAfter(best.date) : date.isBefore(best.date))) {
				best = { file, date };
			}
		}

		if (best) {
			await this.app.workspace.getLeaf(false).openFile(best.file);
		} else {
			new Notice(direction < 0
				? "No earlier daily note found."
				: "No later daily note found.");
		}
	}

	async loadSettings(): Promise<void> {
		const data = await this.loadData() as (Partial<ObligatorSettings> & { due_pill_format?: string }) | null;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, data);
		// Migrate the old two-option "Due pill text" setting to the new
		// wording/type pair so existing vaults keep roughly the same pills.
		if (data && data.due_date_text === undefined && data.due_pill_format !== undefined) {
			const named = data.due_pill_format === 'named';
			this.settings.due_date_text = named ? 'relative' : 'countdown';
			this.settings.due_date_text_type = named ? 'due' : 'remaining';
		}
		delete this.settings.due_pill_format;
	}

	async saveSettings(changed_key?: string): Promise<void> {
		// Streak resolution only depends on where notes live and how their dates
		// are formatted. Cosmetic settings should not throw away the cache and
		// recompute streaks across the vault.
		const streak_keys = [
			"note_path",
			"date_format",
			"rolling_notes",
			"rolling_today_date",
			"archive",
			"archive_path",
			"archive_date_format"
		];
		if (changed_key === undefined || streak_keys.includes(changed_key)) {
			clear_streak_cache();
			refresh_live_preview_streaks();
		}
		refresh_due_pills();

		// Reading-view pills are drawn by markdown post-processors, so the notes
		// have to be re-rendered for changed settings to apply immediately.
		this.refresh_reading_views?.();

		await this.saveData(this.settings);
	}
}

class ObligatorSettingTab extends PluginSettingTab {
	plugin: Obligator;
	private _headingOptions: Record<string, string>;

	constructor(app: App, plugin: Obligator) {
		super(app, plugin);
		this.plugin = plugin;
		this._headingOptions = { "": "(none)" };
		void this.refreshHeadings();

		// The heading dropdowns are built from the template. Keep them in sync
		// while the template is edited instead of only refreshing them when the
		// plugin loads or the template path changes.
		this.plugin.registerEvent(this.app.vault.on('modify', (file) => {
			if (this.is_template(file)) void this.refreshHeadings();
		}));
	}

	private is_template(file: TAbstractFile): boolean {
		const template_path = this.plugin.settings.template_path;
		if (!template_path) return false;
		const path = normalizePath(template_path);
		return file.path === path || file.path === normalizePath(`${path}.md`);
	}

	async getHeadings(file_path: string): Promise<string[]> {
		if (!file_path) return [];
		let file = this.app.vault.getAbstractFileByPath(file_path);
		if (file === null) {
			file = this.app.vault.getAbstractFileByPath(`${file_path}.md`);
		}
		if (file === null || !(file instanceof TFile)) return [];
		const content = await this.app.vault.read(file);
		return Array.from(content.matchAll(HEADING_REGEX_GLOBAL), (match) => match[0]);
	}

	headingOptions(): Record<string, string> {
		const options: Record<string, string> = { "": "(none)", ...this._headingOptions };
		for (const key of ["initial", "terminal"] as const) {
			const value = this.plugin.settings[key];
			if (value && !options[value]) options[value] = value;
		}
		return options;
	}

	async refreshHeadings(): Promise<void> {
		try {
			const headings = await this.getHeadings(this.plugin.settings.template_path);
			this._headingOptions = {};
			for (const heading of headings) {
				this._headingOptions[heading] = heading;
			}
		} catch {
			this._headingOptions = {};
		}
		if (typeof this.update === "function") this.update();
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		const settings = this.plugin.settings as unknown as Record<string, unknown>;
		if (key === "initial" || key === "terminal") {
			settings[key] = value || "";
		} else {
			settings[key] = value;
		}
		await this.plugin.saveSettings(key);
		if (key === "template_path") {
			void this.refreshHeadings();
		}
		if (key === "rolling_notes" && typeof this.update === "function") {
			this.update();
		}
		// The startup sub-option is disabled while "Run on startup" is off, so
		// re-render when the parent toggle changes.
		if (key === "run_on_startup" && typeof this.update === "function") {
			this.update();
		}
	}

	renderMomentFormat(setting: Setting, key: MomentSettingKey, defaultFormat: string, sampleLabel: string): void {
		setting.controlEl.empty();
		let formatter!: MomentFormatComponent;
		setting.addMomentFormat((format) => {
			formatter = format
				.setDefaultFormat(defaultFormat)
				.setPlaceholder(defaultFormat)
				.setValue(this.plugin.settings[key] || defaultFormat)
				.onChange(async (value) => {
					this.plugin.settings[key] = value;
					await this.plugin.saveSettings(key);
				});
		});
		const sampleEl = setting.descEl.createEl("b", { cls: "u-pop" });
		formatter.setSampleEl(sampleEl);
		setting.descEl.append(
			"For syntax information, refer to the ",
			setting.descEl.createEl("a", {
				href: "https://momentjs.com/docs/#/displaying/format/",
				text: "moment documentation"
			}),
			setting.descEl.createEl("br"),
			sampleLabel,
			sampleEl
		);
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		const headings = this.headingOptions();
		// Every setting gets its own card. A parent setting and the settings that
		// depend on it share one card, so the relationship is obvious without
		// having to read every description.
		const card = (definition: SettingDefinitionInput): SettingDefinitionGroup => ({
			type: "group",
			cls: "obligator-setting-card",
			items: [definition],
		});
		const paired = (...definitions: SettingDefinitionInput[]): SettingDefinitionGroup => ({
			type: "group",
			cls: "obligator-setting-card obligator-paired-setting",
			items: definitions,
		});
		const section = (heading: string): SettingDefinitionItem => ({
			type: "group",
			cls: "obligator-setting-section",
			heading,
		});

		return [
			card({
				name: "New file directory",
				desc: "New daily notes will be placed here.",
				control: { type: "folder", key: "note_path" },
			}),
			card({
				name: "Use Today and Yesterday note names",
				desc: "Create two notes, Today.md and Yesterday.md, directly in the New file directory instead of date-named notes. When a new day starts, Today.md is renamed to Yesterday.md (the old Yesterday.md is replaced or archived) and a fresh Today.md is created from the template. The date format is not used for file names in this mode.",
				control: { type: "toggle", key: "rolling_notes" },
			}),
			card({
				name: "Date format",
				disabled: () => this.plugin.settings.rolling_notes,
				render: (setting) => this.renderMomentFormat(
					setting,
					"date_format",
					DEFAULT_SETTINGS.date_format,
					"Today's note would look like this: "
				),
			}),
      paired(
        {
          name: "Template file",
          desc: "New daily notes will use the template file specified. It must be a Markdown file.",
          control: {
            type: "file",
            key: "template_path",
            filter: (file) => file.extension === "md",
          },
        },
        {
          name: "Initial heading",
          desc: "The heading from the template which begins what Daily Todos will copy. Everything before this heading is ignored. If left blank, copying starts at the beginning of the file.",
          control: {
            type: "dropdown",
            key: "initial",
            options: headings,
            defaultValue: "",
            disabled: () => !this.plugin.settings.template_path
          },
        },
        {
          name: "Terminal heading",
          desc: "The heading from the template which ends what Daily Todos will copy. Everything after this heading is ignored. If left blank, copying continues to the end of the file.",
          control: {
            type: "dropdown",
            key: "terminal",
            options: headings,
            defaultValue: "",
            disabled: () => !this.plugin.settings.template_path
          },
        }
      ),
			paired(
				{
					name: "Run on startup",
					desc: "Run the rollover automatically when you open this vault, so today's note is ready even if you don't open it yourself.",
					control: { type: "toggle", key: "run_on_startup" },
				},
				{
					name: "Open daily note on startup",
					desc: "Open the daily note after the startup rollover. When disabled, the rollover still runs in the background.",
					control: {
						type: "toggle",
						key: "open_note_on_startup",
						disabled: () => !this.plugin.settings.run_on_startup,
					},
				}
			),
			section("Archive"),
			paired(
				{
					name: "Enable archival of old notes",
					desc: "Move the previous daily note into the archive directory when a new note is created. The note is renamed using the archive date format.",
					control: { type: "toggle", key: "archive" },
				},
				{
					name: "Archive directory",
					desc: "Archived notes will be moved here.",
					control: {
						type: "folder",
						key: "archive_path",
						disabled: () => !this.plugin.settings.archive,
					},
				},
				{
					name: "Archive date format",
					disabled: () => !this.plugin.settings.archive,
					render: (setting) => this.renderMomentFormat(
						setting,
						"archive_date_format",
						DEFAULT_SETTINGS.archive_date_format,
						"The archival path for today's note would look like this: "
					),
				}
			),
			section("Completion"),
			card({
				name: "Append completion date",
				desc: "Add the completion date (!@DD/MM/YY) to to-dos that have no due date or due time. To-dos that already have a due date or due time are always stamped with their completion date.",
				control: { type: "toggle", key: "append_completion_date" },
			}),
			card({
				name: "Append completion time",
				desc: "Add the completion time (!@HH:MM) to to-dos that have no due date or due time. To-dos that already have a due date or due time are always stamped with their completion time.",
				control: { type: "toggle", key: "append_completion_time" },
			}),
			section("Advanced"),
			paired(
				{
					name: "Delete empty headings",
					desc: "Delete headings that have no non-whitespace children when you create a new daily note. Turning this off leaves all headings untouched.",
					control: { type: "toggle", key: "delete_empty_headings" },
				},
				{
					name: "Don't delete headings from template",
					desc: "Prevent the setting above from deleting headings that are present in the template.",
					control: {
						type: "toggle",
						key: "keep_template_headings",
						disabled: () => !this.plugin.settings.delete_empty_headings,
					},
				}
			),
			card({
				name: "Only delete to-dos when parent is complete",
				desc: "Keep child to-dos until their parent and all of its children are checked.",
				control: { type: "toggle", key: "keep_until_parent_complete" },
			}),
			card({
				name: "Move to-dos to the new note",
				desc: "Remove rolled-over to-dos from the previous note once they have been added to the new note. When disabled, the previous note keeps its unfinished to-dos.",
				control: { type: "toggle", key: "move_todos" },
			}),
			paired(
				{
					name: "Don't rollover todos from template",
					desc: "If an unfinished to-do in the previous note has the same text as an unfinished to-do in the template, don't roll it over; the new note uses the template's copy instead.",
					control: { type: "toggle", key: "dont_rollover_template" },
				},
				{
					name: "Only !STREAK tagged todos",
					desc: "Apply the setting above to !STREAK tagged to-dos only. Every other to-do rolls over even when the template also contains it.",
					control: {
						type: "toggle",
						key: "dont_rollover_only_habit",
						disabled: () => !this.plugin.settings.dont_rollover_template,
					},
				}
			),
			card({
				name: "Re-arrange rolled-over todos by due date",
				desc: "Order to-dos by their due date within each heading in the new note, closest first. To-dos without a due date keep their original order after the dated ones.",
				control: { type: "toggle", key: "rearrange_by_due" },
			}),
			card({
				name: "Due date text type",
				desc: "Choose whether date pills read \"Due ...\" or describe the time remaining (\"... left\", \"... passed\"). Exact dates drop the \"Due\" prefix when set to Remaining.",
				control: {
					type: "dropdown",
					key: "due_date_text_type",
					defaultValue: "due",
					options: {
						due: "Due",
						remaining: "Remaining",
					},
				},
			}),
			paired(
				{
					name: "Due date text",
					desc: "Choose how due date pills are worded: an exact date, a relative name, a day count, or a relative countdown. Due time pills always show the time.",
					control: {
						type: "dropdown",
						key: "due_date_text",
						defaultValue: "relative",
						options: {
							exact: "Exact date (Due Jan 1, 2026)",
							relative: "Relative (Due Today, Due This Week, ...)",
							days: "Days countdown (Due in 67 Days)",
							countdown: "Relative countdown (Due in 2 Years, Overdue by 3 Days)",
						},
					},
				},
				{
					name: "Exact date format",
					desc: "Moment format used by exact date pills. The default is MMM D, YYYY.",
					disabled: () => this.plugin.settings.due_date_text !== "exact",
					render: (setting) => this.renderMomentFormat(
						setting,
						"due_date_format",
						DEFAULT_SETTINGS.due_date_format,
						"An exact date pill would look like this: "
					),
				}
			),
		];
	}
}

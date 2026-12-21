// The code editor: Monaco with one tab per open file. Files are read and saved through the main
// process, and follow changes made on disk (usually by an agent).
import { $, ask, baseName, call, fail, h, pathKey, relativePath, state, toast } from "/ui.js";

let monaco;
let editor;
/**
 * `{ path, name, model, bom, diskText, savedText, savedVersion, viewState, disk, noticeHidden, read, dirtyShown }`.
 * `diskText` is the last readable text on disk; `disk` is null, "changed", "deleted" or "unavailable".
 */
const tabs = [];
const opening = new Set();
const saves = new Map();
let renaming = null;
let active = null;
const activeListeners = new Set();

const isDirty = tab => tab.model.getAlternativeVersionId() !== tab.savedVersion;
function findTab(file) {
	const key = pathKey(file);
	return tabs.find(tab => pathKey(tab.path) === key);
}

/** Calls `listener(path | null)` whenever a different file becomes the visible one. */
export const onActiveFileChange = listener => activeListeners.add(listener);
export const activeFile = () => active?.path ?? null;
export const dirtyCount = () => tabs.filter(isDirty).length;
export const setEditorReadOnly = readOnly => editor?.updateOptions({ readOnly });

/** What the user is looking at, for the agent: `{ path, startLine, endLine, hasSelection }`. */
export function editorContext() {
	if (!active) return null;
	const selection = editor.getSelection();
	// A selection ending at column 1 does not include that last line.
	const endLine = selection.endColumn === 1 && selection.endLineNumber > selection.startLineNumber ? selection.endLineNumber - 1 : selection.endLineNumber;
	return { path: active.path, startLine: selection.startLineNumber, endLine, hasSelection: !selection.isEmpty() };
}

// ── Rendering ────────────────────────────────────────────────────────────────

function renderTabs() {
	$("tabs").replaceChildren(
		...tabs.map(tab => {
			const dirty = isDirty(tab);
			tab.dirtyShown = dirty;
			return h(
				"div",
				{
					class: `tab${tab === active ? " active" : ""}${dirty ? " dirty" : ""}`,
					role: "tab",
					title: `${relativePath(tab.path)}${dirty ? " (not saved)" : ""}`,
					onclick: () => activate(tab),
					onauxclick: event => event.button === 1 && closeTab(tab),
				},
				h("span", { class: "tab-name", text: tab.name }),
				h("button", {
					class: "tab-close",
					type: "button",
					text: dirty ? "●" : "×",
					title: "Close",
					onclick: event => {
						event.stopPropagation();
						closeTab(tab);
					},
				}),
			);
		}),
	);
	$("tabs").querySelector(".active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function renderStatus() {
	if (!active) {
		$("status-right").textContent = "";
		return;
	}
	const position = editor.getPosition();
	const languageId = active.model.getLanguageId();
	const language = monaco.languages.getLanguages().find(entry => entry.id === languageId)?.aliases?.[0] ?? languageId;
	$("status-right").textContent = `Line ${position.lineNumber}, Column ${position.column}  ·  ${language}  ·  ${active.model.getEOL() === "\r\n" ? "CRLF" : "LF"}`;
}

function renderNotice() {
	const state = !active?.noticeHidden && active?.disk;
	$("editor-notice").hidden = !state;
	if (!state) return;
	const changed = state === "changed";
	if (changed) $("notice-text").textContent = `${active.name} was changed on disk while you were editing it.`;
	else if (state === "deleted") $("notice-text").textContent = `${active.name} was deleted or moved. Saving puts it back.`;
	else $("notice-text").textContent = `${active.name} changed on disk and can no longer be shown here. Saving will replace it.`;
	$("notice-primary").textContent = changed ? "Load the new version" : "Close tab";
	$("notice-secondary").textContent = changed ? "Keep my version" : "Keep editing";
}

function render() {
	$("editor-empty").hidden = tabs.length > 0;
	$("editor-host").hidden = tabs.length === 0;
	renderTabs();
	renderNotice();
	renderStatus();
}

// ── Tabs ─────────────────────────────────────────────────────────────────────

function activate(tab, closing = false) {
	const changed = active !== tab;
	if (active && changed && !closing) active.viewState = editor.saveViewState();
	active = tab;
	editor.setModel(tab?.model ?? null);
	if (tab?.viewState) editor.restoreViewState(tab.viewState);
	render();
	if (changed) for (const listener of activeListeners) listener(tab?.path ?? null);
}

function watchEdits(tab) {
	tab.model.onDidChangeContent(() => {
		if (isDirty(tab) !== tab.dirtyShown) renderTabs();
	});
}

function addTab(file) {
	const model = monaco.editor.createModel(file.text, undefined, monaco.Uri.file(file.path));
	const tab = {
		path: file.path,
		name: baseName(file.path),
		model,
		bom: file.bom,
		diskText: file.text,
		savedText: file.text,
		savedVersion: model.getAlternativeVersionId(),
		viewState: null,
		disk: null,
		noticeHidden: false,
		read: null,
		dirtyShown: false,
	};
	watchEdits(tab);
	tabs.push(tab);
	return tab;
}

function removeTab(tab) {
	const index = tabs.indexOf(tab);
	if (index < 0) return;
	tabs.splice(index, 1);
	if (active === tab) {
		activate(tabs[Math.min(index, tabs.length - 1)] ?? null, true);
	} else {
		renderTabs();
	}
	tab.model.dispose();
}

async function closeTab(tab) {
	if (isDirty(tab)) {
		const discard = await ask({
			title: `Close ${tab.name} without saving?`,
			message: "The changes you made in this tab will be lost.",
			okLabel: "Close without saving",
			danger: true,
		});
		if (!discard) return;
	}
	removeTab(tab);
}

/** Opens `file` in a tab (or shows its tab), optionally at a 1-based line. */
export async function openFile(file, line) {
	let tab = findTab(file);
	if (!tab) {
		const request = { workspace: state.workspace, path: file };
		opening.add(request);
		let loaded, error;
		try {
			loaded = await call("fs.read", { path: file });
		} catch (err) {
			error = err;
		}
		// A rename can finish before the read or while we're waiting for its result.
		while (renaming) await renaming;
		opening.delete(request);
		if (request.workspace !== state.workspace || !request.path) return;
		if (request.path !== file) return openFile(request.path, line);
		if (error) return fail(error);
		if (loaded.missing) return toast(`${baseName(file)} was deleted or moved.`);
		if (loaded.binary) return toast(`${baseName(file)} is not a text file, so it can't be shown here.`);
		if (loaded.tooLarge) return toast(`${baseName(file)} is larger than 5 MB, which is too big to open here.`);
		tab = findTab(loaded.path) ?? addTab(loaded); // a second click may have opened it meanwhile
	}
	activate(tab);
	if (line) {
		const target = Math.min(line, tab.model.getLineCount());
		editor.setPosition({ lineNumber: target, column: 1 });
		editor.revealLineInCenter(target);
	}
	editor.focus();
}

export async function saveActive() {
	const tab = active;
	if (!tab) return;
	const { workspace } = state;
	// Snapshot at Save, but use the new path if a rename is already in flight.
	const { model, bom } = tab;
	const version = model.getAlternativeVersionId();
	const text = model.getValue();
	while (renaming) await renaming;
	if (workspace !== state.workspace) return;
	const { path } = tab;
	const key = pathKey(path);
	const previous = saves.get(key);
	async function write() {
		if (previous) await previous;
		if (workspace !== state.workspace) return;
		const replacing = tab.disk === "unavailable";
		if (replacing) {
			const replace = await ask({
				title: `Replace ${tab.name}?`,
				message: "The file on disk can no longer be shown here. Saving will replace it with the text in this tab.",
				okLabel: "Replace file",
				danger: true,
			});
			if (!replace || workspace !== state.workspace) return;
		}
		const read = tab.read;
		try {
			await call("fs.write", { path, text, bom });
		} catch (err) {
			if (workspace === state.workspace) fail(err);
			return;
		}
		if (tab.model.isDisposed()) return;
		// A renamed model has its own version sequence.
		const savedVersion = model === tab.model ? version : tab.model.getValue() === text ? tab.model.getAlternativeVersionId() : -1;
		Object.assign(tab, { savedVersion, savedText: text, diskText: text });
		// A replacement detected during this write still needs approval for the next save.
		if (replacing || tab.disk !== "unavailable") tab.disk = null;
		if (tab.read === read) tab.read = null;
		render();
	}
	const save = write();
	saves.set(key, save);
	try {
		await save;
	} finally {
		if (saves.get(key) === save) saves.delete(key);
	}
}

export function closeActive() {
	if (active) closeTab(active);
}

/** Drops every tab without asking; the caller has already confirmed unsaved work. */
export function closeAllTabs() {
	if (!tabs.length) return;
	const closing = tabs.splice(0);
	activate(null, true);
	for (const tab of closing) tab.model.dispose();
}

// ── Following the disk ───────────────────────────────────────────────────────

/** Replaces a tab's text with what is on disk, keeping undo history and the scroll position. */
function loadFromDisk(tab, text) {
	const view = tab === active ? editor.saveViewState() : null;
	tab.model.pushEditOperations([], [{ range: tab.model.getFullModelRange(), text }], () => null);
	if (view) editor.restoreViewState(view);
	Object.assign(tab, { savedVersion: tab.model.getAlternativeVersionId(), savedText: text, diskText: text, disk: null });
}

/** Reload only if this read still belongs to the tab and hasn't been superseded. */
async function refreshTab(tab, force = false) {
	const { model } = tab;
	// A watcher can supersede the request, but not the user's choice to reload.
	const read = { force: force || tab.read?.force };
	tab.read = read;
	let file;
	try {
		file = await call("fs.read", { path: tab.path });
	} catch (err) {
		if (read.force && !model.isDisposed() && tab.read === read) fail(err);
	}
	if (model.isDisposed() || tab.read !== read) return false;
	tab.read = null;
	if (!file || file.missing || file.binary || file.tooLarge) {
		const disk = file?.missing ? "deleted" : "unavailable";
		if (disk === tab.disk) return false;
		tab.disk = disk;
		tab.noticeHidden = false;
		return tab === active;
	}
	tab.bom = file.bom;
	// A readable file returning after an interruption may still conflict with the buffer.
	if (!read.force && file.text === tab.diskText && tab.disk !== "deleted" && tab.disk !== "unavailable") return false;
	tab.diskText = file.text;
	tab.noticeHidden = false;
	if (file.text === model.getValue()) {
		tab.savedVersion = model.getAlternativeVersionId();
		tab.savedText = file.text;
		tab.disk = null;
	} else if (!read.force && isDirty(tab)) {
		tab.disk = file.text === tab.savedText ? null : "changed";
	} else {
		loadFromDisk(tab, file.text);
	}
	return true;
}

/** `paths` are the files that changed on disk, or null when too many changed to list. */
export async function handleFsChange(paths) {
	if (!tabs.length) return;
	const changed = paths && new Set(paths.map(pathKey));
	let refresh = false;
	for (const tab of [...tabs]) {
		if (tab.model.isDisposed() || (changed && !changed.has(pathKey(tab.path)))) continue;
		if (await refreshTab(tab)) refresh = true;
	}
	if (refresh) render();
}

function within(key, prefix) {
	return key === prefix || key.startsWith(`${prefix}\\`) || key.startsWith(`${prefix}/`);
}

function affectedTabs(target) {
	const prefix = pathKey(target);
	return tabs.filter(tab => within(pathKey(tab.path), prefix));
}

/** Wait for writes to a file or subtree, including saves queued while earlier writes finish. */
export async function drainSaves(path, destination) {
	const { workspace } = state;
	const source = pathKey(path);
	for (;;) {
		let pending = renaming;
		if (!pending) {
			for (const [key, save] of saves) {
				if (within(key, source) || (destination && within(key, destination))) {
					pending = save;
					break;
				}
			}
		}
		if (!pending) return true;
		await pending;
		if (workspace !== state.workspace) return false;
	}
}

/** Finish writes under the old name before moving, and reserve the destination for the new models. */
export async function renamePath(from, name) {
	const { workspace } = state;
	const source = pathKey(from);
	const destination = pathKey(from.slice(0, -baseName(from).length) + name);
	if (!(await drainSaves(from, destination)) || workspace !== state.workspace) return false;
	if (source !== destination) {
		const conflict = tabs.find(tab => within(pathKey(tab.path), destination));
		if (conflict) {
			toast(`Close the open tab for ${relativePath(conflict.path)} before renaming ${baseName(from)}.`, "error");
			return false;
		}
	}
	renaming = call("fs.rename", { path: from, name }).catch(err => {
		if (workspace === state.workspace) fail(err);
	});
	const renamed = await renaming;
	renaming = null;
	if (!renamed || workspace !== state.workspace) return false;
	fileRenamed(from, renamed.path);
	return true;
}

/** Redirect pending reads after a move, or discard them after a deletion. */
function redirectOpens(from, to) {
	const source = pathKey(from);
	for (const request of opening) {
		if (request.workspace !== state.workspace || !request.path || !within(pathKey(request.path), source)) continue;
		request.path = to ? to + request.path.slice(from.length) : null;
	}
}

/** Follow a renamed file or folder, keeping each open buffer and its unsaved state. */
function fileRenamed(from, to) {
	redirectOpens(from, to);
	const affected = affectedTabs(from);
	if (!affected.length) return;
	for (const tab of affected) {
		const path = to + tab.path.slice(from.length);
		const dirty = isDirty(tab);
		const old = tab.model;
		const model = monaco.editor.createModel(old.getValue(), undefined, monaco.Uri.file(path));
		Object.assign(tab, { path, name: baseName(path), model, savedVersion: dirty ? -1 : model.getAlternativeVersionId(), viewState: null, read: null });
		if (tab.disk === "deleted") tab.disk = null;
		watchEdits(tab);
		if (tab === active) {
			editor.setModel(model);
			for (const listener of activeListeners) listener(path);
		}
		old.dispose();
	}
	render();
}

/** The Recycle Bin holds only saved versions. Keep unsaved buffers open. */
export function fileDeleted(target) {
	redirectOpens(target, null);
	for (const tab of affectedTabs(target)) {
		if (!isDirty(tab)) removeTab(tab);
		else {
			tab.read = null;
			tab.disk = "deleted";
			tab.noticeHidden = false;
			if (tab === active) renderNotice();
		}
	}
}

// ── Theme ────────────────────────────────────────────────────────────────────

/** Editor colours generated from the active theme's CSS tokens (all plain hex there). */
function paletteFromTokens(base) {
	const tokens = getComputedStyle(document.documentElement);
	const color = name => tokens.getPropertyValue(name).trim();
	const hex = name => color(name).slice(1);
	const syntax = (token, name, fontStyle) => ({ token, foreground: hex(name), fontStyle });
	return {
		base,
		inherit: true,
		rules: [
			syntax("", "--text"),
			syntax("comment", "--syn-comment", "italic"),
			syntax("keyword", "--syn-keyword"),
			syntax("tag", "--syn-keyword"),
			syntax("string", "--syn-string"),
			syntax("regexp", "--syn-string"),
			syntax("attribute.value", "--syn-string"),
			syntax("number", "--syn-number"),
			syntax("constant", "--syn-number"),
			syntax("type", "--syn-type"),
			syntax("attribute.name", "--syn-function"),
			syntax("string.key.json", "--syn-function"),
			syntax("delimiter", "--muted"),
		],
		colors: {
			"editor.background": color("--editor-bg"),
			"editor.foreground": color("--text"),
			"editorGutter.background": color("--editor-bg"),
			"editorLineNumber.foreground": color("--muted"),
			"editorLineNumber.activeForeground": color("--accent"),
			"editorCursor.foreground": color("--accent-3"),
			"editor.selectionBackground": color("--editor-selection"),
			"editor.inactiveSelectionBackground": color("--editor-line"),
			"editor.lineHighlightBackground": color("--editor-line"),
			"editor.lineHighlightBorder": "#00000000",
			"editorIndentGuide.background1": color("--border"),
			"editorIndentGuide.activeBackground1": color("--accent"),
			"editorWhitespace.foreground": color("--border"),
			"editorBracketMatch.border": color("--accent-2"),
			"editorBracketMatch.background": color("--editor-selection"),
			"editorWidget.background": color("--surface"),
			"editorWidget.border": color("--accent"),
			"editorSuggestWidget.background": color("--surface"),
			"editorSuggestWidget.border": color("--accent"),
			"editorSuggestWidget.selectedBackground": color("--surface-2"),
			"editorHoverWidget.background": color("--surface"),
			"editorHoverWidget.border": color("--accent"),
			"input.background": color("--code-bg"),
			"input.border": color("--border"),
			focusBorder: color("--accent"),
			"menu.background": color("--surface"),
			"menu.foreground": color("--text"),
			"menu.selectionBackground": color("--surface-2"),
			"menu.selectionForeground": color("--accent"),
			"scrollbarSlider.background": `${color("--border")}99`,
			"scrollbarSlider.hoverBackground": `${color("--accent")}66`,
			"scrollbarSlider.activeBackground": `${color("--accent")}99`,
			"editorOverviewRuler.border": "#00000000",
		},
	};
}

/** Re-colours the editor for a theme from themes.js; the theme must already be on <html>. */
export function applyEditorTheme(theme) {
	if (theme.editorFromTokens) {
		monaco.editor.defineTheme(`omp-${theme.id}`, paletteFromTokens(theme.editorBase));
		monaco.editor.setTheme(`omp-${theme.id}`);
	} else {
		monaco.editor.setTheme(theme.editorBase);
	}
	const fontFamily = getComputedStyle(document.documentElement).getPropertyValue("--font-editor").trim();
	editor.updateOptions({ fontFamily });
	// A bundled font may still be loading; the editor must re-measure once its glyphs are real.
	document.fonts.load(`13px ${fontFamily}`).then(() => monaco.editor.remeasureFonts());
}

// ── Setup ────────────────────────────────────────────────────────────────────

export async function initEditor() {
	// Absolute: language workers start from a blob URL, where a root-relative path is invalid.
	window.require.config({ paths: { vs: `${location.origin}/monaco/vs` } });
	monaco = await new Promise((resolve, reject) => window.require(["vs/editor/editor.main"], () => resolve(window.monaco), reject));
	// Monaco cancels its pending work when a model is swapped or disposed; that is not an error.
	window.addEventListener("unhandledrejection", event => {
		if (event.reason?.name === "Canceled") event.preventDefault();
	});

	editor = monaco.editor.create($("editor-host"), {
		model: null,
		automaticLayout: true,
		fontSize: 13,
		minimap: { enabled: false },
		scrollBeyondLastLine: false,
		renderWhitespace: "selection",
		fixedOverflowWidgets: true,
	});
	editor.onDidChangeCursorPosition(renderStatus);

	$("notice-primary").addEventListener("click", async () => {
		const tab = active;
		if (!tab) return;
		if (tab.disk !== "changed") return closeTab(tab);
		if (await refreshTab(tab, true)) render();
	});
	$("notice-secondary").addEventListener("click", () => {
		if (active) active.noticeHidden = true;
		renderNotice();
	});
	render();
}

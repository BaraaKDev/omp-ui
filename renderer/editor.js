// The code editor: Monaco with one tab per open file. Files are read and saved through the main
// process, and follow changes made on disk (usually by an agent).
import { $, ask, baseName, call, fail, h, pathKey, relativePath, toast } from "/ui.js";

let monaco;
let editor;
/**
 * `{ path, name, model, bom, diskText, savedVersion, viewState, disk, dirtyShown }`.
 * `diskText` is the file's text as last seen on disk; `disk` is null, "changed" or "deleted".
 */
const tabs = [];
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
	const state = active?.disk;
	$("editor-notice").hidden = !state;
	if (!state) return;
	const deleted = state === "deleted";
	$("notice-text").textContent = deleted
		? `${active.name} was deleted or moved. Saving puts it back.`
		: `${active.name} was changed on disk while you were editing it.`;
	$("notice-primary").textContent = deleted ? "Close tab" : "Load the new version";
	$("notice-secondary").textContent = deleted ? "Keep editing" : "Keep my version";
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
		savedVersion: model.getAlternativeVersionId(),
		viewState: null,
		disk: null,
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
		let loaded;
		try {
			loaded = await call("fs.read", { path: file });
		} catch (err) {
			fail(err);
			return;
		}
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
	const version = tab.model.getAlternativeVersionId();
	const text = tab.model.getValue();
	try {
		await call("fs.write", { path: tab.path, text, bom: tab.bom });
	} catch (err) {
		fail(err);
		return;
	}
	Object.assign(tab, { savedVersion: version, diskText: text, disk: null });
	render();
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
	Object.assign(tab, { savedVersion: tab.model.getAlternativeVersionId(), diskText: text, disk: null });
}

/** `paths` are the files that changed on disk, or null when too many changed to list. */
export async function handleFsChange(paths) {
	if (!tabs.length) return;
	const changed = paths && new Set(paths.map(pathKey));
	let refresh = false;
	for (const tab of [...tabs]) {
		if (changed && !changed.has(pathKey(tab.path))) continue;
		let file;
		try {
			file = await call("fs.read", { path: tab.path });
		} catch {
			tab.disk = "deleted";
			if (tab === active) refresh = true;
			continue;
		}
		if (!tabs.includes(tab) || file.text === undefined) continue;
		if (tab.disk === "deleted") {
			tab.disk = null;
			if (tab === active) refresh = true;
		}
		// Our own save also raises a change event; only text we have not seen yet is news.
		if (file.text === tab.diskText) continue;
		refresh = true;
		tab.diskText = file.text;
		if (file.text === tab.model.getValue()) {
			tab.savedVersion = tab.model.getAlternativeVersionId();
			tab.disk = null;
		} else if (isDirty(tab)) {
			tab.disk = "changed";
		} else {
			loadFromDisk(tab, file.text);
		}
	}
	if (refresh) render();
}

/** The explorer renamed a file: its tab follows, with its text and unsaved state intact. */
export function fileRenamed(from, to) {
	const tab = findTab(from);
	if (!tab) return;
	const dirty = isDirty(tab);
	const model = monaco.editor.createModel(tab.model.getValue(), undefined, monaco.Uri.file(to));
	const old = tab.model;
	Object.assign(tab, { path: to, name: baseName(to), model, savedVersion: dirty ? -1 : model.getAlternativeVersionId(), viewState: null, disk: null });
	watchEdits(tab);
	if (tab === active) {
		editor.setModel(model);
		for (const listener of activeListeners) listener(to);
	}
	old.dispose();
	render();
}

/** The explorer deleted a file or folder: tabs for it and for anything inside it close. */
export function fileDeleted(target) {
	const prefix = pathKey(target);
	for (const tab of [...tabs]) {
		const key = pathKey(tab.path);
		if (key === prefix || key.startsWith(`${prefix}\\`) || key.startsWith(`${prefix}/`)) removeTab(tab);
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
		if (tab.disk === "deleted") return removeTab(tab);
		try {
			const file = await call("fs.read", { path: tab.path });
			if (file.text !== undefined) loadFromDisk(tab, file.text);
		} catch (err) {
			fail(err);
		}
		render();
	});
	$("notice-secondary").addEventListener("click", () => {
		if (active) active.disk = null;
		renderNotice();
	});
	render();
}

// Window entry point: wires the panes together, switches folders, and runs menu commands.
import { anyAgentBusy, initAgents, onAgentEvent, openAgentDialog, refreshModels, showSession } from "/agents.js";
import { closeActive, closeAllTabs, dirtyCount, handleFsChange as refreshEditor, initEditor, saveActive, setEditorReadOnly } from "/editor.js";
import { handleFsChange as refreshExplorer, initExplorer, showWorkspace } from "/explorer.js";
import { initLayout, togglePane } from "/layout.js";
import { focusConsole, initConsole, mentionFile, onConsoleEvent, refreshFreedom, startNewChat, stopAgent } from "/console.js";
import { initHelpers, setAgentPaneVisible } from "/helpers.js";
import { resetCommands, setCommands } from "/slash.js";
import { initThemes, openThemePicker } from "/themes.js";
import { $, ask, baseName, call, fail, h, plural, setModels, setTitle, state, toast } from "/ui.js";

/** Keyboard shortcuts, owned by the page so they work the same whatever has focus. */
const SHORTCUTS = {
	"ctrl+o": "open-folder",
	"ctrl+s": "save",
	"ctrl+w": "close-tab",
	"ctrl+b": "toggle-explorer",
	"ctrl+`": "toggle-terminal",
	"ctrl+alt+b": "toggle-agent",
	"ctrl+shift+n": "new-agent",
	"ctrl+l": "focus-chat",
	"ctrl+shift+backspace": "stop-agent",
	"ctrl+shift+t": "pick-theme",
	"ctrl+=": "zoom-in",
	"ctrl+shift++": "zoom-in",
	"ctrl+-": "zoom-out",
	"ctrl+0": "zoom-reset",
};

function renderRecent() {
	$("recent").hidden = !state.recent.length;
	$("recent-list").replaceChildren(
		...state.recent.map(dir =>
			h(
				"button",
				{ class: "recent-item", type: "button", onclick: () => switchFolder(() => call("workspace.open", { dir })) },
				h("b", { text: baseName(dir) }),
				h("span", { text: dir }),
			),
		),
	);
}

/** Shows a session from the main process: the open folder (if any), its agents, the models. */
function applySession(session) {
	state.workspace = session.workspace;
	state.recent = session.recent;
	state.agents = new Map(session.agents.map(agent => [agent.id, agent]));
	setModels(session);
	resetCommands();
	$("start").hidden = Boolean(state.workspace);
	$("ide").hidden = !state.workspace;
	$("status-left").textContent = state.workspace?.root ?? "";
	if (!state.workspace) setTitle("");
	renderRecent();
	closeAllTabs();
	showWorkspace();
	showSession();
}

/** Asks before unsaved edits are thrown away. `action` names what is about to happen. */
async function confirmLosingEdits(action) {
	const unsaved = dirtyCount();
	if (!unsaved) return true;
	return ask({
		title: `${action} without saving?`,
		message: `${plural(unsaved, "file")} ${unsaved === 1 ? "has" : "have"} changes you haven't saved. They will be lost.`,
		okLabel: `${action} without saving`,
		danger: true,
	});
}

let switching = false;

/** `open` asks the main process for another folder and resolves its session (null: cancelled). */
async function switchFolder(open) {
	if (switching) return;
	switching = true;
	setEditorReadOnly(true);
	try {
		if (!(await confirmLosingEdits("Switch folder"))) return;
		if (anyAgentBusy()) {
			const stop = await ask({
				title: "Stop the agents in this folder?",
				message: "Agents are still working here. Opening another folder stops them. Their conversations are kept.",
				okLabel: "Stop them and switch",
			});
			if (!stop) return;
		}
		const session = await open();
		if (session) applySession(session);
	} catch (err) {
		fail(err);
		// A folder that no longer exists was dropped from the recent list.
		state.recent = (await call("session")).recent;
		renderRecent();
	} finally {
		setEditorReadOnly(false);
		switching = false;
	}
}

const commands = {
	"open-folder": () => switchFolder(() => call("workspace.pick")),
	save: saveActive,
	"close-tab": closeActive,
	"toggle-explorer": () => togglePane("explorer"),
	"toggle-terminal": () => togglePane("terminal") && focusConsole(),
	"toggle-agent": () => togglePane("agent"),
	"new-agent": () => {
		togglePane("agent", true);
		openAgentDialog();
	},
	"new-chat": startNewChat,
	"focus-chat": () => {
		togglePane("terminal", true);
		focusConsole();
	},
	"stop-agent": stopAgent,
	"refresh-models": () => refreshModels().then(count => toast(`omp has ${plural(count, "model")} connected.`), fail),
	"pick-theme": openThemePicker,
	"zoom-in": () => call("window.zoom", { steps: 0.5 }),
	"zoom-out": () => call("window.zoom", { steps: -0.5 }),
	"zoom-reset": () => call("window.zoom", { steps: 0 }),
};

async function runCommand(name) {
	if (name === "request-close") {
		// A dialog already on screen would block the question; closing the window outranks it.
		for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
		await new Promise(resolve => setTimeout(resolve));
		if (await confirmLosingEdits("Close")) call("window.close");
		return;
	}
	// Menu shortcuts stay quiet while a dialog is waiting for an answer.
	if (!document.querySelector("dialog[open]")) commands[name]?.();
}

for (const button of document.querySelectorAll("dialog [data-close]")) {
	button.addEventListener("click", () => button.closest("dialog").close());
}
$("start-open").addEventListener("click", commands["open-folder"]);
for (const button of $("menubar").children) {
	button.addEventListener("click", () => {
		const box = button.getBoundingClientRect();
		call("menu.popup", { label: button.textContent, x: box.left, y: box.bottom }).catch(fail);
	});
}
// Capturing, because the editor keeps key presses to itself.
document.addEventListener(
	"keydown",
	event => {
		if (!event.ctrlKey) return;
		const key = event.code === "Backquote" ? "`" : event.key.toLowerCase();
		const command = SHORTCUTS[`ctrl+${event.altKey ? "alt+" : ""}${event.shiftKey ? "shift+" : ""}${key}`];
		if (!command) return;
		event.preventDefault();
		event.stopPropagation();
		if (!event.repeat) runCommand(command);
	},
	true,
);

try {
	initLayout(setAgentPaneVisible);
	initAgents();
	initConsole();
	initHelpers();
	initExplorer(mentionFile);
	await initEditor();
	initThemes();
	window.omp.onEvent(event => {
		if (event.type === "fs") {
			refreshExplorer(event.paths);
			refreshEditor(event.paths);
		} else if (event.type === "notice") {
			toast(event.message, event.kind);
		} else if (event.type === "commands") {
			setCommands(event.agentId, event.commands);
		} else if (event.type === "approval") {
			if (state.workspace?.root !== event.root) return;
			state.workspace.approvalMode = event.approvalMode;
			refreshFreedom();
		} else {
			// The list first, so the console redraws from the agent's newest state.
			const previous = onAgentEvent(event);
			onConsoleEvent(event, previous);
		}
	});
	window.omp.onCommand(runCommand);
	applySession(await call("session"));
	await call("window.ready"); // from here on, closing the window asks about unsaved files first
} catch (err) {
	document.body.replaceChildren(h("p", { class: "fatal", text: `omp IDE could not start: ${err.message}` }));
}

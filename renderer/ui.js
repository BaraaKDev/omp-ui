// Shared state and small helpers used by every part of the window.

/** What the window currently shows; replaced wholesale when a folder is opened. */
export const state = {
	/** `{ root, name }` of the open folder, or null on the start screen. */
	workspace: null,
	recent: [],
	/** id → meta of every agent of the open folder, its default agent (`kind: "console"`) included. */
	agents: new Map(),
	models: [],
	modelsError: null,
	/** The agent whose conversation the omp console shows. */
	selectedId: null,
};

export const selectedAgent = () => state.agents.get(state.selectedId) ?? null;

const modelsById = new Map();
export function setModels({ models, modelsError }) {
	state.models = models.toSorted((a, b) => a.provider.localeCompare(b.provider));
	state.modelsError = modelsError;
	modelsById.clear();
	for (const model of models) modelsById.set(`${model.provider}\n${model.id}`, model);
}

export const findModel = (provider, id) => modelsById.get(`${provider}\n${id}`);

/** Snapshots arrive as fresh IPC copies, even when the underlying JSON data hasn't changed. */
export function sameData(a, b) {
	if (a === b) return true;
	if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
	if (Array.isArray(a)) {
		return Array.isArray(b) && a.length === b.length && a.every((value, i) => sameData(value, b[i]));
	}
	if (Array.isArray(b)) return false;
	const keys = Object.keys(a);
	return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && sameData(a[key], b[key]));
}

export const $ = id => document.getElementById(id);

export function h(tag, props = {}, ...children) {
	const el = document.createElement(tag);
	for (const [key, value] of Object.entries(props)) {
		if (value == null) continue;
		if (key === "class") el.className = value;
		else if (key === "text") el.textContent = value;
		else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
		else if (key in el) el[key] = value;
		else el.setAttribute(key, value);
	}
	if (children.length) el.append(...children.flat().filter(child => child != null && child !== false));
	return el;
}

/** Each pane has a pair of tabs. Their aria-controls identify the panels they switch. */
export function paneTabs(pane, storageKey, onSelect) {
	const strip = $(pane).querySelector(".pane-tabs");
	const tabs = strip.querySelectorAll(".pane-tab");
	const saved = localStorage.getItem(storageKey);
	let view = [...tabs].find(tab => tab.dataset.view === saved)?.dataset.view ?? tabs[0].dataset.view;
	function render() {
		for (const tab of tabs) {
			const active = tab.dataset.view === view;
			tab.classList.toggle("active", active);
			tab.setAttribute("aria-selected", String(active));
			tab.tabIndex = active ? 0 : -1;
			$(tab.getAttribute("aria-controls")).hidden = !active;
		}
	}
	function show(next) {
		if (next !== view) {
			view = next;
			localStorage.setItem(storageKey, view);
			render();
		}
		onSelect(view);
	}
	for (const tab of tabs) tab.addEventListener("click", () => show(tab.dataset.view));
	strip.addEventListener("keydown", event => {
		if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
		event.preventDefault();
		const next = tabs[0].dataset.view === view ? tabs[1] : tabs[0];
		show(next.dataset.view);
		next.focus();
	});
	render();
	return { get view() { return view; }, show };
}

/** Runs a backend handler in the main process; rejects with a message fit to show the user. */
export async function call(name, args) {
	const result = await window.omp.call(name, args);
	if (!result.ok) throw new Error(result.error);
	return result.value;
}

export function toast(message, kind = "") {
	const box = $("toasts");
	const el = h("div", { class: `toast ${kind}`, text: message });
	box.append(el);
	// Re-showing moves the popover above any dialog that opened since.
	if (box.matches(":popover-open")) box.hidePopover();
	box.showPopover();
	setTimeout(() => {
		el.remove();
		if (!box.childElementCount && box.matches(":popover-open")) box.hidePopover();
	}, 6000);
}

export const fail = err => toast(err.message, "error");

let activeQuestion = null;

/**
 * Confirmation (resolves true/false) or, with `input`, a one-line prompt (resolves the text or
 * null). `input` is `{ value?, placeholder? }`.
 */
export async function ask({ title, message = "", okLabel = "OK", danger = false, input = null }) {
	// Only one request can own the shared dialog and its close result at a time.
	while (activeQuestion) await activeQuestion;
	activeQuestion = new Promise(resolve => {
		const dialog = $("dlg-confirm");
		$("c-title").textContent = title;
		$("c-message").textContent = message;
		$("c-message").hidden = !message;
		$("c-input-wrap").hidden = !input;
		Object.assign($("c-input"), { value: input?.value ?? "", placeholder: input?.placeholder ?? "", required: Boolean(input) });
		Object.assign($("c-ok"), { textContent: okLabel, className: `btn ${danger ? "danger" : "primary"}` });
		dialog.returnValue = "cancel";
		dialog.addEventListener(
			"close",
			() => {
				const ok = dialog.returnValue === "ok";
				resolve(input ? (ok ? $("c-input").value.trim() : null) : ok);
			},
			{ once: true },
		);
		dialog.showModal();
		if (input) $("c-input").select();
	});
	try {
		return await activeQuestion;
	} finally {
		activeQuestion = null;
	}
}

export const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** Sets the window title; `text` (the open folder, with any "needs you" count) also heads the title bar. */
export function setTitle(text) {
	$("title-text").textContent = text;
	document.title = text ? `${text} · omp IDE` : "omp IDE";
}

const windowsPaths = () => state.workspace?.root.includes("\\") ?? false;

/** Windows paths differ only by case for the same file. */
export const pathKey = file => (windowsPaths() ? file.toLowerCase() : file);

export const baseName = file => file.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || file;

export function dirName(file) {
	const root = file.match(/^(?:[A-Za-z]:|\\\\[^\\]+\\[^\\]+)?[\\/]/)?.[0] ?? "";
	const parent = file.replace(/[\\/]+$/, "").replace(/[\\/][^\\/]*$/, "");
	return parent.length < root.length ? root : parent;
}

/** Path shown to people and agents: relative to the open folder, with forward slashes. */
export function relativePath(file) {
	const root = state.workspace?.root;
	if (!root || !pathKey(file).startsWith(pathKey(root))) return file;
	return file.slice(root.length).replace(/^[\\/]+/, "").replaceAll("\\", "/") || ".";
}

/** Turns a path an agent mentioned (relative or absolute, either slash) into a full path. */
export function resolvePath(file) {
	if (/^([a-zA-Z]:[\\/]|[\\/])/.test(file)) return file;
	const separator = windowsPaths() ? "\\" : "/";
	return `${state.workspace.root.replace(/[\\/]+$/, "")}${separator}${file.replace(/^\.[\\/]/, "").replaceAll(/[\\/]/g, separator)}`;
}

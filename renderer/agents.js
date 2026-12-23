// "Your agents", the right-hand pane: every agent working in the open folder with its model, its
// thinking effort and what it is doing, plus a search box. Clicking an agent opens its conversation
// in the omp console under the editor (console.js). Also the dialogs that create and configure
// agents, and the model list they and the console share.
import { focusConsole, showConversation } from "/console.js";
import { openHelper, showAgentView } from "/helpers.js";
import { togglePane } from "/layout.js";
import { formatCad, LiveHelperGroups, runningCount } from "/transcript.js";
import { $, ask, call, fail, findModel, h, pathKey, plural, selectedAgent, setModels, setTitle, state } from "/ui.js";

const SELECTED_KEY = "omp-ide:selected:";
const LAST_MODEL_KEY = "omp-ide:last-model";

const STATUS_LABEL = {
	asleep: "Asleep",
	starting: "Starting…",
	idle: "Idle",
	working: "Working…",
	attention: "Needs your answer",
	error: "Problem",
};
export const EFFORT_LABEL = {
	auto: "Auto",
	off: "Off",
	minimal: "Minimal",
	low: "Low",
	medium: "Medium",
	high: "High",
	xhigh: "Extra high",
	max: "Maximum",
	persistent: "Persistent",
};
const svgIcon = body =>
	`<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
/**
 * How much an agent may do without asking (omp's approval modes). Helper agents can't ask anything
 * themselves: omp runs them without prompts and has their agent ask before it starts them instead.
 * Icons: a shield for the checked middle ground, a lock for asking about everything, a bolt for none.
 */
export const APPROVALS = [
	{
		value: "write",
		title: "Ask before running commands",
		text: "Reads and edits files on its own, but asks you before it runs anything or hands work to helper agents.",
		icon: svgIcon('<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/>'),
		recommended: true,
	},
	{
		value: "always-ask",
		title: "Ask before every change",
		text: "Asks before editing files, running commands or handing work to helper agents.",
		icon: svgIcon('<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>'),
		tone: "ok",
	},
	{
		value: "yolo",
		title: "Work without asking",
		text: "Never asks for permission, and starts helper agents on its own. Fastest, but nothing it does is checked by you first.",
		icon: svgIcon('<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>'),
		tone: "warn",
	},
];
/** omp's other approval mode, which an omp config can set for the default agent. */
export const APPROVAL_CACHED = {
	value: "always-ask-cached",
	title: "Ask before reading files",
	text: "omp's setting: also asks before reading files, and can remember what you allow.",
	icon: svgIcon('<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>'),
	tone: "ok",
};
/** The default agent follows omp's own setting for the folder until it gets one of its own; omp's default is yolo. */
export const approvalOf = agent => agent.approvalMode ?? state.workspace?.approvalMode ?? "yolo";
const GEAR_ICON =
	'<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>';

/** Agents that finished a reply while another one was open in the console. */
const unread = new Set();

export const isDefaultAgent = agent => agent?.kind === "console";
/** The default agent names no model until its omp session reports the one it started with. */
export const modelName = agent => (agent.modelId ? (findModel(agent.provider, agent.modelId)?.name ?? agent.modelId) : "omp's default model");
const effortName = agent => (agent.thinking ? `Thinking: ${EFFORT_LABEL[agent.thinking] ?? agent.thinking}` : null);
const providerLabel = provider =>
	provider
		.split(/[-_]/)
		.map(word => word.charAt(0).toUpperCase() + word.slice(1))
		.join(" ");
const formatContext = tokens => (tokens >= 1e6 ? `${+(tokens / 1e6).toFixed(1)}M` : `${Math.round(tokens / 1000)}K`);
/** The folder's default agent first, then the others in the order they were made. */
const ordered = () => [...state.agents.values()].sort((a, b) => isDefaultAgent(b) - isDefaultAgent(a) || a.createdAt - b.createdAt);

const BUSY = new Set(["starting", "working", "attention"]);
/** True while any agent of this folder is starting, working or asking. */
export const anyAgentBusy = () => [...state.agents.values()].some(agent => BUSY.has(agent.status));

// ── Agent list ───────────────────────────────────────────────────────────────

/** The open agent's card grows while it works, listing the helper agents of its current run. */
const isExpanded = agent => agent.id === state.selectedId && BUSY.has(agent.status);
const helperNote = h("div", { class: "agent-card-helpers-note" });
// One list, moved into whichever card is expanded, so its rows update in place as helpers report.
// Clicks on it open a helper rather than the card's agent.
const helperBox = h("div", { class: "agent-card-helpers", onclick: event => event.stopPropagation() }, helperNote);
const helperRows = new LiveHelperGroups(helperBox, openHelper);
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");
let expandedId = null;

function clearHelperBox() {
	expandedId = null;
	helperBox.remove();
	helperRows.render(null);
}

function renderHelperBox(agent) {
	helperRows.render(agent);
	const subs = agent.subagents;
	const running = runningCount(subs);
	helperNote.textContent = subs.length
		? `Helper agents (${subs.length}) · ${running ? `${running} running` : "all finished"}`
		: "No helper agents yet: it's working on its own.";
}

function usageText(agent) {
	const running = runningCount(agent.subagents);
	const usage = [];
	if (running && !isExpanded(agent)) usage.push(`${plural(running, "helper")} running`);
	if (agent.contextPercent != null) usage.push(`${Math.round(agent.contextPercent)}% of memory used`);
	if (agent.cost > 0) {
		const spent = formatCad(agent.cost);
		usage.push(spent.startsWith("<") ? `${spent} spent` : `≈ ${spent} spent`);
	}
	return usage.join(" · ");
}

function agentCard(agent, usage = usageText(agent)) {
	const { id } = agent;
	const selected = id === state.selectedId;
	const expanded = isExpanded(agent);
	const open = () => selectAgent(id, { focus: true });
	if (expanded) {
		renderHelperBox(agent);
		if (expandedId !== id && !reduceMotion.matches) {
			helperBox.animate([{ opacity: 0, transform: "translateY(-4px)" }, { opacity: 1, transform: "none" }], { duration: 180, easing: "ease-out" });
		}
		expandedId = id;
	} else if (expandedId === id) clearHelperBox();
	return h(
		"div",
		{
			class: `agent-card${selected ? " selected" : ""}`,
			role: "option",
			"aria-selected": String(selected),
			tabindex: "0",
			"data-id": agent.id,
			title: selected ? `${agent.name} is open in the omp console` : `Open ${agent.name} in the omp console`,
			onclick: open,
			onkeydown: event => {
				if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
				event.preventDefault();
				open();
			},
		},
		h("span", { class: `dot ${agent.status}`, title: STATUS_LABEL[agent.status] }),
		h(
			"div",
			{ class: "agent-card-main" },
			h(
				"div",
				{ class: "agent-card-top" },
				h("span", { class: "agent-card-name", text: agent.name }),
				unread.has(agent.id) ? h("span", { class: "agent-card-new", text: "New reply" }) : null,
				h("span", { class: `agent-card-status ${agent.status}`, text: STATUS_LABEL[agent.status] }),
			),
			h("div", { class: "agent-card-meta", text: [modelName(agent), effortName(agent)].filter(Boolean).join(" · ") }),
			usage ? h("div", { class: "agent-card-usage", text: usage }) : null,
			agent.status === "error" && agent.error ? h("div", { class: "agent-card-error", text: agent.error }) : null,
		),
		h("button", {
			class: "icon-btn agent-card-settings",
			type: "button",
			title: `Settings for ${agent.name}`,
			"aria-label": `Settings for ${agent.name}`,
			innerHTML: GEAR_ICON,
			onclick: event => {
				event.stopPropagation();
				openSettings(id);
			},
		}),
		expanded ? helperBox : null,
	);
}

const searchText = agent => `${agent.name} ${modelName(agent)} ${agent.provider ?? ""} ${STATUS_LABEL[agent.status]}`.toLowerCase();

function renderTitle() {
	if (!state.workspace) return;
	let waiting = 0;
	for (const agent of state.agents.values()) if (agent.status === "attention") waiting++;
	setTitle(`${waiting ? `(${waiting}) ` : ""}${state.workspace.name}`);
}

function restoreCardFocus(card, focused) {
	if (!card || focused === document.activeElement) return;
	const { helperId } = focused.dataset;
	let target;
	if (helperId != null) target = card.querySelector(`[data-helper-id="${CSS.escape(helperId)}"]`);
	else if (focused.matches(".agent-card-settings")) target = card.querySelector(".agent-card-settings");
	(target ?? card).focus({ preventScroll: true });
}

/** Progress normally affects just one card, and often none of its displayed values. */
function updateCard(before, agent) {
	if (!before) return renderList();
	if ((before.status === "attention") !== (agent.status === "attention")) renderTitle();
	const focused = document.activeElement;
	const usage = usageText(agent);
	if (
		before.status === agent.status && before.error === agent.error && before.name === agent.name &&
		before.provider === agent.provider && before.modelId === agent.modelId && before.thinking === agent.thinking &&
		usageText(before) === usage
	) {
		// Only the visible expanded card needs helper progress between card updates.
		if (expandedId === agent.id) {
			renderHelperBox(agent);
			restoreCardFocus(helperBox.parentElement, focused);
		}
		return;
	}
	const query = $("agent-search").value.trim().toLowerCase();
	if (query) {
		const visible = searchText(agent).includes(query);
		if (visible !== searchText(before).includes(query)) return renderList();
		if (!visible) return;
	}
	const old = $("agent-list").querySelector(`[data-id="${CSS.escape(agent.id)}"]`);
	const hadFocus = old.contains(focused);
	const card = agentCard(agent, usage);
	old.replaceWith(card);
	if (hadFocus) restoreCardFocus(card, focused);
}

function renderList() {
	const query = $("agent-search").value.trim();
	const lower = query.toLowerCase();
	const agents = ordered().filter(agent => !query || searchText(agent).includes(lower));
	const focused = document.activeElement;
	const id = focused.closest(".agent-card")?.dataset.id;
	$("agent-list").replaceChildren(...agents.map(agent => agentCard(agent)));
	if (expandedId && !helperBox.isConnected) clearHelperBox();
	if (id) restoreCardFocus($("agent-list").querySelector(`[data-id="${CSS.escape(id)}"]`), focused);
	$("agent-none").hidden = !query || agents.length > 0;
	$("agent-none").textContent = `No agent matches “${query}”.`;
	const note = $("no-models");
	note.hidden = state.models.length > 0;
	note.textContent = state.modelsError ?? "omp has no models connected yet. Open a terminal, run “omp login” to connect one, then choose Agent > Refresh Model List.";
	renderTitle();
}

/** Opens an agent's conversation in the console; `focus` also shows the console and its message box. */
function selectAgent(id, { focus = false } = {}) {
	if (!state.agents.has(id)) return;
	closeModelPop();
	unread.delete(id);
	if (state.selectedId !== id) {
		state.selectedId = id;
		localStorage.setItem(SELECTED_KEY + pathKey(state.workspace.root), id);
		showConversation();
	}
	renderList();
	if (focus) {
		togglePane("terminal", true);
		focusConsole();
	}
}

/** Shows the agents of the folder now in `state` (after start-up or after opening a folder). */
export function showSession() {
	unread.clear();
	$("agent-search").value = "";
	closeModelPop();
	state.selectedId = null;
	if (state.workspace) {
		const remembered = localStorage.getItem(SELECTED_KEY + pathKey(state.workspace.root));
		state.selectedId = state.agents.has(remembered) ? remembered : (ordered()[0]?.id ?? null);
	}
	renderList();
	showConversation();
}

export function onAgentEvent(event) {
	switch (event.type) {
		case "agent": {
			const agent = event.agent;
			// An agent of the folder just left still reports while it shuts down.
			if (!state.workspace || pathKey(agent.cwd) !== pathKey(state.workspace.root)) break;
			const before = state.agents.get(agent.id);
			state.agents.set(agent.id, agent);
			if (agent.id !== state.selectedId && before?.status === "working" && agent.status === "idle") unread.add(agent.id);
			if (!state.selectedId) selectAgent(agent.id);
			else updateCard(before, agent);
			return before;
		}
		case "agent_removed":
			if (!state.agents.delete(event.agentId)) break;
			unread.delete(event.agentId);
			if (event.agentId === state.selectedId) {
				state.selectedId = null;
				const next = ordered()[0];
				if (next) return selectAgent(next.id);
				showConversation();
			}
			renderList();
			break;
		case "models":
			setModels(event);
			if (!$("model-pop").hidden) headerModels.render();
			if ($("dlg-agent").open) dialogModels.render();
			renderList();
			break;
	}
}

// ── Model list (the console's model popover and the new-agent dialog) ────────

export async function refreshModels() {
	const result = await call("models.refresh");
	if (result.modelsError) throw new Error(result.modelsError);
	return result.models.length;
}

function mountModelList(host, { searchId, selected, onPick }) {
	const search = h("input", { type: "search", id: searchId, placeholder: "Search models…", "aria-label": "Search models" });
	const items = h("div", { class: "model-items", role: "listbox" });
	const refresh = h("button", {
		class: "btn",
		type: "button",
		text: "Refresh",
		onclick: async () => {
			refresh.disabled = true;
			await refreshModels().catch(fail);
			refresh.disabled = false;
		},
	});

	function render() {
		const query = search.value.trim().toLowerCase();
		const current = selected();
		const matches = state.models.filter(
			model => !query || `${model.name} ${model.id} ${model.provider}`.toLowerCase().includes(query),
		);
		items.replaceChildren();
		if (!matches.length) {
			const text = state.models.length ? "No model matches your search." : (state.modelsError ?? "No models are connected yet.");
			items.append(h("div", { class: "model-none", text }));
			return;
		}
		// Dated aliases share their model's display name; the id tells them apart.
		const nameCounts = new Map();
		for (const model of state.models) {
			const nameKey = `${model.provider}\n${model.name}`;
			nameCounts.set(nameKey, (nameCounts.get(nameKey) ?? 0) + 1);
		}
		let provider = null;
		for (const model of matches) {
			if (model.provider !== provider) {
				provider = model.provider;
				items.append(h("div", { class: "model-group", text: providerLabel(provider) }));
			}
			const isCurrent = current?.provider === model.provider && current?.modelId === model.id;
			items.append(
				h(
					"button",
					{
						class: `model-item${isCurrent ? " selected" : ""}`,
						type: "button",
						role: "option",
						"aria-selected": String(isCurrent),
						onclick: () => onPick(model),
					},
					h("span", {}, model.name, nameCounts.get(`${model.provider}\n${model.name}`) > 1 ? h("small", { text: ` ${model.id}` }) : null),
					h("small", { text: model.contextWindow ? `${formatContext(model.contextWindow)} context` : "" }),
				),
			);
		}
	}

	search.addEventListener("input", render);
	search.addEventListener("keydown", event => {
		if (event.key !== "Enter") return;
		event.preventDefault();
		items.querySelector(".model-item")?.click();
	});
	host.replaceChildren(
		h(
			"div",
			{ class: "model-list" },
			search,
			items,
			h("div", { class: "model-foot" }, h("span", { text: "Missing a model? Connect it with “omp login” in a terminal, then" }), refresh),
		),
	);
	return {
		render,
		open() {
			search.value = "";
			render();
			search.focus();
			items.querySelector(".selected")?.scrollIntoView({ block: "nearest" });
		},
	};
}

const headerModels = mountModelList($("model-pop"), {
	selected: selectedAgent,
	onPick: model => {
		const agent = selectedAgent();
		closeModelPop();
		if (agent) call("agents.update", { id: agent.id, provider: model.provider, modelId: model.id }).catch(fail);
	},
});

function closeModelPop() {
	$("model-pop").hidden = true;
}

/** Open the selected agent's model list below the button, or above it near the window edge. */
function toggleModelPop() {
	const pop = $("model-pop");
	if (!pop.hidden) return closeModelPop();
	const box = $("console-model").getBoundingClientRect();
	pop.hidden = false;
	headerModels.open();
	const below = box.bottom + 6 + pop.offsetHeight <= window.innerHeight - 8;
	pop.style.top = `${below ? box.bottom + 6 : Math.max(8, box.top - 6 - pop.offsetHeight)}px`;
	pop.style.left = `${Math.max(8, Math.min(box.left, window.innerWidth - pop.offsetWidth - 8))}px`;
}

// ── New agent dialog ─────────────────────────────────────────────────────────

const newAgent = { model: null };

function approvalIcon(option) {
	const span = h("span", { class: option.tone ? `choice-icon tone-${option.tone}` : "choice-icon" });
	span.innerHTML = option.icon;
	return span;
}

function renderApprovalChoices(host, name, value) {
	host.replaceChildren(
		...APPROVALS.map(option =>
			h(
				"label",
				{ class: "choice" },
				h("input", { type: "radio", name, value: option.value, checked: option.value === value }),
				h(
					"div",
					{},
					h("b", {}, approvalIcon(option), option.title, option.recommended ? h("span", { class: "tag", text: "Recommended" }) : null),
					h("small", { text: option.text }),
				),
			),
		),
	);
}

function renderEffortChoices() {
	const levels = newAgent.model?.thinking ?? [];
	$("f-effort-field").hidden = !levels.length;
	$("f-effort").replaceChildren(
		...["auto", "off", ...levels].map(level =>
			h(
				"label",
				{},
				h("input", { type: "radio", name: "f-effort", value: level, checked: level === "auto" }),
				h("span", { text: EFFORT_LABEL[level] ?? level }),
			),
		),
	);
}

const dialogModels = mountModelList($("f-models"), {
	searchId: "f-model-search",
	selected: () => newAgent.model && { provider: newAgent.model.provider, modelId: newAgent.model.id },
	onPick: model => {
		newAgent.model = model;
		dialogModels.render();
		renderEffortChoices();
	},
});

function showFormError(id, message) {
	$(id).textContent = message;
	$(id).hidden = !message;
}

export function openAgentDialog() {
	if (!state.workspace) return;
	const [provider, modelId] = (localStorage.getItem(LAST_MODEL_KEY) ?? "").split("\n");
	newAgent.model = findModel(provider, modelId) ?? state.models[0] ?? null;
	$("f-name").value = "";
	$("f-folder").textContent = state.workspace.root;
	$("f-instructions").value = "";
	renderApprovalChoices($("f-approval"), "f-approval", "write");
	renderEffortChoices();
	showFormError("agent-form-error", "");
	$("dlg-agent").showModal();
	dialogModels.open();
}

async function createAgent(form) {
	const { model } = newAgent;
	if (!model) return showFormError("agent-form-error", "Pick a model first.");
	$("f-create").disabled = true;
	try {
		const agent = await call("agents.create", {
			name: $("f-name").value,
			provider: model.provider,
			modelId: model.id,
			thinking: form.elements["f-effort"]?.value || "auto",
			approvalMode: form.elements["f-approval"].value,
			instructions: $("f-instructions").value,
		});
		localStorage.setItem(LAST_MODEL_KEY, `${model.provider}\n${model.id}`);
		if (!state.agents.has(agent.id)) state.agents.set(agent.id, agent);
		$("dlg-agent").close();
		$("agent-search").value = "";
		showAgentView("agents");
		selectAgent(agent.id, { focus: true });
	} catch (err) {
		showFormError("agent-form-error", err.message);
	} finally {
		$("f-create").disabled = false;
	}
}

// ── Agent settings dialog ────────────────────────────────────────────────────

/** The agent the settings dialog is open for. */
let settingsId = null;

function openSettings(id) {
	const agent = state.agents.get(id);
	if (!agent) return;
	settingsId = id;
	// The default agent starts on omp's own permission setting and can't be deleted.
	const isDefault = isDefaultAgent(agent);
	$("s-name").value = agent.name;
	$("s-instructions").value = agent.instructions ?? "";
	$("s-console-note").hidden = !isDefault;
	if (isDefault) {
		// omp's setting can be one the three choices don't cover; then say which one applies now.
		const inherited = agent.approvalMode ? null : approvalOf(agent);
		const other = inherited && !APPROVALS.some(option => option.value === inherited);
		const current = inherited === APPROVAL_CACHED.value ? APPROVAL_CACHED.title : inherited;
		$("s-console-note").replaceChildren(
			"This is the folder's default agent: omp started just like ",
			h("code", { text: "omp" }),
			" in a terminal. It follows omp's own permission setting",
			other ? h("span", {}, " (right now ", h("b", { text: current }), ")") : "",
			" until you pick one here, and it can't be deleted.",
		);
	}
	$("s-delete").hidden = isDefault;
	renderApprovalChoices($("s-approval"), "s-approval", approvalOf(agent));
	showFormError("settings-form-error", "");
	$("dlg-settings").showModal();
}

async function saveSettings(form) {
	const agent = state.agents.get(settingsId);
	if (!agent) return $("dlg-settings").close();
	try {
		const update = { id: agent.id, name: $("s-name").value, instructions: $("s-instructions").value };
		// Only a different choice is sent, so renaming the default agent leaves it on omp's setting.
		const approval = form.elements["s-approval"].value;
		if (approval && approval !== approvalOf(agent)) update.approvalMode = approval;
		await call("agents.update", update);
		$("dlg-settings").close();
	} catch (err) {
		showFormError("settings-form-error", err.message);
	}
}

async function deleteAgent() {
	const agent = state.agents.get(settingsId);
	if (!agent) return $("dlg-settings").close();
	const confirmed = await ask({
		title: `Delete “${agent.name}”?`,
		message: "The agent disappears from this app. Files it created or changed stay where they are.",
		okLabel: "Delete agent",
		danger: true,
	});
	if (!confirmed) return;
	try {
		await call("agents.delete", { id: agent.id });
		$("dlg-settings").close();
	} catch (err) {
		showFormError("settings-form-error", err.message);
	}
}

export function initAgents() {
	$("new-agent").addEventListener("click", openAgentDialog);
	$("agent-search").addEventListener("input", renderList);
	$("agent-search").addEventListener("keydown", event => {
		// Enter opens the first match; Down moves into the list.
		const first = $("agent-list").querySelector(".agent-card");
		if (!first) return;
		if (event.key === "Enter") {
			event.preventDefault();
			selectAgent(first.dataset.id, { focus: true });
		} else if (event.key === "ArrowDown") {
			event.preventDefault();
			first.focus();
		}
	});
	$("agent-list").addEventListener("keydown", event => {
		if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
		const card = event.target.closest(".agent-card");
		if (!card) return;
		event.preventDefault();
		const next = event.key === "ArrowDown" ? card.nextElementSibling : card.previousElementSibling;
		if (next) next.focus();
		else if (event.key === "ArrowUp") $("agent-search").focus();
	});

	$("console-model").addEventListener("click", toggleModelPop);
	document.addEventListener("pointerdown", event => {
		if (!$("model-pop").hidden && !event.target.closest("#model-pop, #console-model")) closeModelPop();
	});
	document.addEventListener("keydown", event => {
		if (event.key === "Escape") closeModelPop();
	});

	$("agent-form").addEventListener("submit", event => {
		event.preventDefault();
		createAgent(event.currentTarget);
	});
	$("settings-form").addEventListener("submit", event => {
		event.preventDefault();
		saveSettings(event.currentTarget);
	});
	$("s-delete").addEventListener("click", deleteAgent);
}

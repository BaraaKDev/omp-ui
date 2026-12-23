// Helpers of the agent open in the console. Completed runs are immutable; only the current
// run and an open helper's transcript need refreshing as the agent works.
import { togglePane } from "/layout.js";
import {
	agentLabel,
	categoryOf,
	formatCad,
	formatDuration,
	formatTokens,
	helperGroups,
	keepPinned,
	LiveHelperGroups,
	modelLabel,
	renderItem,
	replaceItem,
	runningCount,
	SubagentPanel,
	summaryStart,
} from "/transcript.js";
import { $, call, h, paneTabs, sameData, selectedAgent, state } from "/ui.js";

const REFRESH_MS = 2000;
const tabs = paneTabs("agent-pane", "omp-ide.agent-view", () => renderView());
const panel = new SubagentPanel($("console-subagents"), openHelper);
/** Completed runs with helpers, newest first, indexed by start time. */
const history = new Map();
let historyDirty = false;
let historyModels;
/** Runs opened or closed against their default (only the newest is open), by start time. */
const toggled = new Map();
const liveBody = h("div", { class: "helper-run-body" });
const live = h("details", { class: "helper-run live", open: true, ontoggle: () => remember(liveStart, live.open, true) }, liveBody);
const liveGroups = new LiveHelperGroups(liveBody, openHelper);
/** When the run shown in `live` started. */
let liveStart;
let open = null;
let refreshTimer = 0;
let paneVisible;

export function setAgentPaneVisible(visible) {
	paneVisible = visible;
	renderView(visible);
}

export function showAgentView(next) {
	tabs.show(next);
}

function remember(start, isOpen, byDefault) {
	if (isOpen === byDefault) toggled.delete(start);
	else toggled.set(start, isOpen);
}

function runHeader(prompt, when) {
	return h(
		"summary",
		{ class: "helper-run-head" },
		h("span", { class: "run-prompt", text: prompt || "An earlier run", title: prompt || null }),
		h("span", { class: "run-when", text: when }),
	);
}

/** A finished run: a line with what was asked, which opens to its helpers. They're built on first opening. */
function historyRun(start, run, byDefault) {
	const when = new Date(start).toLocaleString([], { dateStyle: "short", timeStyle: "short" });
	const entry = h("details", { class: "helper-run" }, runHeader(run.prompt, when));
	let built = false;
	const build = () => {
		if (built) return;
		built = true;
		entry.append(h("div", { class: "helper-run-body" }, helperGroups(run.subagents, sub => openHelper(start, sub.id))));
	};
	entry.addEventListener("toggle", () => {
		remember(start, entry.open, byDefault);
		if (entry.open) build();
	});
	const isOpen = toggled.get(start) ?? byDefault;
	if (isOpen) build();
	entry.open = isOpen;
	return entry;
}

function renderList(agent) {
	const list = $("helpers-list");
	if (historyDirty || historyModels !== state.models) {
		const fragment = document.createDocumentFragment();
		let newest = true;
		for (const [start, run] of history) {
			fragment.append(historyRun(start, run, newest));
			newest = false;
		}
		list.replaceChildren(fragment);
		historyDirty = false;
		historyModels = state.models;
	}
	liveGroups.render(agent);
	if (agent?.subagents.length) {
		const { prompt, startedAt } = agent.currentRun;
		if (startedAt !== liveStart) {
			liveStart = startedAt;
			live.open = toggled.get(startedAt) ?? true;
		}
		const header = live.querySelector(".helper-run-head");
		if (!header) live.prepend(runHeader(prompt, "running now"));
		else if (header.firstElementChild.title !== (prompt || "")) header.replaceWith(runHeader(prompt, "running now"));
		if (!live.parentElement) list.prepend(live);
	} else live.remove();
	$("helpers-empty").hidden = Boolean(list.childElementCount);
}

function renderTitle(sub) {
	const facts = [
		categoryOf(sub),
		modelLabel(sub.model),
		sub.status,
		formatDuration(sub.status === "running" && sub.startedAt ? Date.now() - sub.startedAt : sub.durationMs),
		`${formatTokens(sub.tokens)} tokens`,
		formatCad(sub.cost, sub.tokens),
	];
	$("helper-title").replaceChildren(agentLabel("div", sub.status, sub.id, sub.agent), h("small", { text: facts.join(" · ") }));
}

/** Update the console's helpers and the count even when the right pane is on Your agents. */
export function renderHelpers() {
	const agent = selectedAgent();
	const running = agent ? runningCount(agent.subagents) : 0;
	panel.render(agent, running);
	const badge = $("helpers-badge");
	badge.hidden = !running;
	badge.textContent = String(running);
	badge.title = `${running} running`;
	renderView();
}

function renderView(refreshNow = false) {
	if (!paneVisible || tabs.view !== "helpers") {
		clearTimeout(refreshTimer);
		refreshTimer = 0;
		return;
	}
	const agent = selectedAgent();
	$("helpers-list").hidden = Boolean(open);
	$("helper-detail").hidden = !open;
	if (!open) return renderList(agent);
	const subs = agent.currentRun?.startedAt === open.runStartedAt ? agent.subagents : history.get(open.runStartedAt)?.subagents;
	// Between the end of a run and its summary the helper is briefly in neither.
	open.sub = subs?.find(sub => sub.id === open.id) ?? open.sub;
	$("helpers-empty").hidden = true;
	renderTitle(open.sub);
	if (!open.loading && !refreshTimer && (open.sub.status === "running" || open.refreshAfterFinish)) {
		if (refreshNow) loadTranscript();
		else refreshTimer = setTimeout(loadTranscript, REFRESH_MS);
	}
}

/** Shows one helper's transcript in the Helper agents tab. */
export function openHelper(runStartedAt, id) {
	clearTimeout(refreshTimer);
	refreshTimer = 0;
	open = { runStartedAt, id, shown: new Map(), loading: true };
	$("helper-transcript").replaceChildren();
	$("helper-note").hidden = true;
	togglePane("agent", true);
	showAgentView("helpers");
	loadTranscript();
}

function closeHelper() {
	open = null;
	clearTimeout(refreshTimer);
	refreshTimer = 0;
	$("helper-transcript").replaceChildren();
	renderView();
}

/** Reuse unchanged items in place, including the user's expanded tools and thinking blocks. */
function syncItems(shown, items) {
	const list = $("helper-transcript");
	const ids = new Set();
	let next = list.firstElementChild;
	for (const item of items) {
		ids.add(item.id);
		let entry = shown.get(item.id);
		if (!entry) {
			entry = { item, el: renderItem(item) };
			shown.set(item.id, entry);
		}
		if (entry.el !== next) list.insertBefore(entry.el, next);
		if (!sameData(entry.item, item)) replaceItem(entry, item);
		next = entry.el.nextElementSibling;
	}
	for (const [id, entry] of shown) {
		if (ids.has(id)) continue;
		entry.el.remove();
		shown.delete(id);
	}
}

async function loadTranscript() {
	refreshTimer = 0;
	const target = open;
	target.loading = true;
	// If it finishes during this read, fetch one last snapshot after it settles.
	target.refreshAfterFinish = target.sub.status === "running";
	const note = $("helper-note");
	try {
		const items = await call("agents.helperTranscript", { id: selectedAgent().id, helperId: target.id, runStartedAt: target.runStartedAt });
		if (target !== open) return;
		keepPinned($("helper-scroller"), () => {
			syncItems(target.shown, items);
			note.hidden = Boolean(items.length);
			if (!items.length) note.textContent = target.sub.status === "running"
				? "It has only just started. Its work appears here as it goes."
				: "omp has no transcript for this helper. Helpers that ran before this version of the app are listed without one.";
		});
	} catch (err) {
		if (target !== open) return;
		note.hidden = false;
		note.textContent = err.message;
		target.loading = false;
		return;
	}
	target.loading = false;
	renderView();
}

/** The open agent's summary history changed; the backend stores it oldest first. */
export function setHelperSummaries(list) {
	history.clear();
	for (let i = list.length - 1; i >= 0; i--) {
		const run = list[i];
		if (run.subagents.length) history.set(summaryStart(run), run);
	}
	historyDirty = true;
	renderView();
}

export function resetHelpers() {
	history.clear();
	toggled.clear();
	liveStart = undefined;
	historyDirty = false;
	$("helpers-list").replaceChildren();
	liveGroups.render(null);
	closeHelper();
}

export function initHelpers() {
	$("helper-back").addEventListener("click", closeHelper);
}

// The console and helper transcripts share item rendering. Only the console receives op batches;
// helpers are read as snapshots from the main process (lib/agent.mjs).
import { openFile } from "/editor.js";
import { buildAgentForm } from "/forms.js";
import { renderMarkdown } from "/markdown.js";
import { $, baseName, call, fail, findModel, h, plural, relativePath, resolvePath, sameData, state } from "/ui.js";

/** First line of a message that tells the agent which file the user has open. */
const CONTEXT_LINE = /^\[Open in my editor: ([^\]\n]+)\]\n\n/;

const TOOL_TITLES = {
	bash: "Run a command",
	read: "Read",
	write: "Write a file",
	edit: "Edit a file",
	grep: "Search in files",
	glob: "Look for files",
	find: "Look for files",
	web_search: "Search the web",
	task: "Hand work to helper agents",
	ask: "Ask you a question",
	todo: "Update its to-do list",
	eval: "Run code",
	browser: "Use the browser",
};

// Colour and cursor escape codes are meaningless in a plain log.
const cleanShell = text => text.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g, "").replace(/\r\n?/g, "\n");

export const runningCount = subagents => subagents.reduce((count, sub) => count + (sub.status === "running"), 0);

/** omp prices tokens in US dollars; this rate only needs to be roughly right. */
const USD_TO_CAD = 1.38;

/** `provider/id` → the model's display name when omp lists it. */
export function modelLabel(identity) {
	if (!identity) return "Unknown model";
	const slash = identity.indexOf("/");
	return (slash > 0 && findModel(identity.slice(0, slash), identity.slice(slash + 1))?.name) || identity;
}

/** A helper's category is the model role omp ran it under (smol, task, slow…), else its agent type. */
export const categoryOf = sub => sub.role || sub.agent;

export function formatDuration(ms) {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export const formatTokens = count =>
	count < 1000 ? String(count) : count < 1e6 ? `${(count / 1000).toFixed(1)}K` : `${(count / 1e6).toFixed(2)}M`;

/** `tokens` tells "free" apart from "omp has no price for this model". */
export function formatCad(usd, tokens = 1) {
	if (!usd) return tokens ? "—" : "CA$0.00";
	const cad = usd * USD_TO_CAD;
	return cad < 0.01 ? "< CA$0.01" : `CA$${cad.toFixed(2)}`;
}

/** `[class for .state, mark]` of a helper agent's status. */
function subagentState(status) {
	if (status === "running") return ["running", ""];
	if (status === "completed") return ["done", "✓"];
	if (status === "stopped" || status === "aborted" || status === "cancelled") return ["stopped", "–"];
	return ["error", "✕"];
}

function statusMark(status) {
	const [stateClass, mark] = subagentState(status);
	return h("span", { class: `state ${stateClass}`, text: mark, title: status });
}

export function agentLabel(tag, status, name, type) {
	return h(tag, { class: "who" }, statusMark(status), h("span", { class: "name", text: name }), h("span", { class: "sub-type", text: type }));
}

// ── Questions from the agent ─────────────────────────────────────────────────

function requestCard(agentId, request) {
	const card = h("div", { class: "request" });
	const answer = async payload => {
		const buttons = card.querySelectorAll("button");
		for (const button of buttons) button.disabled = true;
		try {
			await call("agents.respond", { id: agentId, requestId: request.id, ...payload });
		} catch (err) {
			fail(err);
			for (const button of buttons) button.disabled = false;
		}
	};
	const skip = (label = "Skip") => h("button", { class: "btn", type: "button", text: label, onclick: () => answer({ cancelled: true }) });
	const kicker = text => h("div", { class: "kicker", text });
	const [headline, ...details] = request.title.split("\n");

	if (request.method === "select" && request.approval) {
		card.append(
			kicker("Permission needed"),
			h("div", { class: "question", text: headline.replace(/^Allow tool: /, "The agent wants to use: ") }),
			...(details.length ? [h("pre", { text: details.join("\n") })] : []),
			h(
				"div",
				{ class: "actions" },
				request.options.map((option, index) =>
					h("button", {
						class: `btn ${/^deny/i.test(option) ? "danger" : index === 0 ? "primary" : ""}`,
						type: "button",
						text: option,
						onclick: () => answer({ value: option }),
					}),
				),
			),
		);
	} else if (request.method === "select") {
		card.append(
			kicker("The agent is asking"),
			h("div", { class: "question", text: request.title }),
			h(
				"div",
				{ class: "option-list" },
				request.options.map((option, index) =>
					h(
						"button",
						{ class: "btn", type: "button", onclick: () => answer({ value: option }) },
						option,
						request.optionDetails[index]?.description ? h("small", { text: request.optionDetails[index].description }) : null,
					),
				),
			),
			h("div", { class: "actions" }, skip()),
		);
	} else if (request.method === "confirm") {
		card.append(
			kicker("The agent is asking"),
			h("div", { class: "question", text: request.title }),
			...(request.message ? [h("div", { text: request.message })] : []),
			h(
				"div",
				{ class: "actions" },
				h("button", { class: "btn primary", type: "button", text: "Yes", onclick: () => answer({ confirmed: true }) }),
				h("button", { class: "btn", type: "button", text: "No", onclick: () => answer({ confirmed: false }) }),
			),
		);
	} else if (request.method === "form") {
		const built = buildAgentForm(request.html);
		const submit = () => {
			const data = built.read();
			if (data) answer({ data });
		};
		built.form.addEventListener("submit", event => {
			event.preventDefault();
			submit();
		});
		card.append(
			kicker("The agent has a question for you"),
			built.form,
			h(
				"div",
				{ class: "actions" },
				h("button", { class: "btn primary", type: "button", text: "Send answer", onclick: submit }),
				skip(),
			),
		);
	} else {
		// "input" is one line, "editor" is free text.
		const field =
			request.method === "editor"
				? h("textarea", { rows: 5, value: request.prefill })
				: h("input", { type: request.secret ? "password" : "text", placeholder: request.placeholder });
		card.append(
			kicker("The agent is asking"),
			h(
				"form",
				{
					class: "agent-form",
					onsubmit: event => {
						event.preventDefault();
						answer({ value: field.value });
					},
				},
				h("div", { class: "question", text: request.title }),
				field,
				h("div", { class: "actions" }, h("button", { class: "btn primary", type: "submit", text: "Send answer" }), skip()),
			),
		);
	}
	return card;
}
// ── Transcript ───────────────────────────────────────────────────────────────

/** The workspace file a tool step is about, as `{ path, line }`, if it names one. */
function toolFile(item) {
	const args = item.args ?? {};
	let named = [args.path, args.file_path, args.file].find(value => typeof value === "string");
	// omp's patch-style edit names its file inside the patch text.
	if (!named && typeof args.input === "string") named = args.input.match(/^@@:open (.+)$/m)?.[1];
	if (!named || /^[a-z][a-z0-9+.-]*:\/\//i.test(named)) return null;
	// omp paths can carry selectors: "notes.txt:raw", "src/app.ts:40-60".
	const match = named.replace(/:raw\b/g, "").match(/^(.+?)(?::(\d+)[^\\/]*)?$/);
	if (!match) return null;
	const [, file, line] = match;
	return { path: resolvePath(file.trim()), line: line ? Number(line) : undefined };
}

function toolSummary(item) {
	const args = item.args ?? {};
	const intent = typeof args.i === "string" ? args.i.trim() : "";
	const file = toolFile(item);
	const detail = [args.command, args.path, args.pattern, args.query, args.url, args.code].find(value => typeof value === "string") ?? (file && relativePath(file.path));
	return {
		title: intent || TOOL_TITLES[item.name] || item.name,
		detail: detail ? detail.slice(0, 200).split("\n", 1)[0] : intent ? item.name : "",
		file: ["read", "write", "edit"].includes(item.name) ? file : null,
	};
}

function toolRequestText(item) {
	const { i: _intent, ...args } = item.args ?? {};
	if (item.name === "bash" && typeof args.command === "string") return args.command;
	const count = Object.keys(args).length;
	if (typeof args.input === "string" && count === 1) return args.input;
	return count ? JSON.stringify(args, null, 2) : "";
}

const imageUrl = file => `/@image?path=${encodeURIComponent(file)}`;

/** Full-size view of one picture; closing it lets go of the image. */
function viewImage(file) {
	$("iv-image").src = imageUrl(file);
	$("iv-name").textContent = baseName(file);
	$("iv-reveal").onclick = () => call("image.reveal", { path: file }).catch(fail);
	$("dlg-image").showModal();
}
$("dlg-image").addEventListener("close", () => $("iv-image").removeAttribute("src"));
// A click on the dimmed backdrop lands on the dialog itself.
$("dlg-image").addEventListener("click", event => {
	if (event.target === event.currentTarget) event.currentTarget.close();
});

function renderPictures(files) {
	return h(
		"div",
		{ class: "pictures" },
		files.map(file => {
			const name = baseName(file);
			const image = h("img", { src: imageUrl(file), alt: name, loading: "lazy", decoding: "async" });
			const button = h("button", { class: "picture", type: "button", title: `${name}: click to view full size`, onclick: () => viewImage(file) }, image);
			image.addEventListener("error", () => button.replaceWith(h("span", { class: "picture-gone", text: `${name} is no longer on disk.` })), { once: true });
			return button;
		}),
	);
}

function renderTool(item) {
	const pictures = item.imageFiles ?? [];
	// Each picture file is shown in place of the image the tool returned for it.
	const card = renderToolCard(item, item.images - pictures.length);
	return pictures.length ? h("div", { class: "tool-with-pictures" }, card, renderPictures(pictures)) : card;
}

function renderToolCard(item, unshown) {
	const { title, detail, file } = toolSummary(item);
	const running = item.status === "pending" || item.status === "running";
	const mark = { done: "✓", error: "✕", stopped: "–" }[item.status] ?? "";
	const requestText = toolRequestText(item);
	const result = item.output || (running ? "Still running…" : item.status === "stopped" ? "Stopped before it finished." : "Finished without any output.");
	return h(
		"details",
		{ class: "block tool" },
		h(
			"summary",
			{},
			h("span", { class: `state ${item.status}`, text: mark, title: running ? "Running" : item.status }),
			h("span", { class: "title", text: title }),
			h("span", { class: "detail", text: detail }),
			file
				? h("button", {
						class: "open-file",
						type: "button",
						text: "Open",
						title: `Open ${relativePath(file.path)} in the editor`,
						onclick: event => {
							event.preventDefault();
							openFile(file.path, file.line);
						},
					})
				: null,
		),
		h(
			"div",
			{ class: "body" },
			requestText ? [h("h4", { text: "What it ran" }), h("pre", { text: requestText })] : null,
			h("h4", { text: item.status === "error" ? "What went wrong" : "Result" }),
			h("pre", { text: result }),
			unshown > 0 ? h("div", { text: `${plural(unshown, "image")} returned (not shown here).` }) : null,
		),
	);
}

function linkified(text) {
	return text
		.split(/(https?:\/\/[^\s]+)/g)
		.map((part, index) => (index % 2 ? h("a", { href: part, target: "_blank", rel: "noopener noreferrer", text: part }) : part));
}

function renderUser(item) {
	const context = item.text.match(CONTEXT_LINE);
	return h(
		"div",
		{ class: "msg-user" },
		context ? h("span", { class: "attached", text: `Looking at ${context[1]}` }) : null,
		context ? item.text.slice(context[0].length) : item.text,
		item.images ? h("span", { class: "attached", text: `${plural(item.images, "image")} attached` }) : null,
	);
}

/** Every agent of a run as one table row: the main agent first, then its helpers. */
function summaryRows(item) {
	return [
		{
			name: item.main.name,
			type: "main agent",
			category: "main",
			model: modelLabel(`${item.main.provider}/${item.main.modelId}`),
			durationMs: item.durationMs,
			tokens: item.main.tokens,
			cost: item.main.cost,
			status: "completed",
		},
		...item.subagents.map(sub => ({
			name: sub.id,
			type: sub.agent,
			category: categoryOf(sub),
			model: modelLabel(sub.model),
			durationMs: sub.durationMs,
			tokens: sub.tokens,
			cost: sub.cost,
			status: sub.status,
			task: sub.task,
		})),
	];
}

const sumOf = (rows, field) => rows.reduce((total, row) => total + row[field], 0);

/** End-of-run card: how many agents worked, how long it took, and the tokens and cost per agent. */
function renderSummary(item, rows, tokens, cost) {
	const unpriced = rows.some(row => row.tokens && !row.cost);
	const categories = [...Map.groupBy(item.subagents, categoryOf)].map(([category, members]) => `${members.length} ${category}`);
	const stat = (label, value, detail) =>
		h("div", { class: "stat" }, h("span", { class: "stat-label", text: label }), h("b", { text: value }), detail ? h("small", { text: detail }) : null);
	return h(
		"div",
		{ class: "run-summary" },
		h(
			"div",
			{ class: "stats" },
			stat("Agents", String(rows.length), categories.length ? `main + ${categories.join(", ")}` : "main agent only"),
			stat("Time", formatDuration(item.durationMs)),
			stat("Tokens", formatTokens(tokens)),
			stat("Cost (est.)", formatCad(cost, tokens), cost ? `US$${cost.toFixed(2)}` : null),
		),
		h(
			"div",
			{ class: "table-wrap" },
			h(
				"table",
				{},
				h("thead", {}, h("tr", {}, ["Agent", "Time", "Tokens", "Cost"].map((text, index) => h("th", { class: index ? "num" : null, text })))),
				h(
					"tbody",
					{},
					rows.map(row =>
						h(
							"tr",
							{ title: row.task || null },
							h(
								"td",
								{},
								agentLabel("span", row.status, row.name, row.type),
								h("small", { text: `${row.category} · ${row.model}` }),
							),
							h("td", { class: "num", text: formatDuration(row.durationMs) }),
							h("td", { class: "num", text: formatTokens(row.tokens) }),
							h("td", { class: "num", text: formatCad(row.cost, row.tokens) }),
						),
					),
				),
			),
		),
		h("p", {
			class: "footnote",
			text:
				`Estimate: omp prices each model's tokens at its list price; converted at 1 USD ≈ ${USD_TO_CAD} CAD. ` +
				"Subscription logins (ChatGPT, Claude Pro/Max…) are not actually billed per token." +
				(unpriced ? " “—” means omp has no price for that model." : ""),
		}),
	);
}

/** When a run started; summaries saved before that was recorded carry it in their id. */
export const summaryStart = item => item.startedAt ?? Number(item.id.slice("summary-".length));

function formatWhen(ms) {
	const date = new Date(ms);
	const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
	const today = new Date();
	if (date.toDateString() === today.toDateString()) return `Today ${time}`;
	today.setDate(today.getDate() - 1);
	if (date.toDateString() === today.toDateString()) return `Yesterday ${time}`;
	return `${date.toLocaleDateString([], { month: "short", day: "numeric" })} ${time}`;
}

/**
 * One run in a summary history: a line with what was asked and the totals, which opens to the
 * full summary card.
 */
export function renderSummaryEntry(item, open) {
	const rows = summaryRows(item);
	const tokens = sumOf(rows, "tokens");
	const cost = sumOf(rows, "cost");
	const started = summaryStart(item);
	const entry = h(
		"details",
		{ class: "run-entry", open },
		h(
			"summary",
			{},
			h(
				"span",
				{ class: "run-prompt", title: item.prompt || null },
				item.resumed ? h("span", { class: "run-tag", text: "resumed", title: "This run picked up work that was cut off earlier" }) : null,
				item.prompt || "Earlier run (its message wasn't recorded)",
			),
			h("span", {
				class: "run-totals",
				text: [plural(rows.length, "agent"), formatDuration(item.durationMs), `${formatTokens(tokens)} tokens`, formatCad(cost, tokens)].join(" · "),
			}),
			h("time", { class: "run-when", dateTime: new Date(started).toISOString(), text: formatWhen(started) }),
		),
	);
	// Most history entries stay collapsed. Build the table only on first expansion.
	const expand = () => entry.append(renderSummary(item, rows, tokens, cost));
	if (open) expand();
	else entry.addEventListener("toggle", expand, { once: true });
	return entry;
}

/** A shell command run with `!` in the console, and what it printed. */
function renderShell(item) {
	const output = cleanShell(item.output ?? "").trimEnd();
	const failed = Boolean(item.exitCode) && !item.cancelled;
	const note = item.running
		? "Running…"
		: item.cancelled
			? "Stopped."
			: failed
				? `Failed with exit code ${item.exitCode}.`
				: output
					? ""
					: "Done, no output.";
	return h(
		"div",
		{ class: "term-entry" },
		h(
			"div",
			{ class: "term-cmd" },
			h("span", { class: "term-prompt", text: "$" }),
			item.command,
			item.shared ? null : h("span", { class: "term-private", text: "kept from omp", title: "Run with !! — omp did not see this command or its output" }),
		),
		output ? h("pre", { class: "term-out", text: output }) : null,
		note ? h("div", { class: `term-note${failed ? " error" : ""}`, text: note }) : null,
	);
}

// Code blocks in replies come from markdown HTML, so their Copy buttons share one listener.
document.addEventListener("click", event => {
	const button = event.target.closest?.("pre.code > .copy");
	if (!button) return;
	navigator.clipboard.writeText(button.parentElement.querySelector("code").textContent).then(() => {
		button.textContent = "Copied";
		setTimeout(() => (button.textContent = "Copy"), 1500);
	}, fail);
});

export function renderItem(item) {
	switch (item.kind) {
		case "shell":
			return renderShell(item);
		case "user":
			return renderUser(item);
		case "text":
			return h("div", { class: "md", innerHTML: renderMarkdown(item.text) });
		case "thinking":
			return h("details", { class: "block thinking" }, h("summary", {}, h("span", { class: "title", text: "Thinking" })), h("div", { class: "body", text: item.text }));
		case "tool":
			return renderTool(item);
		default:
			return h("div", { class: `notice ${item.level ?? "info"}` }, linkified(item.text ?? ""));
	}
}

/** A tool or thinking block, also when pictures are shown under it. */
const blockOf = el => (el instanceof HTMLDetailsElement ? el : el.querySelector(":scope > details"));

/** Replace an item without closing a tool or thinking block the user has expanded. */
export function replaceItem(entry, item) {
	const el = renderItem(item);
	const block = blockOf(el);
	if (block && blockOf(entry.el)?.open) block.open = true;
	entry.el.replaceWith(el);
	entry.el = el;
	entry.item = item;
}

/** Follow new content unless the user has scrolled back to read. */
export function keepPinned(scroller, mutate) {
	const atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
	mutate();
	if (atBottom) scroller.scrollTop = scroller.scrollHeight;
}

/** One agent's transcript in `list`, kept in sync by the "ops" and "reset" events. */
export class Transcript {
	agentId = null;
	loading = false;
	/** The snapshot could not be read; only a reset loads it again. */
	failed = false;
	#list;
	#scroller;
	#onChange;
	#items = new Map();
	#seq = -1;
	#queued = [];
	#loads = 0;
	#streaming = new Set();
	#frame = 0;

	/** `onChange` runs when the empty state might change. */
	constructor({ list, scroller, onChange }) {
		this.#list = list;
		this.#scroller = scroller;
		this.#onChange = onChange;
	}

	get size() {
		return this.#items.size;
	}

	scrollToBottom() {
		this.#scroller.scrollTop = this.#scroller.scrollHeight;
	}

	clear() {
		this.#loads++;
		this.agentId = null;
		this.#reset();
	}

	async load(agentId) {
		const load = ++this.#loads;
		this.agentId = agentId;
		this.#reset();
		this.loading = true;
		this.#onChange();
		let snapshot;
		try {
			snapshot = await call("agents.transcript", { id: agentId });
		} catch (err) {
			if (load !== this.#loads) return;
			// Batches without their snapshot would show a partial conversation.
			this.loading = false;
			this.failed = true;
			this.#queued = [];
			this.#onChange();
			fail(err);
			return;
		}
		if (load !== this.#loads) return;
		const fragment = document.createDocumentFragment();
		for (const item of snapshot.items) {
			const el = renderItem(item);
			this.#items.set(item.id, { item, el });
			fragment.append(el);
		}
		this.#list.append(fragment);
		this.#seq = snapshot.seq;
		this.#finishLoad();
		this.scrollToBottom();
	}

	#finishLoad() {
		this.loading = false;
		// Batches that arrived while the snapshot was in flight; older ones are already in it.
		for (const event of this.#queued) if (event.seq > this.#seq) this.#apply(event);
		this.#queued = [];
		this.#onChange();
	}

	/** An "ops" or "reset" event from the main process; other agents' events are ignored. */
	handle(event) {
		if (event.agentId !== this.agentId) return;
		if (event.type === "reset") this.load(this.agentId);
		else if (this.failed) return;
		else if (this.loading) this.#queued.push(event);
		else if (event.seq > this.#seq) this.#apply(event);
	}

	#reset() {
		this.#items.clear();
		this.#seq = -1;
		this.#queued = [];
		this.#streaming.clear();
		cancelAnimationFrame(this.#frame);
		this.#frame = 0;
		this.loading = false;
		this.failed = false;
		this.#list.replaceChildren();
	}

	/** Streamed reply text re-renders at most once per frame. */
	#scheduleStream(entry) {
		this.#streaming.add(entry);
		this.#frame ||= requestAnimationFrame(() => {
			this.#frame = 0;
			if (!this.#streaming.size) return;
			keepPinned(this.#scroller, () => {
				for (const pending of this.#streaming) {
					if (pending.item.kind === "text") pending.el.innerHTML = renderMarkdown(pending.item.text);
					else pending.el.querySelector(".body").textContent = pending.item.text;
				}
			});
			this.#streaming.clear();
		});
	}

	#applyOp(op) {
		const id = op.item?.id ?? op.id;
		const entry = this.#items.get(id);
		if (op.op !== "append") this.#streaming.delete(entry);
		switch (op.op) {
			case "set":
				if (entry) {
					replaceItem(entry, op.item);
				} else {
					const el = renderItem(op.item);
					this.#items.set(id, { item: op.item, el });
					this.#list.append(el);
				}
				break;
			case "append":
				if (!entry) break;
				entry.item.text += op.text;
				this.#scheduleStream(entry);
				break;
			case "patch":
				if (!entry) break;
				Object.assign(entry.item, op.fields);
				replaceItem(entry, entry.item);
				break;
			case "remove":
				entry?.el.remove();
				this.#items.delete(id);
				break;
		}
	}

	#apply(event) {
		this.#seq = event.seq;
		const empty = this.size === 0;
		const apply = () => {
			for (const op of event.ops) this.#applyOp(op);
		};
		// Append-only batches have no layout effects until the animation frame.
		if (event.ops.every(op => op.op === "append")) apply();
		else keepPinned(this.#scroller, apply);
		if (empty !== (this.size === 0)) this.#onChange();
	}
}

/**
 * Work an agent's omp left unfinished when its process last ended (the app closed, omp crashed),
 * as a card in `host` that offers to pick it up where it stopped.
 */
export class UnfinishedNotice {
	#host;
	#key = "";
	#busy = false;

	constructor(host) {
		this.#host = host;
	}

	render(agent) {
		const unfinished = agent?.unfinished;
		// While the agent works on something it is not "left unfinished" yet.
		const show = Boolean(unfinished) && !["starting", "working", "attention"].includes(agent.status);
		const key = show ? `${agent.id}:${unfinished.startedAt}` : "";
		if (key === this.#key) return;
		this.#key = key;
		this.#busy = false;
		if (!show) {
			this.#host.replaceChildren();
			return;
		}
		const buttons = [];
		// The card goes away when the agent's next status update shows it working, or without the work.
		const act = async name => {
			if (this.#busy) return;
			this.#busy = true;
			for (const button of buttons) button.disabled = true;
			try {
				await call(name, { id: agent.id });
			} catch (err) {
				fail(err);
				this.#busy = false;
				for (const button of buttons) button.disabled = false;
			}
		};
		buttons.push(
			h("button", {
				class: "btn primary",
				type: "button",
				text: "Resume where it left off",
				title: "Continues the interrupted turn and brings back the helper agents it had running",
				onclick: () => act("agents.resume"),
			}),
			h("button", { class: "btn", type: "button", text: "Dismiss", onclick: () => act("agents.dismissUnfinished") }),
		);
		this.#host.replaceChildren(
			h(
				"div",
				{ class: "request unfinished" },
				h(
					"div",
					{ class: "unfinished-text" },
					h("div", { class: "kicker", text: "Unfinished work" }),
					h("div", {
						text: `${agent.name} was stopped mid-task (${formatWhen(unfinished.startedAt)}) when the app closed or omp stopped. Resume it here, or just ask it to.`,
					}),
					unfinished.prompt ? h("div", { class: "unfinished-prompt", text: unfinished.prompt, title: unfinished.prompt }) : null,
				),
				h("div", { class: "actions" }, buttons),
			),
		);
	}
}

/** The open questions of one agent as answerable cards in `host`. */
export class RequestList {
	#host;
	#cards = new Map();

	constructor(host) {
		this.#host = host;
	}

	clear() {
		this.#cards.clear();
		this.#host.replaceChildren();
	}

	render(agent) {
		const keys = new Set(agent.pending.map(request => `${agent.id}:${request.id}`));
		for (const key of this.#cards.keys()) if (!keys.has(key)) this.#cards.delete(key);
		const cards = agent.pending.map(request => {
			const key = `${agent.id}:${request.id}`;
			if (!this.#cards.has(key)) this.#cards.set(key, requestCard(agent.id, request));
			return this.#cards.get(key);
		});
		const host = this.#host;
		if (cards.length !== host.childElementCount || cards.some((card, index) => host.children[index] !== card)) {
			host.replaceChildren(...cards);
		}
	}
}

/** The helper agents of an agent's current run, grouped by category, in `host`. */
export class SubagentPanel {
	#host;
	#groups;
	#clock = 0;
	#title = h("span", { class: "title" });
	#detail = h("span", { class: "detail" });
	#body = h("div", { class: "body" });

	constructor(host, onPick) {
		this.#host = host;
		this.#groups = new LiveHelperGroups(this.#body, onPick);
		host.append(h("details", { class: "block subagents-box", open: true }, h("summary", {}, this.#title, this.#detail), this.#body));
	}

	render(agent, running) {
		const subs = agent?.subagents;
		this.#host.hidden = !subs?.length;
		if (!running && this.#clock) {
			clearInterval(this.#clock);
			this.#clock = 0;
		}
		this.#groups.render(agent);
		if (!subs?.length) return;
		this.#title.textContent = `Helper agents (${subs.length})`;
		this.#detail.textContent = running ? `${running} running` : "all finished";
		// Running helpers report progress only now and then; count up between reports.
		if (running && !this.#clock) {
			this.#clock = setInterval(() => {
				const now = Date.now();
				for (const el of document.querySelectorAll(".sub-row [data-started]")) el.textContent = formatDuration(now - Number(el.dataset.started));
			}, 1000);
		}
	}
}

/** Both live panels receive progress for individual helpers. Keep the other rows in place. */
export class LiveHelperGroups {
	#host;
	#onPick;
	#rows = new Map();
	#startedAt;
	#models;

	constructor(host, onPick) {
		this.#host = host;
		this.#onPick = onPick;
	}

	render(agent) {
		const subs = agent?.subagents ?? [];
		const startedAt = agent?.currentRun?.startedAt;
		const pick = sub => this.#onPick(startedAt, sub.id);
		const regroup = startedAt !== this.#startedAt || this.#models !== state.models || this.#rows.size !== subs.length ||
			subs.some(sub => this.#rows.get(sub.id)?.category !== categoryOf(sub));
		if (regroup) {
			this.#startedAt = startedAt;
			this.#models = state.models;
			this.#rows.clear();
			for (const group of this.#host.querySelectorAll(".sub-group")) group.remove();
			this.#host.append(...helperGroups(subs, pick, this.#rows));
			return;
		}
		for (const sub of subs) {
			const row = this.#rows.get(sub.id);
			if (sameData(row.sub, sub)) continue;
			const el = subagentRow(sub, pick);
			row.el.replaceWith(el);
			row.el = el;
			row.sub = sub;
		}
	}
}

/** Helper agents grouped by category; each row opens its helper's transcript. */
export function helperGroups(subagents, onPick, rows) {
	return [...Map.groupBy(subagents, categoryOf)].map(([category, members]) => {
		const group = h("div", { class: "sub-group" }, h("div", { class: "sub-cat", text: `${category} · ${members.length}` }));
		for (const sub of members) {
			const el = subagentRow(sub, onPick);
			rows?.set(sub.id, { category, el, sub });
			group.append(el);
		}
		return group;
	});
}

function subagentRow(sub, onPick) {
	const running = sub.status === "running";
	return h(
		"button",
		{
			class: "sub-row",
			type: "button",
			"data-helper-id": sub.id,
			title: sub.task ? `${sub.task}\n\nClick to see what it did.` : null,
			onclick: () => onPick(sub),
		},
		statusMark(sub.status),
		h("span", { class: "sub-name", text: sub.id }),
		h("span", { class: "sub-type", text: sub.agent }),
		h("span", { class: "sub-model", text: modelLabel(sub.model) }),
		h("span", {
			class: "sub-num",
			text: formatDuration(running ? Date.now() - sub.startedAt : sub.durationMs),
			"data-started": running ? sub.startedAt : null,
		}),
		h("span", { class: "sub-num", text: `${formatTokens(sub.tokens)} tok` }),
	);
}

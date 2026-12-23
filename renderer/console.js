// The omp console (the panel under the editor): the conversation of the agent picked in "Your
// agents" on the right. The folder's default agent is omp itself, started like `omp` in a
// terminal; the others run on the model and settings they were made with. You ask in plain
// language and the agent hands parts of the work to helper agents (smol, task, …); they show up
// here while they run. A line starting with "!" runs a shell command in the agent's session, and
// "!!" runs one the agent does not get to see. "/" opens omp's commands. Images can be pasted or
// attached, and each message can say which file is open in the editor. A second tab, "Process
// summary", keeps the history of the agent's runs: who worked, how long, what it cost.
import { APPROVAL_CACHED, APPROVALS, approvalOf, EFFORT_LABEL, isDefaultAgent, modelName } from "/agents.js";
import { editorContext, onActiveFileChange } from "/editor.js";
import { attachGhostText } from "/ghost.js";
import { renderHelpers, resetHelpers, setHelperSummaries } from "/helpers.js";
import { togglePane } from "/layout.js";
import { createPicker } from "/picker.js";
import { attachSlashMenu, resetCommands } from "/slash.js";
import { formatDuration, renderSummaryEntry, RequestList, Transcript, UnfinishedNotice } from "/transcript.js";
import { $, ask, baseName, call, fail, findModel, h, paneTabs, relativePath, sameData, selectedAgent, state, toast } from "/ui.js";

const STATUS_LABEL = {
	asleep: "Not started",
	starting: "Starting…",
	idle: "Ready",
	working: "Working…",
	attention: "Waiting for your answer",
	error: "Something went wrong",
};
const SHARE_FILE_KEY = "omp-ide:share-file";
const VIEW_KEY = "omp-ide.console-view";
const DRAFT_KEY = "omp-ide:draft:";
const HISTORY_KEY = "omp-ide:console-history";
const SOUND_KEY = "omp-ide:done-sound";
const SOUND_ON_ICON =
	'<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H2v6h4l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/></svg>';
const SOUND_OFF_ICON =
	'<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H2v6h4l5 4z"/><path d="m22 9-6 6M16 9l6 6"/></svg>';
const MAX_HISTORY = 200;
const MAX_HISTORY_CHARS = 512 * 1024;
const MAX_IMAGES = 8;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** Matches the main process's limit; older entries drop off the end. */
const MAX_SUMMARIES = 100;
/** What each thinking effort means, in the effort picker. */
const EFFORT_TEXT = {
	auto: "omp picks the effort for each message: quick for simple ones, deeper for hard ones.",
	off: "Answers straight away, without thinking first.",
	minimal: "Barely thinks first. Fastest.",
	low: "Thinks briefly.",
	medium: "Thinks it through.",
	high: "Thinks hard. Slower and costs more.",
	xhigh: "Thinks very hard on difficult problems.",
	max: "Thinks as long as the model allows. Slowest and most costly.",
};
/** The effort as a meter of five bars; Auto is a sparkle. */
const EFFORT_BARS = { off: 0, minimal: 1, low: 2, medium: 3, high: 4, xhigh: 5, max: 5, persistent: 5 };
function effortIcon(level) {
	const svg = body => `<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">${body}</svg>`;
	if (level === "auto") {
		return svg(
			'<path fill="currentColor" d="M10 3l1.9 5.1L17 10l-5.1 1.9L10 17l-1.9-5.1L3 10l5.1-1.9z"/><path fill="currentColor" d="M18 14l.9 2.1L21 17l-2.1.9L18 20l-.9-2.1L15 17l2.1-.9z"/>',
		);
	}
	const lit = EFFORT_BARS[level] ?? 3;
	return svg(
		[0, 1, 2, 3, 4]
			.map(i => `<rect x="${2.2 + i * 4.2}" y="${17 - i * 3}" width="2.8" height="${4 + i * 3}" rx="1" fill="currentColor" opacity="${i < lit ? 1 : 0.28}"/>`)
			.join(""),
	);
}

const effortPicker = createPicker($("console-effort"), {
	label: "How hard it thinks",
	width: 330,
	onPick: thinking => changeAgent({ thinking }),
});
const freedomPicker = createPicker($("console-freedom"), {
	label: "How much freedom it gets",
	note: "Helper agents can't ask you anything themselves, so unless this agent works without asking, it asks you before handing them work. A change restarts the agent between replies; the conversation is kept.",
	width: 360,
	onPick: approvalMode => changeAgent({ approvalMode }),
});

const transcript = new Transcript({ list: $("console-list"), scroller: $("term-log"), onChange: renderEmpty });
const requests = new RequestList($("console-requests"));
const unfinished = new UnfinishedNotice($("console-unfinished"));
/** Lines sent from the console, oldest first, for Up and Down; kept between launches. */
const history = readHistory();
let historyAt = history.length;
let historyDraft = "";
/** The agent whose conversation is on screen. */
let shownId = null;
let composerGeneration = 0;
let attachments = [];
/** The prompt awaiting acknowledgment and whether its agent's draft has since changed. */
let sending = null;
/** Agents running a `!` command; Stop then cancels the command rather than the agent. */
const shellAgents = new Set();
/** Faded suggestions in the message box: the rest of a word, or the agent's guess at your next message. */
let ghost = null;
/** agent id → the suggested next message you turned down with Esc. */
const dismissed = new Map();

const tabs = paneTabs("terminal", VIEW_KEY, view => {
	if (view === "summary") unseen = 0;
	renderTabs();
	if (view === "console") $("term-input").focus();
});
/** Summaries that arrived while the console tab was open, counted on the summary tab. */
let unseen = 0;
let summaryLoads = 0;
/** The open agent's run summaries, oldest first, as the main process keeps them. */
let runHistory = [];
/** Ticks the request timer while the open agent has a run going. */
let timerClock = 0;
/** The run being timed, `{ id, startedAt }`, and the open agent's last finished one, `{ id, ms }`. */
let timedRun = null;
let lastRun = null;
/** agent id → start of the run you stopped; it ends without the chime. */
const stoppedRuns = new Map();
let soundOn = localStorage.getItem(SOUND_KEY) !== "off";
let audio = null;

function readHistory() {
	try {
		const saved = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? "[]");
		return Array.isArray(saved) ? saved.filter(line => typeof line === "string") : [];
	} catch {
		return []; // unreadable: start a fresh history rather than fail to open
	}
}

function resetHistory() {
	historyAt = history.length;
	historyDraft = "";
}

function remember(line) {
	if (line.length > MAX_HISTORY_CHARS || history.at(-1) === line) return;
	history.push(line);
	let remaining = MAX_HISTORY_CHARS;
	let first = history.length;
	while (first > 0 && history.length - first < MAX_HISTORY && history[first - 1].length <= remaining) {
		remaining -= history[--first].length;
	}
	if (first) history.splice(0, first);
	// History shares storage with drafts and preferences. Never let it prevent sending.
	while (true) {
		try {
			localStorage.setItem(HISTORY_KEY, JSON.stringify(history));
			return;
		} catch (err) {
			if (err.name !== "QuotaExceededError" || !history.length) return;
			history.shift();
		}
	}
}

/** Unsent text is kept per agent, across agent switches and app restarts. */
const unsavedDrafts = new Map();
function loadDraft(id) {
	if (sending?.id === id && !sending.edited) return "";
	return unsavedDrafts.get(id) ?? localStorage.getItem(DRAFT_KEY + id) ?? "";
}

function saveDraft(id, text) {
	if (!id) return;
	if (sending?.id === id) sending.edited = true;
	try {
		if (text) localStorage.setItem(DRAFT_KEY + id, text);
		else localStorage.removeItem(DRAFT_KEY + id);
		unsavedDrafts.delete(id);
	} catch (err) {
		if (err.name !== "QuotaExceededError") throw err;
		unsavedDrafts.set(id, text);
	}
}

function renderEmpty() {
	const agent = selectedAgent();
	const empty = Boolean(agent && transcript.agentId && !transcript.loading && !transcript.failed && transcript.size === 0);
	$("console-empty").hidden = !empty;
	if (!empty) return;
	$("console-empty-lead").replaceChildren(
		...(isDefaultAgent(agent)
			? [h("b", { text: agent.name }), " is omp itself: the same assistant you get by running ", h("code", { text: "omp" }), " in a terminal, working in this folder with your default model and settings."]
			: [h("b", { text: agent.name }), ` is one of your agents, working in this folder on ${modelName(agent)}.`]),
	);
}

/** Counts up while the open agent works on a request, then shows how long the last one took. */
function renderTimer(agent = selectedAgent()) {
	const startedAt = agent?.currentRun?.startedAt;
	if (startedAt) {
		timedRun = { id: agent.id, startedAt };
		timerClock ||= setInterval(renderTimer, 1000);
		return showTimer(Date.now() - startedAt, true);
	}
	clearInterval(timerClock);
	timerClock = 0;
	// The run just ended. Its summary, with the recorded time, follows shortly.
	if (agent && timedRun?.id === agent.id) lastRun = { id: agent.id, ms: Date.now() - timedRun.startedAt };
	timedRun = null;
	if (agent && lastRun?.id === agent.id) showTimer(lastRun.ms, false);
	else $("console-timer").hidden = true;
}

function showTimer(ms, running) {
	const timer = $("console-timer");
	timer.hidden = false;
	timer.classList.toggle("running", running);
	timer.title = running ? "Time since this request started" : "How long the last request took";
	$("console-timer-text").textContent = running ? formatDuration(ms) : `Took ${formatDuration(ms)}`;
}

/** A short two-note chime (A5, then E6) for a finished request, synthesized so no sound file ships. */
function playChime() {
	if (!soundOn) return;
	audio ??= new AudioContext();
	if (audio.state === "suspended") audio.resume();
	const start = audio.currentTime + 0.02;
	[880, 1318.5].forEach((frequency, i) => {
		const at = start + i * 0.13;
		const tone = new OscillatorNode(audio, { type: "sine", frequency });
		const volume = new GainNode(audio, { gain: 0 });
		volume.gain.setValueAtTime(0.0001, at);
		volume.gain.exponentialRampToValueAtTime(0.2, at + 0.02);
		volume.gain.exponentialRampToValueAtTime(0.0001, at + 0.6);
		tone.connect(volume).connect(audio.destination);
		tone.start(at);
		tone.stop(at + 0.65);
	});
}

function renderSound() {
	const button = $("console-sound");
	button.innerHTML = soundOn ? SOUND_ON_ICON : SOUND_OFF_ICON;
	button.setAttribute("aria-pressed", String(soundOn));
	button.setAttribute("aria-label", "Chime when a request finishes");
	button.title = soundOn ? "A chime plays when an agent finishes a request. Click to mute it." : "Chime muted. Click to hear one when an agent finishes a request.";
}

function renderTabs() {
	const working = selectedAgent()?.status === "working";
	const { view } = tabs;
	for (const id of ["console-model", "console-effort", "console-freedom", "console-new"]) $(id).classList.toggle("off-view", view !== "console");
	if (view !== "console") {
		effortPicker.close();
		freedomPicker.close();
	}
	const count = $("summary-list").childElementCount;
	$("summary-clear").hidden = view !== "summary" || !count;
	$("summary-empty").hidden = Boolean(count) || working;
	$("summary-working").hidden = !working;
	$("summary-badge").hidden = !unseen;
	$("summary-badge").textContent = unseen > 9 ? "9+" : String(unseen);
}

async function loadSummaries(agentId) {
	const load = ++summaryLoads;
	let summaries;
	try {
		summaries = await call("agents.summaries", { id: agentId });
	} catch (err) {
		if (load === summaryLoads) fail(err);
		return;
	}
	if (load !== summaryLoads) return;
	// A summary event can arrive before the snapshot request resolves.
	const recent = runHistory;
	runHistory = summaries.slice();
	if (recent.length) {
		const known = new Set(summaries.map(item => item.id));
		for (const item of recent) if (!known.has(item.id)) runHistory.push(item);
		if (runHistory.length > MAX_SUMMARIES) runHistory.splice(0, runHistory.length - MAX_SUMMARIES);
	}
	if (!lastRun && runHistory.length) {
		lastRun = { id: agentId, ms: runHistory.at(-1).durationMs };
		renderTimer();
	}
	// Newest first, with only the newest opened up.
	const fragment = document.createDocumentFragment();
	for (let i = runHistory.length - 1; i >= 0; i--) fragment.append(renderSummaryEntry(runHistory[i], i === runHistory.length - 1));
	$("summary-list").replaceChildren(fragment);
	renderTabs();
	setHelperSummaries(runHistory);
}

function addSummary(summary) {
	if (runHistory.some(item => item.id === summary.id)) return;
	runHistory.push(summary);
	lastRun = { id: state.selectedId, ms: summary.durationMs };
	renderTimer();
	const list = $("summary-list");
	// The newest run is the one opened up.
	list.firstElementChild?.removeAttribute("open");
	list.prepend(renderSummaryEntry(summary, true));
	if (runHistory.length > MAX_SUMMARIES) {
		runHistory.shift();
		list.lastElementChild.remove();
	}
	if (tabs.view !== "summary") unseen++;
	renderTabs();
	setHelperSummaries(runHistory);
}

async function clearSummaries() {
	const agent = selectedAgent();
	if (!agent) return;
	const confirmed = await ask({
		title: `Clear ${agent.name}'s process history?`,
		message: "The summaries of past runs are forgotten. The conversation itself stays.",
		okLabel: "Clear history",
		danger: true,
	});
	if (!confirmed) return;
	try {
		await call("agents.clearSummaries", { id: agent.id });
	} catch (err) {
		fail(err);
		return;
	}
	if (selectedAgent()?.id !== agent.id) return;
	summaryLoads++;
	$("summary-list").replaceChildren();
	renderTabs();
	runHistory = [];
	setHelperSummaries(runHistory);
}

function renderEffort(agent) {
	const available = agent.thinkingLevels ?? ["auto", "off", ...(findModel(agent.provider, agent.modelId)?.thinking ?? [])];
	// Auto first, as the recommended choice; the rest from no thinking up.
	const levels = [...new Set([...available, agent.thinking].filter(Boolean))].sort((a, b) => (b === "auto") - (a === "auto"));
	$("console-effort").hidden = !agent.thinking || levels.every(level => level === "off" || level === "auto");
	effortPicker.set(
		levels.map(level => {
			const name = EFFORT_LABEL[level] ?? level;
			return { value: level, icon: effortIcon(level), title: name, button: `Thinking: ${name}`, text: EFFORT_TEXT[level], recommended: level === "auto" };
		}),
		agent.thinking ?? null,
	);
}

/** The agent's freedom; an omp setting outside the app's three choices is listed while it applies. */
function renderFreedom(agent) {
	const current = approvalOf(agent);
	const choices = APPROVALS.some(option => option.value === current) ? APPROVALS : [...APPROVALS, current === APPROVAL_CACHED.value ? APPROVAL_CACHED : { value: current, title: current, icon: "" }];
	freedomPicker.set(choices, current);
}

/** Applies a header pick to the open agent: shown at once, and put back if the agent refuses it. */
function changeAgent(update) {
	const agent = selectedAgent();
	if (!agent) return;
	const render = "thinking" in update ? renderEffort : renderFreedom;
	render({ ...agent, ...update });
	call("agents.update", { id: agent.id, ...update }).catch(err => {
		fail(err);
		const now = selectedAgent();
		if (now) render(now);
	});
}

/** Offers the open agent's guess at your next message while the box is empty and the agent waits. */
function offerSuggestion(agent = selectedAgent()) {
	const suggestion = agent?.status === "idle" && !shellAgents.has(agent.id) && dismissed.get(agent.id) !== agent.suggestion ? agent.suggestion : null;
	ghost.offer(agent?.id ?? null, suggestion);
}

function renderQueue(agent) {
	const queued = agent ? [...agent.queue.steering, ...agent.queue.followUp] : [];
	const queue = $("console-queue");
	queue.hidden = !queued.length;
	if (!queued.length) return queue.replaceChildren();
	queue.replaceChildren(
		h("span", { text: "Waiting to be read:" }),
		...queued.map(text => h("span", { class: "chip", text, title: text })),
	);
}

/** An agent event carries the entire snapshot, including unchanged controls and open forms. */
function renderConsole(previous) {
	const agent = selectedAgent();
	if (!previous || !sameData(previous.subagents, agent.subagents) || !sameData(previous.currentRun, agent.currentRun)) renderHelpers();
	if (!previous || !sameData(previous.queue, agent.queue)) renderQueue(agent);
	if (agent && (!previous || !sameData(previous.pending, agent.pending))) requests.render(agent);
	unfinished.render(agent);
	renderTimer(agent);
	if (previous && previous.status === agent.status && previous.name === agent.name && previous.error === agent.error &&
		previous.provider === agent.provider && previous.modelId === agent.modelId && previous.thinking === agent.thinking && previous.approvalMode === agent.approvalMode &&
		previous.suggestion === agent.suggestion && sameData(previous.thinkingLevels, agent.thinkingLevels)) return;
	renderTabs();
	const shell = Boolean(agent) && shellAgents.has(agent.id);
	$("term-input").disabled = !agent || shell;
	// A new permission setting restarts omp, which would cut the command off.
	$("console-freedom").disabled = shell;
	if (shell) freedomPicker.close();
	for (const id of ["console-sound", "console-agent", "console-model", "console-freedom", "console-new"]) $(id).hidden = !agent;
	offerSuggestion(agent);
	if (!agent) {
		$("console-status").className = "dot asleep";
		$("console-effort").hidden = true;
		$("console-working").hidden = true;
		$("console-problem").hidden = true;
		$("term-stop").hidden = true;
		renderEmpty();
		return;
	}
	$("console-status").className = `dot ${agent.status}`;
	$("console-status").title = `${agent.name}: ${STATUS_LABEL[agent.status]}`;
	$("console-agent").textContent = agent.name;
	$("console-agent").title = `${agent.name} is open in the console. Pick another agent on the right to switch.`;
	$("console-model").textContent = modelName(agent);
	renderEffort(agent);
	renderFreedom(agent);
	$("console-working").hidden = !(agent.status === "starting" || agent.status === "working");
	$("console-working-text").textContent = agent.status === "starting" ? `Starting ${agent.name}…` : "Working…";
	$("term-stop").hidden = !(shell || agent.status === "working" || agent.status === "attention");
	$("console-problem").hidden = agent.status !== "error";
	$("console-problem-text").textContent = agent.error ?? "";
	$("term-input").placeholder =
		agent.status === "working" ? `Add a note for ${agent.name} while it works…` : `Ask ${agent.name} to do something…   / for commands · ! for shell`;
	renderEmpty();
}

/** Shows the conversation of the agent selected in "Your agents" and starts its omp session. */
export function showConversation() {
	const agent = selectedAgent();
	const id = agent?.id ?? null;
	if (id !== shownId) {
		shownId = id;
		composerGeneration++;
		ghost.reset();
		$("term-input").value = id ? loadDraft(id) : "";
		setAttachments([]);
		resetHistory();
		timedRun = null;
		lastRun = null;
	}
	requests.clear();
	unseen = 0;
	summaryLoads++;
	$("summary-list").replaceChildren();
	runHistory = [];
	resetHelpers();
	renderConsole();
	if (!agent) {
		transcript.clear();
		return;
	}
	if (agent.status === "asleep") call("agents.open", { id }).catch(fail);
	transcript.load(id);
	loadSummaries(id);
}

/** Events from the main process that concern the open conversation (agents.js keeps the list). */
export function onConsoleEvent(event, previous) {
	switch (event.type) {
		case "agent":
			if (event.agent === selectedAgent()) renderConsole(previous);
			break;
		case "ops":
		case "reset":
			transcript.handle(event);
			break;
		case "summary":
			if (event.agentId === state.selectedId) addSummary(event.summary);
			// Any agent of the folder finishing a request chimes, unless you stopped it yourself.
			if (stoppedRuns.get(event.agentId) === event.summary.startedAt) stoppedRuns.delete(event.agentId);
			else playChime();
			// A finished run, like a finished turn in omp's terminal: guess the next message, unless
			// you have already started writing one to this agent.
			if (!loadDraft(event.agentId)) call("agents.suggestNext", { id: event.agentId }).catch(() => {});
			break;
		case "models":
			renderConsole();
			break;
		case "agent_removed":
			resetCommands(event.agentId);
			dismissed.delete(event.agentId);
			saveDraft(event.agentId, "");
			break;
	}
}

export function focusConsole() {
	if (tabs.view !== "console") tabs.show("console");
	else $("term-input").focus();
}

// ── What goes with a message ─────────────────────────────────────────────────

function renderContextChip(file) {
	$("context-chip").hidden = !file;
	if (file) $("context-file").textContent = baseName(file);
}

/** The line that tells the agent what the user has open, or "" when that is off or irrelevant. */
function contextLine(text) {
	const context = $("context-share").checked && !text.startsWith("/") ? editorContext() : null;
	if (!context) return "";
	const where = context.hasSelection
		? context.startLine === context.endLine
			? `line ${context.startLine} selected`
			: `lines ${context.startLine}-${context.endLine} selected`
		: `cursor on line ${context.startLine}`;
	return `[Open in my editor: ${relativePath(context.path)}, ${where}]\n\n`;
}

function setAttachments(next) {
	attachments = next;
	$("attachments").hidden = !attachments.length;
	$("attachments").replaceChildren(
		...attachments.map(attachment =>
			h(
				"div",
				{ class: "attachment" },
				h("img", { src: attachment.url, alt: attachment.name }),
				h("button", {
					type: "button",
					text: "×",
					title: `Remove ${attachment.name}`,
					onclick: () => setAttachments(attachments.filter(other => other !== attachment)),
				}),
			),
		),
	);
}

const readAsDataUrl = file =>
	new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(reader.result);
		reader.onerror = () => reject(new Error(`Couldn't read ${file.name}.`));
		reader.readAsDataURL(file);
	});

async function addImages(files) {
	const agent = selectedAgent();
	if (!agent) return;
	if (findModel(agent.provider, agent.modelId)?.images === false) {
		toast(`${modelName(agent)} can't look at images. Pick another model to attach one.`, "error");
		return;
	}
	const generation = composerGeneration;
	const added = [];
	let overflow = false;
	for (const file of files) {
		if (!file.type.startsWith("image/")) continue;
		if (attachments.length + added.length >= MAX_IMAGES) {
			overflow = true;
			break;
		}
		if (file.size > MAX_IMAGE_BYTES) {
			toast(`${file.name} is larger than 5 MB.`, "error");
			continue;
		}
		try {
			const url = await readAsDataUrl(file);
			if (generation !== composerGeneration) return;
			added.push({ name: file.name, mimeType: file.type, data: url.slice(url.indexOf(",") + 1), url });
		} catch (err) {
			if (generation !== composerGeneration) return;
			fail(err);
		}
	}
	// Another paste or a removal may have changed the available space during the reads.
	const remaining = MAX_IMAGES - attachments.length;
	if (overflow || added.length > remaining) toast(`You can attach up to ${MAX_IMAGES} images.`, "error");
	if (added.length > remaining) added.length = remaining;
	if (added.length) setAttachments(attachments.concat(added));
}

/** Puts a file's path into the message box so the next message is about it. */
export function mentionFile(file) {
	if (!selectedAgent()) return;
	togglePane("terminal", true);
	focusConsole();
	const input = $("term-input");
	const mention = `\`${relativePath(file)}\``;
	input.value = input.value && !/\s$/.test(input.value) ? `${input.value} ${mention} ` : `${input.value}${mention} `;
	input.dispatchEvent(new Event("input", { bubbles: true }));
}

// ── Sending ──────────────────────────────────────────────────────────────────

async function runShell(agent, line) {
	const share = !line.startsWith("!!");
	const command = line.slice(share ? 1 : 2).trim();
	if (!command) return;
	shellAgents.add(agent.id);
	renderConsole();
	transcript.scrollToBottom();
	try {
		await call("agents.bash", { id: agent.id, command, share });
	} catch (err) {
		fail(err);
	} finally {
		shellAgents.delete(agent.id);
		if (selectedAgent()?.id === agent.id) {
			renderConsole();
			focusConsole();
		}
	}
}

async function submit() {
	const agent = selectedAgent();
	const input = $("term-input");
	const draft = input.value;
	const line = draft.trim();
	if (!agent || sending || shellAgents.has(agent.id) || (!line && !attachments.length)) return;
	const recalled = historyAt < history.length;
	if (line) remember(line);
	resetHistory();
	ghost.reset();
	input.value = "";
	if (line.startsWith("!")) {
		saveDraft(agent.id, "");
		return runShell(agent, line);
	}
	// Recalled lines aren't saved while browsing. Keep the submitted draft until acknowledgment.
	if (recalled) saveDraft(agent.id, draft);
	const sent = attachments;
	const images = sent.map(({ mimeType, data }) => ({ mimeType, data }));
	sending = { id: agent.id, edited: false };
	try {
		await call("agents.prompt", { id: agent.id, text: line ? contextLine(line) + line : "", images });
		if (!sending.edited) saveDraft(agent.id, "");
		if (selectedAgent()?.id === agent.id) {
			if (sent.length) setAttachments(attachments.filter(image => !sent.includes(image)));
			transcript.scrollToBottom();
		}
	} catch (err) {
		fail(err);
		if (!sending.edited && shownId === agent.id) {
			if (historyAt < history.length) historyDraft = draft;
			else {
				ghost.reset();
				input.value = draft;
			}
		}
	} finally {
		sending = null;
	}
}

export async function startNewChat() {
	const agent = selectedAgent();
	if (!agent) return;
	const confirmed = await ask({
		title: "Start a new chat?",
		message: `${agent.name} forgets this conversation and starts fresh. Your files and its process history are not touched.`,
		okLabel: "Start new chat",
	});
	if (confirmed) call("agents.newChat", { id: agent.id }).catch(fail);
}

export async function stopAgent() {
	const agent = selectedAgent();
	if (!agent) return;
	if (shellAgents.has(agent.id)) return call("agents.abortBash", { id: agent.id }).catch(fail);
	// The run's summary can arrive before the abort call returns.
	const run = agent.currentRun?.startedAt;
	if (run) stoppedRuns.set(agent.id, run);
	let restored;
	try {
		restored = await call("agents.abort", { id: agent.id });
	} catch (err) {
		if (stoppedRuns.get(agent.id) === run) stoppedRuns.delete(agent.id);
		return fail(err);
	}
	if (!restored?.length) return;
	// Notes it hadn't read yet go back into the message box, as Esc does in omp's terminal.
	const texts = restored.map(note => note.text.trim()).filter(Boolean);
	if (shownId !== agent.id) {
		saveDraft(agent.id, [...texts, loadDraft(agent.id)].filter(Boolean).join(" "));
		return;
	}
	const input = $("term-input");
	ghost.reset();
	input.value = [...texts, input.value.trim()].filter(Boolean).join(" ");
	input.dispatchEvent(new Event("input", { bubbles: true }));
	const images = restored.flatMap(note => note.images).map((image, index) => ({
		name: `image ${index + 1}`,
		mimeType: image.mimeType,
		data: image.data,
		url: `data:${image.mimeType};base64,${image.data}`,
	}));
	if (images.length) setAttachments(attachments.concat(images).slice(0, MAX_IMAGES));
	focusConsole();
}

/** omp's own permission setting for the folder changed; the default agent shows the new one. */
export function refreshFreedom() {
	const agent = selectedAgent();
	if (agent) renderFreedom(agent);
}

export function initConsole() {
	attachSlashMenu({ input: $("term-input"), anchor: $("term-form"), agentId: () => state.selectedId });
	ghost = attachGhostText({ input: $("term-input"), agentId: () => state.selectedId, onDismiss: (id, suggestion) => dismissed.set(id, suggestion) });
	$("summary-clear").addEventListener("click", clearSummaries);
	renderSound();
	$("console-sound").addEventListener("click", () => {
		soundOn = !soundOn;
		localStorage.setItem(SOUND_KEY, soundOn ? "on" : "off");
		renderSound();
		playChime();
	});
	renderTabs();
	$("term-form").addEventListener("submit", event => {
		event.preventDefault();
		submit();
	});
	$("term-input").addEventListener("input", event => {
		resetHistory();
		saveDraft(shownId, event.target.value);
		// Emptied again: the agent's guess comes back.
		if (!event.target.value) offerSuggestion();
	});
	$("term-input").addEventListener("keydown", event => {
		if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
		event.preventDefault();
		if (historyAt === history.length) historyDraft = event.target.value;
		historyAt = Math.max(0, Math.min(history.length, historyAt + (event.key === "ArrowUp" ? -1 : 1)));
		event.target.value = history[historyAt] ?? historyDraft;
	});
	$("term-input").addEventListener("paste", event => {
		const images = [...event.clipboardData.files].filter(file => file.type.startsWith("image/"));
		if (!images.length) return;
		event.preventDefault();
		addImages(images);
	});
	$("attach").addEventListener("click", () => $("file-input").click());
	$("file-input").addEventListener("change", event => {
		addImages([...event.target.files]);
		event.target.value = "";
	});
	$("context-share").checked = localStorage.getItem(SHARE_FILE_KEY) !== "off";
	$("context-share").addEventListener("change", event => localStorage.setItem(SHARE_FILE_KEY, event.target.checked ? "on" : "off"));
	onActiveFileChange(renderContextChip);
	renderContextChip(null);
	$("term-stop").addEventListener("click", stopAgent);
	$("console-new").addEventListener("click", startNewChat);
	$("console-retry").addEventListener("click", () => state.selectedId && call("agents.open", { id: state.selectedId }).catch(fail));
}

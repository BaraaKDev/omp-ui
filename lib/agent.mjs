// One agent = one saved record + (while awake) one omp process + the transcript the UI renders.
//
// The main process owns the transcript, so the window can attach or reload at any time. It receives
// a snapshot (`snapshot()`) followed by ordered `ops` batches:
//   { op: "set", item }            insert or replace by item.id
//   { op: "append", id, text }     streamed text for a text/thinking item
//   { op: "patch", id, fields }    shallow update
//   { op: "remove", id }
//
// A "run" spans one stretch of work, from `agent_start` until omp reports the session settled
// (background helper agents included). While it lasts, `meta().subagents` lists the helpers omp
// spawned; when it ends, a summary records who worked, for how long, and what it cost. Summaries
// form a history of their own beside the conversation (the console's "Process summary" tab), so
// they outlive "New chat".
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { RpcError, startOmp } from "./omp-rpc.mjs";

const OUTPUT_LIMIT = 30_000;
const TOOL_FLUSH_MS = 150;
const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor", "form"]);
const SUBAGENT_EMIT_MS = 250;
const MAX_SUMMARIES = 100;
const TASK_PREVIEW = 300;
const FINISHED_SUBAGENT = new Set(["completed", "failed", "aborted", "cancelled", "error"]);

const stringOrNull = value => typeof value === "string" ? value : null;
const strings = values => Array.isArray(values) && values.every(value => typeof value === "string");

const textOf = content =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content
					.filter(block => block?.type === "text" && typeof block.text === "string")
					.map(block => block.text)
					.join("")
			: "";

const imageCount = content => (Array.isArray(content) ? content.filter(block => block?.type === "image").length : 0);

const MAX_IMAGE_FILES = 8;
const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp)$/i;

/**
 * Picture files behind a tool result: what generate_image saved (`imagePaths`, or the same under
 * `toolCommands[].inner` when it ran as a command through bash) and the image file `read` opened
 * (`mediaPath`).
 */
function imageFilesOf(details) {
	if (!details || typeof details !== "object") return [];
	const files = [details.imagePaths, details.mediaPath];
	if (Array.isArray(details.toolCommands)) for (const command of details.toolCommands) files.push(command?.inner?.imagePaths);
	return [...new Set(files.flat().filter(file => typeof file === "string" && IMAGE_FILE.test(file)))].slice(0, MAX_IMAGE_FILES);
}

/** The console's open-file context line is not part of the request. */
const CONTEXT_LINE = /^\[Open in my editor: [^\]\n]+\]\n\n/;
/** First request to omp's word predictor can take minutes while its engine loads. */
const PREDICT_TIMEOUT_MS = 130_000;
const HISTORY_TIMEOUT_MS = 120_000;
/** Messages per `get_messages_page` request (omp allows 1–256). */
const HISTORY_PAGE_SIZE = 100;
/** Walks of the paged history restarted because the session was busy or changed in between. */
const HISTORY_PAGE_ATTEMPTS = 5;
const PAGE_RETRY_CODES = new Set(["session_busy", "stale_cursor"]);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * The side question that guesses the user's next message, like the suggestion omp's terminal shows
 * in its empty composer when a turn ends (omp offers that one to its own terminal only).
 */
const NEXT_MESSAGE_QUESTION =
	"Predict the next message I, the user, am most likely to send in this conversation. Write it exactly as I would type it: " +
	"my words, my style, one short message. Reply with that message only, with no quotes, preface or explanation. " +
	"If you can't make a useful guess, reply with nothing.";
const MAX_SUGGESTION = 500;

/** One `omp config get` value for `cwd` (project settings apply), or undefined when unreadable. */
function ompSetting(bin, cwd, key) {
	return new Promise(resolve => {
		execFile(bin, ["config", "get", key, "--json"], { cwd, windowsHide: true, timeout: 15_000 }, (err, stdout) => {
			try {
				resolve(err ? undefined : JSON.parse(stdout).value);
			} catch {
				resolve(undefined);
			}
		});
	});
}

/** The model's guess as one line for the message box, or null when it made none. */
function cleanSuggestion(answer) {
	const text = (stringOrNull(answer) ?? "")
		.replace(/<inject>[\s\S]*?<\/inject>/g, "")
		.trim()
		.replace(/^["“”'`]+|["“”'`]+$/g, "")
		.replace(/\s+/g, " ")
		.trim();
	if (!text || /^(none|nothing|n\/a)\.?$/i.test(text)) return null;
	return text.slice(0, MAX_SUGGESTION);
}

function clip(text) {
	if (text.length <= OUTPUT_LIMIT) return text;
	const half = OUTPUT_LIMIT / 2;
	return `${text.slice(0, half)}\n\n… ${text.length - OUTPUT_LIMIT} characters hidden …\n\n${text.slice(-half)}`;
}

// ── omp messages → transcript items ──────────────────────────────────────────

/**
 * A user message as an item, or null when it has nothing to show. Messages omp wrote on someone
 * else's behalf (`attribution` other than "user") are skipped unless `anyAuthor`.
 */
function userItem(message, id, anyAuthor = false) {
	if (!anyAuthor && message.attribution && message.attribution !== "user") return null;
	const text = textOf(message.content);
	const images = imageCount(message.content);
	return text || images ? { id, kind: "user", text, images } : null;
}

function toolItem(call, id, previous) {
	const tool = previous?.kind === "tool" ? previous : null;
	return {
		id,
		kind: "tool",
		callId: call.id,
		name: call.name,
		args: call.arguments ?? {},
		status: tool?.status ?? "pending",
		output: tool?.output ?? "",
		images: tool?.images ?? 0,
		imageFiles: tool?.imageFiles ?? [],
	};
}

/** Keep a running tool's progress when the final assistant message arrives. */
function assistantItems(message, mid, known) {
	const items = [];
	const content = Array.isArray(message.content) ? message.content : [];
	content.forEach((block, index) => {
		const id = `${mid}:${index}`;
		if (block?.type === "text" && stringOrNull(block.text)?.trim()) {
			items.push({ id, kind: "text", text: block.text });
		} else if (block?.type === "thinking" && stringOrNull(block.thinking)?.trim()) {
			items.push({ id, kind: "thinking", text: block.thinking });
		} else if (block?.type === "toolCall" && typeof block.id === "string" && typeof block.name === "string") {
			items.push(toolItem(block, id, known?.(id)));
		}
	});
	const endId = `${mid}:end`;
	if (message.stopReason === "error") {
		items.push({ id: endId, kind: "notice", level: "error", text: stringOrNull(message.errorMessage) || "The model returned an error." });
	} else if (message.stopReason === "aborted") {
		items.push({ id: endId, kind: "notice", level: "info", text: "Stopped." });
	}
	return items;
}

/** What a finished tool call shows: `{ status, output, images, imageFiles }`. */
const toolOutcome = result => ({
	status: result.isError ? "error" : "done",
	output: clip(textOf(result.content)),
	images: imageCount(result.content),
	imageFiles: imageFilesOf(result.details),
});

const shellOutcome = result => ({
	output: clip(stringOrNull(result.output) ?? ""),
	exitCode: result.exitCode ?? null,
	cancelled: result.cancelled === true,
	running: false,
});

const shellItem = (message, id) => ({
	id,
	kind: "shell",
	command: stringOrNull(message.command) ?? "",
	shared: message.excludeFromContext !== true,
	...shellOutcome(message),
});

/** Helpers also show messages written by the parent agent, including their assignment. */
function itemsFromMessages(messages, anyAuthor = false) {
	const items = [];
	if (!Array.isArray(messages)) return items;
	const tools = new Map();
	messages.forEach((message, index) => {
		if (!message) return;
		const mid = `h${index}`;
		if (message.role === "user") {
			const item = userItem(message, mid, anyAuthor);
			if (item) items.push(item);
		} else if (message.role === "assistant") {
			for (const item of assistantItems(message, mid)) {
				items.push(item);
				if (item.kind === "tool") tools.set(item.callId, item);
			}
		} else if (message.role === "toolResult") {
			const tool = tools.get(message.toolCallId);
			if (tool) {
				Object.assign(tool, toolOutcome(message));
				tools.delete(message.toolCallId);
			}
		} else if (message.role === "bashExecution") {
			items.push(shellItem(message, mid));
		}
	});
	return items;
}

export class Agent {
	items = [];
	seq = 0;
	pending = [];
	queue = { steering: [], followUp: [] };
	/** omp's slash-command catalog while the process runs: `{ name, aliases?, description?, input?, subcommands?, source }`. */
	commands = [];

	#host;
	#index = new Map();
	/** Only the blocks of messages still streaming can be superseded by their final content. */
	#streaming = new Map();
	#toolByCall = new Map();
	#rpc = null;
	#starting = null;
	#waking = null;
	#reloading = null;
	#state = "asleep";
	#error = null;
	#busy = false;
	#stopping = null;
	#stopVersion = 0;
	#ops = [];
	#flushTimer = null;
	#toolUpdates = new Map();
	#toolTimer = null;
	#localIds = 0;
	/** Local slash-command feedback to carry across a session switch. */
	#commandOutput = null;
	#cost = null;
	#contextPercent = null;
	#thinkingLevels = null;
	/** Session totals `{ tokens, cost }` as of the last refresh; a run's usage is the difference. */
	#usage = null;
	/** `{ startedAt, prompt, resumed, base, subagents: Map<id, entry> }` while a run is open. */
	#run = null;
	/** What starts the next run, for its summary: `{ prompt, resumed }`. */
	#nextRun = null;
	#metaTimer = null;
	/** The model's guess at the user's next message after the last run, or null. */
	#suggestion = null;
	/** The side question asking for it, while it runs: `{ recordId, answer, resolve }`. */
	#predicting = null;
	/** `!` commands still running; restarting omp would cut them off. */
	#shells = 0;

	/** @param host `{ bin, emit(event), save(), started?(agent) }`; `started` runs each time omp is up and ready */
	constructor(record, host) {
		this.record = record;
		this.#host = host;
	}

	get id() {
		return this.record.id;
	}

	get status() {
		if (this.#state !== "ready") return this.#state;
		if (this.pending.length) return "attention";
		return this.#busy ? "working" : "idle";
	}

	meta() {
		// Summaries go to the window through `summaries()` and "summary" events, not with every status update.
		const { summaries, ...record } = this.record;
		return {
			...record,
			status: this.status,
			error: this.#error,
			pending: this.pending,
			queue: this.queue,
			cost: this.#cost,
			contextPercent: this.#contextPercent,
			thinkingLevels: this.#thinkingLevels,
			suggestion: this.#suggestion,
			subagents: this.#run ? [...this.#run.subagents.values()] : [],
			/** The run in progress, `{ startedAt, prompt }`; its start names its helpers (`helperTranscript`). */
			currentRun: this.#run ? { startedAt: this.#run.startedAt, prompt: this.#run.prompt } : null,
		};
	}

	snapshot() {
		this.#flush();
		return { items: this.items, seq: this.seq };
	}

	/** Past run summaries, oldest first. */
	summaries() {
		return this.record.summaries ?? [];
	}

	clearSummaries() {
		this.record.summaries = [];
		this.#host.save();
	}

	// ── Lifecycle ────────────────────────────────────────────────────────────

	wake() {
		if (this.#stopping) return Promise.reject(new RpcError("The agent is stopping."));
		if (this.#waking) return this.#waking;
		if (this.#rpc) return this.#reloading ?? Promise.resolve();
		this.#waking = this.#start().finally(() => {
			this.#waking = null;
		});
		return this.#waking;
	}

	async #start() {
		const { record } = this;
		this.#state = "starting";
		this.#error = null;
		this.#emitMeta();
		let rpc;
		try {
			const dir = await stat(record.cwd).catch(() => null);
			if (this.#stopping) throw new RpcError("The agent was stopped.");
			if (!dir?.isDirectory()) throw new Error(`The folder "${record.cwd}" no longer exists.`);
			const args = ["--mode", "rpc-ui", "--cwd", record.cwd, "--allow-home", "--session-id", record.sessionId];
			// The console starts exactly like `omp` in a terminal: omp's own default model, effort and
			// permissions. A model picked later is a session change omp keeps on resume; permissions
			// picked later are a launch flag like every other agent's.
			if (record.kind !== "console") {
				args.push("--model", `${record.provider}/${record.modelId}`, "--thinking", record.thinking);
			}
			if (record.approvalMode) args.push("--approval-mode", record.approvalMode);
			if (record.instructions) args.push("--append-system-prompt", record.instructions);
			const startup = startOmp({
				bin: this.#host.bin,
				args,
				cwd: record.cwd,
				onFrame: frame => this.#onFrame(frame),
				onExit: (exited, code) => this.#onExit(exited, code),
			});
			rpc = this.#starting = startup.rpc;
			await startup.ready;
			await rpc.request("set_event_filter", { events: null, messageUpdates: "delta" });
			await rpc.request("set_subagent_subscription", { level: "progress" });
			this.#setCommands((await rpc.request("get_available_commands").catch(() => null))?.commands);
			const messages = await this.#fetchHistory(rpc);
			if (this.#stopping || this.#starting !== rpc) throw new RpcError("The agent was stopped.");
			this.#resetItems(itemsFromMessages(messages));
			this.#starting = null;
			this.#rpc = rpc;
			this.#state = "ready";
			await this.#refresh();
			if (this.#stopping || this.#rpc !== rpc) throw new RpcError("The agent was stopped.");
			this.#host.started?.(this);
		} catch (err) {
			rpc?.stop();
			await rpc?.exited;
			if (!this.#stopping) {
				this.#state = "error";
				this.#error = err.message;
				this.#emitMeta();
			}
			throw err;
		}
	}

	/**
	 * The whole conversation. One `get_messages` request is the quick way; when it fails (too large to
	 * answer in one go, timed out, refused), the history is read page by page instead.
	 */
	async #fetchHistory(rpc) {
		try {
			const { messages } = await rpc.request("get_messages", {}, HISTORY_TIMEOUT_MS);
			if (Array.isArray(messages)) return messages;
		} catch {
			// Read it in pages below.
		}
		for (let attempt = 1; ; attempt++) {
			try {
				const messages = [];
				let cursor;
				do {
					const page = await rpc.request("get_messages_page", { ...(cursor ? { cursor } : {}), limit: HISTORY_PAGE_SIZE }, HISTORY_TIMEOUT_MS);
					if (!Array.isArray(page?.messages)) throw new RpcError("omp returned an unreadable conversation.");
					messages.push(...page.messages);
					cursor = page?.nextCursor;
				} while (cursor);
				return messages;
			} catch (err) {
				// A session that is busy (compacting, a background command finishing) or that changed
				// between two pages is read again from the start, once it has had a moment.
				if (attempt >= HISTORY_PAGE_ATTEMPTS || !PAGE_RETRY_CODES.has(err.code)) throw err;
				await delay(500 * attempt);
			}
		}
	}

	/** Leaving the folder, deleting the agent or quitting supersedes any pending restart. */
	async stop() {
		this.#stopVersion++;
		if (this.#stopping || this.#state !== "asleep") await this.#close();
		if (this.items.length || this.#ops.length) this.#clearItems([]);
	}

	#close() {
		if (this.#stopping) return this.#stopping;
		const rpc = this.#starting ?? this.#rpc;
		rpc?.stop();
		this.#stopping = Promise.all([rpc?.exited, this.#waking?.catch(() => {})]).then(() => {
			this.#stopping = null;
			this.#state = "asleep";
			this.#error = null;
			this.#emitMeta();
		});
		return this.#stopping;
	}

	#onExit(rpc, code) {
		if (rpc !== this.#rpc && rpc !== this.#starting) return;
		this.#rpc = null;
		this.#starting = null;
		this.#reloading = null;
		this.#busy = false;
		this.#run = null;
		this.#nextRun = null;
		this.#dropSuggestion();
		this.pending = [];
		this.queue = { steering: [], followUp: [] };
		this.#haltTools();
		if (this.#stopping || this.#waking) return; // #close or #start reports the final state
		this.#state = "error";
		const detail = rpc.stderrTail.trim().split("\n").slice(-3).join("\n");
		this.#error = `omp stopped unexpectedly (exit code ${code}).${detail ? `\n${detail}` : ""}`;
		this.#emitMeta();
	}

	// ── Commands from the UI ─────────────────────────────────────────────────

	async prompt(text, images) {
		await this.wake();
		if (this.#dropSuggestion()) this.#emitMeta();
		// A slash command that omp finishes locally never echoes a user message; show what was typed.
		const localId = text.startsWith("/") ? `local-${++this.#localIds}` : null;
		if (localId) this.#set({ id: localId, kind: "user", text, images: 0 });
		this.#commandOutput = localId ? [] : null;
		// A message sent while a run is open steers that run; the run keeps the message that started it.
		const next = this.#run ? null : { prompt: text.replace(CONTEXT_LINE, "").slice(0, TASK_PREVIEW), resumed: false };
		if (next) this.#nextRun = next;
		try {
			const result = await this.#request("prompt", { message: text, images, streamingBehavior: "steer" }, 90_000);
			if (result?.agentInvoked === false) {
				if (this.#nextRun === next) this.#nextRun = null;
				// Local commands can change sessions without sending prompt_result or agent_end.
				await this.#refresh();
			} else if (localId) {
				this.#remove(localId);
			}
		} catch (err) {
			// A late answer can still start the run, which then needs its prompt.
			if (err.code !== "timeout" && this.#nextRun === next) this.#nextRun = null;
			if (localId) this.#remove(localId);
			throw err;
		} finally {
			this.#commandOutput = null;
		}
	}

	/**
	 * Picks up the run that was cut off when its omp process last ended (the app closed, omp
	 * crashed): omp's `resume` continues the interrupted turn, and the agent brings back the helper
	 * agents it had running from their saved transcripts.
	 */
	async resumeUnfinished() {
		await this.wake();
		const unfinished = this.record.unfinished;
		if (!unfinished) throw new RpcError("There is no unfinished work to resume.");
		if (this.#busy) throw new RpcError("The agent is already working.");
		if (this.#dropSuggestion()) this.#emitMeta();
		this.#nextRun = { prompt: unfinished.prompt ?? null, resumed: true };
		try {
			await this.#request("resume", {}, 60_000);
		} catch (err) {
			this.#nextRun = null;
			throw err;
		}
	}

	dismissUnfinished() {
		delete this.record.unfinished;
		this.#persist();
	}

	/**
	 * Stops the run like Esc in omp's terminal UI: notes still waiting to be read come back as
	 * `{ text, images }` for the message box instead of starting a fresh run on their own.
	 */
	async abort() {
		if (!this.#rpc) return [];
		let restored;
		try {
			restored = await this.#rpc.request("abort_and_restore_queue");
		} catch (err) {
			// An older omp doesn't know the command; a plain abort still stops the run.
			if (!/unknown command/i.test(err.message)) throw err;
			await this.#rpc.request("abort");
			return [];
		}
		return [...(restored?.steering ?? []), ...(restored?.followUp ?? [])]
			.filter(entry => typeof entry?.text === "string")
			.map(entry => ({
				text: entry.text.replace(CONTEXT_LINE, ""),
				images: Array.isArray(entry.images) ? entry.images.filter(image => typeof image?.data === "string" && typeof image.mimeType === "string") : [],
			}));
	}

	/**
	 * Runs a shell command in the agent's omp session. With `share`, omp records the output in the
	 * conversation so the agent can refer to it.
	 */
	async bash(command, share) {
		await this.wake();
		// The agent sees a shared command's output, so its guess no longer follows the conversation.
		if (share && this.#dropSuggestion()) this.#emitMeta();
		const id = `local-${++this.#localIds}`;
		this.#set({ id, kind: "shell", command, output: "", exitCode: null, cancelled: false, shared: share, running: true });
		let result;
		this.#shells++;
		try {
			result = await this.#request("bash", { command, excludeFromContext: !share }, 0);
		} catch (err) {
			this.#remove(id);
			throw err;
		} finally {
			this.#shells--;
		}
		this.#patch(id, shellOutcome(result ?? {}));
	}

	async abortBash() {
		if (this.#rpc) await this.#rpc.request("abort_bash");
	}

	/**
	 * omp's guess at the rest of the word being typed in `text` (a draft, `cursor` a UTF-16 offset),
	 * or null. Never starts omp: a sleeping agent has no predictor yet.
	 */
	async predictWord(text, cursor) {
		if (!this.#rpc) return null;
		const result = await this.#rpc.request("predict_word", { text, cursor }, PREDICT_TIMEOUT_MS);
		return typeof result?.suffix === "string" && result.suffix ? result.suffix : null;
	}

	/**
	 * What a helper agent of this agent did, as transcript items. `runStartedAt` names the run it
	 * worked in (the current one, or one of the saved summaries).
	 */
	async helperTranscript(helperId, runStartedAt) {
		const helper = this.#run?.startedAt === runStartedAt
			? this.#run.subagents.get(helperId)
			: this.summaries()
					.find(summary => (summary.startedAt ?? Number(summary.id.slice("summary-".length))) === runStartedAt)
					?.subagents.find(sub => sub.id === helperId);
		if (!helper) throw new RpcError("That helper agent is no longer in the history.");
		// omp reads the transcripts of helpers it knows in this process; older ones are read from
		// the file omp saved them to.
		if (this.#rpc) {
			for (const selector of [helper.sessionFile ? { sessionFile: helper.sessionFile } : null, { subagentId: helperId }]) {
				if (!selector) continue;
				const result = await this.#rpc.request("get_subagent_messages", selector, HISTORY_TIMEOUT_MS).catch(() => null);
				if (result?.messages?.length) return itemsFromMessages(result.messages, true);
			}
		}
		if (!helper.sessionFile?.endsWith(".jsonl")) return [];
		const text = await readFile(helper.sessionFile, "utf8").catch(() => "");
		const messages = [];
		for (const line of text.split("\n")) {
			if (!line.trim()) continue;
			try {
				const entry = JSON.parse(line);
				if (entry?.type === "message" && entry.message) messages.push(entry.message);
			} catch {
				// A line still being written.
			}
		}
		return itemsFromMessages(messages, true);
	}

	/**
	 * Asks the agent's own model, as a side question over the conversation, to guess the user's next
	 * message, as omp's terminal does when a turn ends with an empty composer. The guess arrives in
	 * `meta().suggestion`. Follows omp's `composer.predictions` setting (an extra billed request per
	 * finished run) and `composer.predictionTimeoutMs`.
	 */
	async suggestNext() {
		if (!this.#rpc || this.#busy || this.pending.length || this.#predicting) return;
		const [enabled, timeoutMs] = await Promise.all([
			ompSetting(this.#host.bin, this.record.cwd, "composer.predictions"),
			ompSetting(this.#host.bin, this.record.cwd, "composer.predictionTimeoutMs"),
		]);
		const rpc = this.#rpc;
		if (enabled !== true || !rpc || this.#busy || this.#predicting) return;
		const asking = { recordId: null, answer: undefined, resolve: null };
		this.#predicting = asking;
		let answer = null;
		try {
			const { record } = await rpc.request("btw", { question: NEXT_MESSAGE_QUESTION, inject: false });
			asking.recordId = record?.id ?? null;
			if (asking.answer === undefined && this.#predicting === asking) {
				const wait = Math.max(1000, Number(timeoutMs) || 15_000);
				let timer;
				answer = await new Promise(resolve => {
					asking.resolve = resolve;
					timer = setTimeout(() => {
						if (asking.recordId) rpc.request("btw_cancel", { recordId: asking.recordId }).catch(() => {});
						resolve(null);
					}, wait);
				}).finally(() => clearTimeout(timer));
			} else {
				answer = asking.answer ?? null;
			}
		} catch {
			// Another side question is running, the model is unavailable: no suggestion this time.
		}
		if (this.#predicting !== asking) return; // a new message or run replaced it
		this.#predicting = null;
		this.#suggestion = cleanSuggestion(answer);
		// The guess cost a request; counted now, it is not charged to the next run's summary.
		await this.#refresh().catch(() => this.#emitMeta());
	}

	/** Cancel any question in flight and report whether the visible guess changed. */
	#dropSuggestion() {
		const asking = this.#predicting;
		if (asking) {
			this.#predicting = null;
			if (asking.recordId) this.#rpc?.request("btw_cancel", { recordId: asking.recordId }).catch(() => {});
			asking.resolve?.(null);
		}
		const changed = this.#suggestion !== null;
		this.#suggestion = null;
		return changed;
	}

	#onSideAnswer(record) {
		const asking = this.#predicting;
		if (!asking || !record || record.status === "running") return;
		// Before omp acknowledges the question its id is not known yet; the question itself tells.
		if (asking.recordId ? record.id !== asking.recordId : record.question !== NEXT_MESSAGE_QUESTION) return;
		asking.answer = record.status === "complete" ? record.answer : null;
		asking.resolve?.(asking.answer);
	}

	/** Tells omp's predictor whether a suggestion shown for `text` at `cursor` was taken. */
	predictFeedback(text, cursor, suggestion, accepted) {
		this.#rpc?.request("predict_word_feedback", { text, cursor, suggestion, accepted }).catch(() => {});
	}

	respond(requestId, answer) {
		const request = this.pending.find(entry => entry.id === requestId);
		const rpc = this.#starting ?? this.#rpc;
		if (!request || !rpc || this.#stopping) throw new RpcError("That question is no longer open.");
		const reply = { type: "extension_ui_response", id: requestId };
		if (answer.cancelled === true) {
			reply.cancelled = true;
		} else if (request.method === "confirm") {
			reply.confirmed = answer.confirmed === true;
		} else if (request.method === "form") {
			if (!answer.data || typeof answer.data !== "object") throw new RpcError("Missing form answers.");
			reply.data = answer.data;
		} else {
			if (typeof answer.value !== "string") throw new RpcError("Missing answer.");
			if (request.method === "select" && !request.options.includes(answer.value)) {
				throw new RpcError("That choice is not one of the options.");
			}
			reply.value = answer.value;
		}
		rpc.send(reply);
		this.pending = this.pending.filter(entry => entry.id !== requestId);
		this.#emitMeta();
	}

	async newChat() {
		await this.wake();
		const sessionId = randomUUID();
		const result = await this.#request("new_session", { sessionId });
		if (result?.cancelled) throw new RpcError("omp did not start a new chat.");
		this.#changeSession(sessionId);
		this.#resetItems();
		await this.#refresh();
	}

	#changeSession(sessionId) {
		this.record.sessionId = sessionId;
		delete this.record.unfinished;
		this.#busy = false;
		this.#run = null;
		this.#nextRun = null;
		this.#usage = null;
		this.#cost = null;
		this.#contextPercent = null;
		this.pending = [];
		this.queue = { steering: [], followUp: [] };
		this.#dropSuggestion();
		this.#persist();
	}

	async setModel(provider, modelId) {
		// The console's launch never names a model, so a pick can only reach it through its session.
		if (this.record.kind === "console" || this.#waking) await this.wake();
		if (this.#rpc) {
			await this.#rpc.request("set_model", { provider, modelId });
			await this.#refresh();
			return;
		}
		Object.assign(this.record, { provider, modelId });
		this.#persist();
	}

	async setThinking(level) {
		if (this.#waking) await this.wake();
		if (this.#rpc) {
			await this.#rpc.request("set_thinking_level", { level });
			await this.#refresh();
			return;
		}
		this.record.thinking = level;
		this.#persist();
	}

	rename(name) {
		this.record.name = name;
		this.#persist();
	}

	/** Permissions and instructions are launch flags, so a running agent restarts to apply them. */
	async setLaunchSettings(settings) {
		if (this.#busy || this.pending.length) {
			throw new RpcError("The agent is in the middle of something. Stop it first, then change this setting.");
		}
		if (this.#shells) throw new RpcError("A command is still running. Stop it first, then change this setting.");
		Object.assign(this.record, settings);
		this.#persist();
		if (!this.#stopping && (this.#rpc || this.#waking)) {
			// The console launches without --thinking and omp doesn't keep the effort on resume, so
			// the effort picked for it is put back once it is running again.
			const { kind, thinking } = this.record;
			const version = this.#stopVersion;
			await this.#close();
			if (version !== this.#stopVersion) return;
			// Not awaited: the settings dialog must close before startup questions.
			this.wake()
				.then(() => (kind === "console" && thinking && this.record.thinking !== thinking ? this.setThinking(thinking) : null))
				.catch(() => {});
		}
	}

	#request(type, params, timeoutMs) {
		if (!this.#rpc) throw new RpcError("The agent is not running.");
		return this.#rpc.request(type, params, timeoutMs);
	}

	// ── State sync ───────────────────────────────────────────────────────────

	/** Returns true if the session was still current when the responses arrived. */
	async #refresh() {
		const rpc = this.#rpc;
		if (!rpc) return;
		const output = this.#commandOutput;
		const sessionId = this.record.sessionId;
		const [state, stats] = await Promise.all([
			rpc.request("get_state"),
			rpc.request("get_session_stats").catch(() => null),
		]);
		const { record } = this;
		if (rpc !== this.#rpc || record.sessionId !== sessionId) return;
		if (!state || typeof state !== "object") throw new RpcError("omp returned an unreadable session.");
		const changed = stringOrNull(state.sessionId) && state.sessionId !== sessionId;
		if (changed) {
			// A local slash command can move omp to a different conversation.
			this.#changeSession(state.sessionId);
			const reload = this.#fetchHistory(rpc).then(messages => {
				if (rpc === this.#rpc && record.sessionId === state.sessionId) this.#resetItems(itemsFromMessages(messages), output);
			});
			this.#reloading = reload;
			try {
				await reload;
			} catch (err) {
				if (rpc === this.#rpc && record.sessionId === state.sessionId) {
					this.#resetItems([], output);
					this.#notice("error", err.message);
				}
				throw err;
			} finally {
				if (this.#reloading === reload) this.#reloading = null;
			}
			if (rpc !== this.#rpc || record.sessionId !== state.sessionId) return;
		}
		const provider = stringOrNull(state.model?.provider) || record.provider;
		const modelId = stringOrNull(state.model?.id) || record.modelId;
		const thinking = stringOrNull(state.configuredThinkingLevel) || record.thinking;
		if (provider !== record.provider || modelId !== record.modelId || thinking !== record.thinking) {
			Object.assign(record, { provider, modelId, thinking });
			this.#host.save();
		}
		this.#thinkingLevels = Array.isArray(state.thinkingLevels) ? state.thinkingLevels : null;
		const percent = stats?.contextUsage?.percent ?? state.contextUsage?.percent;
		this.#contextPercent = Number.isFinite(percent) ? percent : null;
		this.#cost = Number.isFinite(stats?.cost) ? stats.cost : null;
		if (stats) this.#usage = { tokens: Number.isFinite(stats.tokens?.total) ? stats.tokens.total : 0, cost: this.#cost ?? 0 };
		this.#emitMeta();
		return !changed;
	}

	#persist() {
		this.#host.save();
		this.#emitMeta();
	}

	#emitMeta() {
		clearTimeout(this.#metaTimer);
		this.#metaTimer = null;
		this.#host.emit({ type: "agent", agent: this.meta() });
	}

	/** Helper agents report progress on every step; the window needs a few updates a second at most. */
	#emitMetaSoon() {
		this.#metaTimer ??= setTimeout(() => this.#emitMeta(), SUBAGENT_EMIT_MS);
	}

	#setCommands(commands) {
		this.commands = Array.isArray(commands) ? commands.filter(command => {
			if (typeof command?.name !== "string") return false;
			if (command.aliases != null && !strings(command.aliases)) return false;
			if (command.input?.hint != null && typeof command.input.hint !== "string") return false;
			const subs = command.subcommands;
			return subs == null || (Array.isArray(subs) && subs.every(sub => typeof sub?.name === "string"));
		}) : [];
		this.#host.emit({ type: "commands", agentId: this.id, commands: this.commands });
	}

	// ── Runs and helper agents ───────────────────────────────────────────────

	#openRun() {
		if (!this.#run) {
			const next = this.#nextRun ?? { prompt: null, resumed: false };
			this.#nextRun = null;
			this.#run = { startedAt: Date.now(), ...next, base: this.#usage ?? { tokens: 0, cost: 0 }, subagents: new Map() };
			// Saved now, cleared when the run settles: if the process ends first (the app closes, omp
			// crashes), the next start finds it and offers to resume. A resumed run keeps the request
			// it is continuing.
			this.record.unfinished = { startedAt: this.#run.startedAt, prompt: next.prompt ?? this.record.unfinished?.prompt ?? null };
			this.#host.save();
		}
		return this.#run;
	}

	/** Merges a `subagent_lifecycle` payload or a `subagent_progress` snapshot into the open run. */
	#trackSubagent(info) {
		if (!stringOrNull(info?.id)) return;
		const run = this.#openRun();
		const known = run.subagents.get(info.id);
		const agent = stringOrNull(info.agent);
		let status = info.status === "started" ? "running" : (stringOrNull(info.status) ?? "running");
		// A progress snapshot can trail the lifecycle frame that finished the helper.
		if (known && FINISHED_SUBAGENT.has(known.status) && !FINISHED_SUBAGENT.has(status)) status = known.status;
		run.subagents.set(info.id, {
			id: info.id,
			// A helper brought back from its transcript reports its own name as its type.
			agent: (agent && agent !== info.id ? agent : null) ?? known?.agent ?? this.#spawnedAs(info.id) ?? agent ?? "task",
			role: stringOrNull(info.modelRole) ?? known?.role ?? null,
			// `provider/id`; the bare `resolvedModel` may carry a `:thinking` suffix.
			model: stringOrNull(info.resolvedModelIdentity ?? info.resolvedModel ?? info.modelOverride?.[0]) ?? known?.model ?? null,
			task: (stringOrNull(info.assignment) ?? known?.task ?? "").slice(0, TASK_PREVIEW),
			status,
			// The helper's own transcript, kept by omp beside the session.
			sessionFile: stringOrNull(info.sessionFile) ?? known?.sessionFile ?? null,
			tokens: Number.isFinite(info.tokens) ? info.tokens : known?.tokens ?? 0,
			cost: Number.isFinite(info.cost) ? info.cost : known?.cost ?? 0,
			durationMs: Number.isFinite(info.durationMs) ? info.durationMs : known?.durationMs ?? 0,
			startedAt: known?.startedAt ?? Date.now() - (Number.isFinite(info.durationMs) ? info.durationMs : 0),
		});
		this.#emitMetaSoon();
	}

	/** The agent type the newest `task` call gave the helper named `id`, or null. */
	#spawnedAs(id) {
		for (let index = this.items.length - 1; index >= 0; index--) {
			const item = this.items[index];
			if (item.kind !== "tool" || item.name !== "task" || !Array.isArray(item.args?.tasks)) continue;
			const spec = item.args.tasks.find(task => task?.name === id);
			if (spec) return stringOrNull(spec.agent) ?? "task";
		}
		return null;
	}

	/** Records what a finished run took: wall time, and tokens and cost per agent. */
	#summarize(run) {
		const usage = this.#usage ?? run.base;
		const now = Date.now();
		const summary = {
			id: `summary-${run.startedAt}`,
			startedAt: run.startedAt,
			prompt: run.prompt,
			resumed: run.resumed || undefined,
			durationMs: now - run.startedAt,
			main: {
				name: this.record.name,
				provider: this.record.provider,
				modelId: this.record.modelId,
				tokens: Math.max(0, usage.tokens - run.base.tokens),
				cost: Math.max(0, usage.cost - run.base.cost),
			},
			subagents: [...run.subagents.values()].map(({ startedAt, ...entry }) =>
				FINISHED_SUBAGENT.has(entry.status) ? entry : { ...entry, status: "stopped", durationMs: now - startedAt },
			),
		};
		const history = (this.record.summaries ??= []);
		history.push(summary);
		if (history.length > MAX_SUMMARIES) history.splice(0, history.length - MAX_SUMMARIES);
		this.#host.emit({ type: "summary", agentId: this.id, summary });
		this.#host.save();
	}

	/** The main turn can end while helpers are still working. Only settlement closes the run. */
	async #endTurn(settled) {
		const run = settled ? this.#run : null;
		if (run) {
			this.#run = null;
			// A process shutting down must leave the run available to resume.
			if (!this.#stopping) {
				delete this.record.unfinished;
				this.#host.save();
			}
		}
		if (this.#busy || !settled) {
			this.#busy = false;
			this.#haltTools();
		}
		this.#emitMeta();
		if (await this.#refresh() && run) this.#summarize(run);
	}

	// ── Transcript mutation ──────────────────────────────────────────────────

	#op(op) {
		const last = this.#ops.at(-1);
		if (op.op === "append" && last?.op === "append" && last.id === op.id) {
			last.text += op.text;
			return;
		}
		this.#ops.push(op);
		this.#flushTimer ??= setImmediate(() => this.#flush());
	}

	#flush() {
		clearImmediate(this.#flushTimer);
		this.#flushTimer = null;
		if (!this.#ops.length) return;
		const ops = this.#ops;
		this.#ops = [];
		this.#host.emit({ type: "ops", agentId: this.id, seq: ++this.seq, ops });
	}

	#item(id) {
		return this.items[this.#index.get(id)];
	}

	#set(item, streamingMessage) {
		if (streamingMessage !== undefined) {
			let blocks = this.#streaming.get(streamingMessage);
			if (!blocks) this.#streaming.set(streamingMessage, (blocks = new Set()));
			blocks.add(item.id);
		}
		const index = this.#index.get(item.id);
		if (index === undefined) {
			this.#index.set(item.id, this.items.length);
			this.items.push(item);
		} else {
			const previous = this.items[index];
			if (isDeepStrictEqual(previous, item)) return;
			if (previous.kind === "tool") this.#toolByCall.delete(previous.callId);
			this.items[index] = item;
		}
		if (item.kind === "tool" && (item.status === "pending" || item.status === "running")) this.#toolByCall.set(item.callId, item.id);
		// A copy: ops are sent in batches, and later deltas in the same batch mutate the live item.
		this.#op({ op: "set", item: { ...item } });
	}

	#patch(id, fields) {
		const item = this.#item(id);
		if (!item) return;
		Object.assign(item, fields);
		this.#op({ op: "patch", id, fields });
	}

	#remove(id) {
		const index = this.#index.get(id);
		if (index === undefined) return;
		const item = this.items[index];
		if (item.kind === "tool") this.#toolByCall.delete(item.callId);
		this.#index.delete(id);
		this.items.splice(index, 1);
		for (let i = index; i < this.items.length; i++) this.#index.set(this.items[i].id, i);
		this.#op({ op: "remove", id });
	}

	#notice(level, text) {
		if (!stringOrNull(text)) return;
		const item = { id: `local-${++this.#localIds}`, kind: "notice", level, text };
		if (level === "output") this.#commandOutput?.push(item);
		this.#set(item);
	}

	#clearItems(items) {
		clearImmediate(this.#flushTimer);
		this.#flushTimer = null;
		this.#ops = [];
		this.#streaming.clear();
		this.#toolByCall.clear();
		this.#toolUpdates.clear();
		clearTimeout(this.#toolTimer);
		this.#toolTimer = null;
		this.items = items;
		this.#index.clear();
	}

	#resetItems(items = [], output) {
		if (output) for (const item of output) items.push(item);
		this.#clearItems(items);
		items.forEach((item, index) => {
			this.#index.set(item.id, index);
			if (item.kind === "tool" && item.status === "pending") {
				item.status = "stopped";
				this.#toolByCall.set(item.callId, item.id);
			}
		});
		this.seq++;
		this.#host.emit({ type: "reset", agentId: this.id });
	}

	/** Tool calls that will never finish (process gone, turn interrupted) stop spinning. */
	#haltTools() {
		this.#streaming.clear();
		this.#flushToolUpdates();
		for (const id of this.#toolByCall.values()) {
			const item = this.#item(id);
			if (item.status === "pending" || item.status === "running") this.#patch(id, { status: "stopped" });
		}
	}

	/** Applies one complete live message; `mid` namespaces the ids of its items. */
	#ingest(message, mid) {
		if (message.role === "user") {
			const item = userItem(message, mid);
			if (item) this.#set(item);
		} else if (message.role === "assistant") {
			this.#ingestAssistant(message, mid);
		} else if (message.role === "bashExecution") {
			this.#set(shellItem(message, mid));
		}
	}

	#ingestAssistant(message, mid, streaming = false) {
		const stale = this.#streaming.get(mid);
		this.#streaming.delete(mid);
		for (const item of assistantItems(message, mid, id => this.#item(id))) {
			stale?.delete(item.id);
			this.#set(item, streaming ? mid : undefined);
		}
		if (stale) for (const id of stale) this.#remove(id);
	}

	#finishTool(callId, result) {
		const id = this.#toolByCall.get(callId);
		if (!id) return;
		this.#toolByCall.delete(callId);
		this.#toolUpdates.delete(id);
		this.#patch(id, toolOutcome(result));
	}

	#flushToolUpdates() {
		clearTimeout(this.#toolTimer);
		this.#toolTimer = null;
		for (const [id, partial] of this.#toolUpdates) this.#patch(id, { output: clip(textOf(partial?.content)) });
		this.#toolUpdates.clear();
	}

	// ── Frames from omp ──────────────────────────────────────────────────────

	#onFrame(frame) {
		switch (frame.type) {
			case "agent_start":
				this.#busy = true;
				this.#dropSuggestion();
				this.#openRun();
				this.#emitMeta();
				break;
			case "btw_record":
				this.#onSideAnswer(frame.record);
				break;
			case "agent_end":
			case "session_settled":
				if (frame.type === "agent_end" && frame.isTerminal === false) break;
				this.#endTurn(frame.type === "session_settled").catch(() => {});
				break;
			case "subagent_lifecycle":
				this.#trackSubagent(frame.payload);
				break;
			case "subagent_progress":
				if (frame.payload?.progress) this.#trackSubagent({ agent: frame.payload.agent, ...frame.payload.progress });
				break;
			case "message_start":
				if (typeof frame.messageId === "string" && frame.message?.role === "user") this.#ingest(frame.message, frame.messageId);
				break;
			case "message_update":
				if (typeof frame.messageId === "string" && frame.assistantMessageEvent) this.#onDelta(frame.messageId, frame.assistantMessageEvent);
				break;
			case "message_end":
				if (typeof frame.messageId === "string" && frame.message) this.#ingest(frame.message, frame.messageId);
				break;
			case "tool_execution_start": {
				const id = this.#toolByCall.get(frame.toolCallId);
				if (id) this.#patch(id, { status: "running", ...(frame.args ? { args: frame.args } : {}) });
				break;
			}
			case "tool_execution_update": {
				const id = this.#toolByCall.get(frame.toolCallId);
				if (!id) break;
				this.#toolUpdates.set(id, frame.partialResult);
				this.#toolTimer ??= setTimeout(() => this.#flushToolUpdates(), TOOL_FLUSH_MS);
				break;
			}
			case "tool_execution_end":
				this.#finishTool(frame.toolCallId, { ...frame.result, isError: frame.isError || frame.result?.isError });
				break;
			case "available_commands_update":
				this.#setCommands(frame.commands);
				break;
			case "queue_update":
				this.queue = { steering: strings(frame.steering) ? frame.steering : [], followUp: strings(frame.followUp) ? frame.followUp : [] };
				this.#emitMeta();
				break;
			case "extension_ui_request":
				this.#onUiRequest(frame);
				break;
			case "command_output":
				this.#notice("output", frame.text);
				break;
			case "notice":
				this.#notice(frame.level === "error" ? "error" : frame.level === "warning" ? "warn" : "info", frame.message);
				break;
			case "extension_error":
				this.#notice("warn", `An extension failed (${stringOrNull(frame.extensionPath) ?? "unknown"}): ${stringOrNull(frame.error) ?? "unknown error"}`);
				break;
			case "prompt_result":
				// Other failures already arrive as the failed assistant message; a cost cap sends no request.
				if (frame.error?.code === "cost_cap") this.#notice("error", frame.error.message);
				break;
			case "auto_compaction_start":
			case "manual_compaction_start":
				this.#notice("info", "Summarizing the earlier conversation to free up room…");
				break;
			case "auto_compaction_end":
			case "manual_compaction_end":
				if (frame.errorMessage && !frame.skipped) this.#notice("warn", `Summarizing failed: ${frame.errorMessage}`);
				break;
			case "auto_retry_start":
				this.#notice("info", `The model did not respond${Number.isFinite(frame.attempt) ? ` (attempt ${frame.attempt})` : ""}. Trying again…`);
				break;
			case "retry_fallback_applied":
				if (stringOrNull(frame.from) && stringOrNull(frame.to)) this.#notice("warn", `${frame.from} is unavailable; switched to ${frame.to}.`);
				this.#refresh().catch(() => {});
				break;
			case "model_changed":
			case "thinking_level_changed":
				this.#refresh().catch(() => {});
				break;
			case "response":
				// A failure reported after its request was already acknowledged.
				if (frame.success === false) this.#notice("error", frame.error);
				break;
		}
	}

	/** `messageUpdates: "delta"` frames: blocks start empty and grow by deltas; `*_end` is final. */
	#onDelta(mid, event) {
		if (event.contentIndex != null && !Number.isSafeInteger(event.contentIndex)) return;
		const id = `${mid}:${event.contentIndex ?? 0}`;
		switch (event.type) {
			case "start":
				if (event.message) this.#ingestAssistant(event.message, mid, true);
				break;
			case "text_start":
				this.#set({ id, kind: "text", text: "" }, mid);
				break;
			case "thinking_start":
				this.#set({ id, kind: "thinking", text: "" }, mid);
				break;
			case "text_delta":
			case "thinking_delta": {
				if (typeof event.delta !== "string") return;
				const kind = event.type === "text_delta" ? "text" : "thinking";
				let item = this.#item(id);
				if (item?.kind !== kind) {
					item = { id, kind, text: "" };
					this.#set(item, mid);
				}
				item.text += event.delta;
				this.#op({ op: "append", id, text: event.delta });
				break;
			}
			case "text_end":
			case "thinking_end":
				if (typeof event.content === "string" && this.#item(id)?.text !== event.content) this.#patch(id, { text: event.content });
				break;
			case "toolcall_start":
			case "toolcall_end": {
				const call = event.type === "toolcall_start" ? event.block : event.toolCall;
				if (typeof call?.id === "string" && typeof call.name === "string") this.#set(toolItem(call, id), mid);
				break;
			}
		}
	}

	#onUiRequest(frame) {
		if (DIALOG_METHODS.has(frame.method)) {
			if (typeof frame.id !== "string" || (frame.method === "select" && !strings(frame.options))) return;
			this.pending.push({
				id: frame.id,
				method: frame.method,
				title: stringOrNull(frame.title) ?? "",
				message: stringOrNull(frame.message) ?? "",
				options: frame.options ?? [],
				optionDetails: Array.isArray(frame.optionDetails) ? frame.optionDetails : [],
				approval: frame.approval === true,
				placeholder: stringOrNull(frame.placeholder) ?? "",
				secret: frame.secret === true,
				prefill: stringOrNull(frame.prefill) ?? "",
				html: stringOrNull(frame.html) ?? "",
			});
			this.#emitMeta();
			return;
		}
		switch (frame.method) {
			case "cancel":
				this.pending = this.pending.filter(entry => entry.id !== frame.targetId);
				this.#emitMeta();
				break;
			case "notify":
				this.#notice(
					frame.notifyType === "error" ? "error" : frame.notifyType === "warning" ? "warn" : "info",
					frame.message,
				);
				break;
			case "open_url":
				if (stringOrNull(frame.launchUrl || frame.url)) {
					this.#notice("info", `${stringOrNull(frame.instructions) || "Open this link to continue:"}\n${frame.launchUrl || frame.url}`);
				}
				break;
		}
	}
}

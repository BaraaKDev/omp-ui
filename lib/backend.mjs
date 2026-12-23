// Everything the window can ask for, as named handlers: the open folder and its files, the agents
// working in it, and the models omp has connected. Free of Electron imports; the main process
// injects the few desktop services it needs (`desktop`).
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { watch } from "node:fs";
import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Agent } from "./agent.mjs";

const WINDOWS = process.platform === "win32";
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const MODEL_TIMEOUT_MS = 15_000;
const MAX_RECENT = 8;
const WATCH_DEBOUNCE_MS = 150;
const WATCH_BATCH_LIMIT = 400;
const APPROVAL_MODES = new Set(["always-ask", "write", "yolo"]);
const THINKING_LEVELS = new Set(["auto", "off", "minimal", "low", "medium", "high", "xhigh", "max"]);
/** Never shown in the explorer and never reported by the watcher: huge and not meant for editing. */
const HIDDEN_DIRS = new Set([".git"]);
const UNWATCHED_DIRS = new Set([...HIDDEN_DIRS, "node_modules"]);
const compareNames = new Intl.Collator(undefined, { sensitivity: "base", numeric: true }).compare;
const MAX_IMAGE_BYTES = 40 * 1024 * 1024;
const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp)$/i;
/** Where omp's generate_image saves its pictures, as `omp-image-<id>.<ext>`. */
const GENERATED_IMAGES = path.resolve(tmpdir());
const GENERATED_IMAGE = /^omp-image-[\w-]+\.(?:png|jpe?g|gif|webp)$/i;
/** Device names Windows reserves in every folder, with or without an extension. */
const RESERVED_NAME = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.[^.]*)?$/i;
/** Another program (an antivirus scan, the search indexer) briefly holding a file blocks replacing it. */
const BUSY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const RENAME_ATTEMPTS = 8;

/** The picture type its first bytes announce, or null for anything else. */
function imageType(bytes) {
	const ascii = (start, end) => bytes.toString("latin1", start, end);
	if (bytes.length > 8 && bytes.readUInt32BE(0) === 0x89504e47 && bytes.readUInt32BE(4) === 0x0d0a1a0a) return "image/png";
	if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
	if (bytes.length > 6 && (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a")) return "image/gif";
	if (bytes.length > 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
	return null;
}

/** A failure whose message is meant for the user. */
class UserError extends Error {
	expected = true;
}

const samePath = (a, b) => (WINDOWS ? a.toLowerCase() === b.toLowerCase() : a === b);
const cleanName = value => String(value ?? "").trim().replace(/\s+/g, " ").slice(0, 60);
const cleanInstructions = value => String(value ?? "").trim().slice(0, 8000);
/** What a folder's console conversation is called until the user renames it. */
const CONSOLE_NAME = "Default";

function requireOption(set, value, label) {
	if (!set.has(value)) throw new UserError(`Unknown ${label}.`);
	return value;
}

function requireFileName(value) {
	const name = String(value ?? "").trim();
	if (!name || name === "." || name === ".." || /[\\/:*?"<>|\u0000-\u001f]/.test(name)) throw new UserError("That name isn't allowed.");
	// Windows can create these but its own tools then can't open, rename or delete them.
	if (WINDOWS && (name.endsWith(".") || RESERVED_NAME.test(name))) {
		throw new UserError(name.endsWith(".") ? "A name can't end with a dot on Windows." : `"${name}" is a name Windows reserves for devices.`);
	}
	return name;
}

/** `rename`, retried while another program briefly holds the destination open. */
async function replaceFile(from, to) {
	for (let attempt = 1; ; attempt++) {
		try {
			return await rename(from, to);
		} catch (err) {
			if (!WINDOWS || !BUSY_CODES.has(err.code) || attempt >= RENAME_ATTEMPTS) throw err;
			await new Promise(resolve => setTimeout(resolve, 50 * 2 ** attempt));
		}
	}
}

/** Lowercased for comparing agent names: two agents shouldn't share one. */
const nameKey = name => name.toLocaleLowerCase();

async function requireDir(input) {
	if (typeof input !== "string" || !input.trim()) throw new UserError("Choose a folder.");
	const dir = path.resolve(input.trim());
	const info = await stat(dir).catch(() => null);
	if (!info?.isDirectory()) throw new UserError(`"${dir}" is not a folder on this computer.`);
	return dir;
}

const nonempty = value => typeof value === "string" && value.length > 0;
const validColors = colors =>
	[colors.background, colors.titleBar, colors.symbol].every(value => typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value));

function validSettings(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const { recent, appearance } = value;
	if (recent !== undefined && (!Array.isArray(recent) || !recent.every(nonempty))) return false;
	return appearance === undefined || (typeof appearance?.dark === "boolean" && validColors(appearance));
}

function normalizeUsage(member) {
	if (!Number.isFinite(member.tokens)) member.tokens = 0;
	if (!Number.isFinite(member.cost)) member.cost = 0;
}

function normalizeSummary(summary) {
	if (!nonempty(summary?.id) || !summary.main || typeof summary.main !== "object" || !Array.isArray(summary.subagents)) return false;
	const start = summary.startedAt ?? Number(summary.id.slice("summary-".length));
	if (!Number.isFinite(start) || Math.abs(start) > 8.64e15) return false; // valid Date range
	normalizeUsage(summary.main);
	if (!Number.isFinite(summary.durationMs)) summary.durationMs = 0;
	if (typeof summary.prompt !== "string") delete summary.prompt;
	for (const key of ["name", "provider", "modelId"]) {
		if (typeof summary.main[key] !== "string") delete summary.main[key];
	}
	for (const sub of summary.subagents) {
		if (!nonempty(sub?.id)) return false;
		for (const key of ["agent", "role", "model", "task", "status", "sessionFile", "transcriptPath"]) {
			if (typeof sub[key] !== "string") delete sub[key];
		}
		if (!Number.isFinite(sub.durationMs)) sub.durationMs = 0;
		normalizeUsage(sub);
	}
	return true;
}

function validAgents(value) {
	if (!Array.isArray(value)) return false;
	const ids = new Set();
	for (const record of value) {
		if (!record || ![record.id, record.name, record.cwd, record.sessionId].every(nonempty) || ids.has(record.id)) return false;
		ids.add(record.id);
		if (record.kind !== "console" && ![record.provider, record.modelId, record.thinking].every(nonempty)) return false;
		// The console runs on omp's own permission setting until the user picks one for it.
		if ((record.kind !== "console" || record.approvalMode !== undefined) && !APPROVAL_MODES.has(record.approvalMode)) return false;
		if (record.instructions !== undefined && typeof record.instructions !== "string") return false;
		if (record.unfinished && !Number.isFinite(record.unfinished.startedAt)) return false;
		if (record.summaries === undefined) continue;
		if (!Array.isArray(record.summaries)) return false;
		if (!record.summaries.every(normalizeSummary)) return false;
	}
	return true;
}

/**
 * @param options.ompBin   path of the omp executable
 * @param options.dataDir  where agents and settings are saved
 * @param options.emit     sends one event object to the window
 * @param options.desktop  `{ pickFolder(), trash(path), reveal(path), applyAppearance(appearance) }`
 */
export async function createBackend({ ompBin, dataDir, emit, desktop }) {
	const agentsFile = path.join(dataDir, "agents.json");
	const settingsFile = path.join(dataDir, "settings.json");

	/** @type {Map<string, Agent>} */
	const agents = new Map();
	let models = [];
	let modelsError = null;
	const corrupt = new Map();
	const settings = { recent: [], ...(await readJson(settingsFile, {}, validSettings)) };
	/** `{ root, name }` of the open folder. */
	let workspace = null;
	let stopWatching = null;
	let switching = false;
	let closing = false;
	const removed = new Set();

	// ── Persistence ─────────────────────────────────────────────────────────

	async function archiveCorrupt(file) {
		const backup = corrupt.get(file);
		if (!backup) return;
		await rename(file, backup);
		corrupt.delete(file);
	}

	async function readJson(file, fallback, valid) {
		let bytes;
		try {
			bytes = await readFile(file);
		} catch (err) {
			if (err.code === "ENOENT") return fallback;
			throw new Error(`Could not read ${file}: ${err.message}`);
		}
		try {
			const value = JSON.parse(utf8.decode(bytes));
			if (valid(value)) return value;
		} catch (err) {
			if (!(err instanceof SyntaxError) && err.code !== "ERR_ENCODING_INVALID_ENCODED_DATA") throw err;
		}
		const backup = file.replace(/\.json$/, `.corrupt-${Date.now()}.json`);
		corrupt.set(file, backup);
		let message = `omp IDE couldn't read ${path.basename(file)} and is using defaults.`;
		try {
			await archiveCorrupt(file);
			message += ` The original is saved at ${backup}.`;
		} catch (err) {
			// Leave the original in place and retry the backup before any replacement.
			message += ` Couldn't move the original: ${err.message}`;
		}
		emit({ type: "notice", kind: "error", message });
		return fallback;
	}

	// Queue at most one more write per file. Read the latest state only when its turn comes.
	const queued = new Set();
	const failed = new Map();
	let saving = Promise.resolve();
	function queueWrite(file) {
		if (queued.has(file)) return;
		queued.add(file);
		saving = saving
			.then(async () => {
				queued.delete(file);
				const value = file === agentsFile ? Array.from(agents.values(), agent => agent.record) : settings;
				const json = JSON.stringify(value, null, "\t");
				await mkdir(dataDir, { recursive: true });
				await archiveCorrupt(file);
				await writeFile(`${file}.tmp`, json);
				await replaceFile(`${file}.tmp`, file);
				failed.delete(file);
			})
			.catch(err => {
				const what = file === agentsFile ? "agents" : "settings";
				const message = `omp IDE couldn't save its ${what}: ${err.message}`;
				failed.set(file, message);
				emit({ type: "notice", kind: "error", message });
			});
	}
	function saveFile(file) {
		queueWrite(file);
		for (const pending of failed.keys()) queueWrite(pending);
	}
	const saveAgents = () => saveFile(agentsFile);

	const host = {
		bin: ompBin,
		save: saveAgents,
		started: agent => refreshInheritedApproval(agent),
		/** A deleted agent's process still reports while it shuts down; that must not bring it back. */
		emit(event) {
			if (agents.has(event.agent?.id ?? event.agentId)) emit(event);
		},
	};

	// ── Models ──────────────────────────────────────────────────────────────

	function listModels() {
		return new Promise((resolve, reject) => {
			const options = { maxBuffer: 64 * 1024 * 1024, windowsHide: true, timeout: MODEL_TIMEOUT_MS, killSignal: "SIGKILL" };
			execFile(ompBin, ["models", "--json"], options, (err, stdout, stderr) => {
				if (err) {
					if (err.killed) return reject(new Error("omp did not return its models in time."));
					const reason = err.code === "ENOENT" ? `omp was not found at "${ompBin}".` : stderr.trim() || err.message;
					return reject(new Error(`Could not ask omp for its models: ${reason}`));
				}
				try {
					resolve(
						JSON.parse(stdout)
							.models.filter(model => model.kind === "chat")
							.map(model => ({
								provider: model.provider,
								id: model.id,
								name: model.name || model.id,
								contextWindow: model.contextWindow ?? null,
								thinking: model.thinking ?? [],
								images: model.input?.includes("image") ?? false,
							})),
					);
				} catch {
					reject(new Error("omp returned a model list this app could not read."));
				}
			});
		});
	}

	/** `omp config get` lookups still running (child → its end); quitting ends them rather than leaving them behind. */
	const lookups = new Map();

	/** omp's `tools.approvalMode` for a folder (its project config included), or null if omp can't say. */
	function configuredApproval(root) {
		if (closing) return Promise.resolve(null);
		return new Promise(resolve => {
			const options = { cwd: root, windowsHide: true, timeout: MODEL_TIMEOUT_MS, killSignal: "SIGKILL" };
			const child = execFile(ompBin, ["config", "get", "tools.approvalMode", "--json"], options, (err, stdout) => {
				try {
					resolve(err ? null : (JSON.parse(stdout).value ?? null));
				} catch {
					resolve(null);
				}
			});
			const done = new Promise(settle => {
				child.once("close", settle);
				child.once("error", settle);
			}).then(() => lookups.delete(child));
			lookups.set(child, done);
		});
	}

	async function refreshModels() {
		try {
			models = await listModels();
			modelsError = null;
		} catch (err) {
			modelsError = err.message;
		}
		emit({ type: "models", models, modelsError });
	}

	/** Names tell agents apart in the list and the console, so each one in a folder is unique. */
	function requireFreeName(name, self = null) {
		const key = nameKey(name);
		const other = folderAgents().find(agent => agent !== self && nameKey(agent.record.name) === key);
		if (other) throw new UserError(`Another agent here is already called "${other.record.name}".`);
	}

	/**
	 * The default agent with no permission setting of its own runs on omp's, which omp reads again
	 * every time it starts; check it again then too, so the window shows the one in force.
	 */
	async function refreshInheritedApproval(agent) {
		if (!isConsole(agent) || agent.record.approvalMode || !workspace || !samePath(agent.record.cwd, workspace.root)) return;
		const { root } = workspace;
		const mode = await configuredApproval(root);
		// No answer (omp busy, quitting) keeps the last one rather than guessing.
		if (mode === null || workspace?.root !== root || !agents.has(agent.id) || mode === workspace.approvalMode) return;
		workspace.approvalMode = mode;
		emit({ type: "approval", root, approvalMode: mode });
	}

	function requireModel(provider, modelId) {
		if (!models.some(model => model.provider === provider && model.id === modelId)) {
			throw new UserError("Pick a model from the list.");
		}
	}

	// ── Workspace ───────────────────────────────────────────────────────────

	/**
	 * Every folder has one console agent ("Default" until renamed): its default omp session, launched
	 * like `omp` in a terminal. It is listed with the agents the user creates, but can't be deleted.
	 */
	const isConsole = agent => agent.record.kind === "console";
	const folderAgents = () =>
		workspace ? [...agents.values()].filter(agent => samePath(agent.record.cwd, workspace.root)) : [];

	const session = () => ({
		workspace,
		recent: settings.recent,
		agents: folderAgents().map(agent => agent.meta()),
		models,
		modelsError,
	});

	function watchWorkspace(root) {
		const changed = new Set();
		let timer = null;
		const watcher = watch(root, { recursive: true }, (_kind, file) => {
			if (workspace?.root !== root) return;
			// Once a full refresh is inevitable, stop collecting paths for this batch.
			if (changed.size > WATCH_BATCH_LIMIT || !file || file.split(path.sep).some(part => UNWATCHED_DIRS.has(part))) return;
			changed.add(path.join(root, file));
			timer ??= setTimeout(() => {
				timer = null;
				// Past the limit the window refreshes everything instead of walking a huge list.
				emit({ type: "fs", paths: changed.size > WATCH_BATCH_LIMIT ? null : [...changed] });
				changed.clear();
			}, WATCH_DEBOUNCE_MS);
		});
		watcher.on("error", () => {}); // the folder itself went away; listings report that
		return () => {
			watcher.close();
			clearTimeout(timer);
		};
	}

	/** Agents belong to their folder: leaving it stops them, and their conversations are kept. */
	async function openWorkspace(input) {
		let root;
		try {
			root = await requireDir(input);
		} catch (err) {
			// A recent folder that was moved or deleted stops being offered.
			if (settings.recent.includes(input)) {
				settings.recent = settings.recent.filter(dir => dir !== input);
				saveFile(settingsFile);
			}
			throw err;
		}
		if (switching || closing) throw new UserError("The folder is already closing.");
		const approval = configuredApproval(root);
		const stopNext = watchWorkspace(root);
		switching = true;
		let approvalMode;
		try {
			[approvalMode] = await Promise.all([approval, ...folderAgents().map(agent => agent.stop())]);
			if (closing) throw new UserError("omp IDE is closing.");
		} catch (err) {
			stopNext();
			throw err;
		} finally {
			switching = false;
		}
		stopWatching?.();
		/** `approvalMode`: what the default agent runs on until it gets its own setting. */
		workspace = { root, name: path.basename(root) || root, approvalMode };
		stopWatching = stopNext;
		if (!folderAgents().some(isConsole)) {
			const record = { id: randomUUID(), kind: "console", name: CONSOLE_NAME, cwd: root, sessionId: randomUUID(), createdAt: Date.now() };
			agents.set(record.id, new Agent(record, host));
			saveAgents();
		}
		if (settings.recent[0] !== root) {
			settings.recent = [root, ...settings.recent.filter(dir => !samePath(dir, root))].slice(0, MAX_RECENT);
			saveFile(settingsFile);
		}
		return session();
	}

	function insideWorkspace(full) {
		const relative = path.relative(workspace.root, full);
		return !(relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative));
	}

	/** Resolves a path from the window and refuses anything outside the open folder. */
	function inWorkspace(input) {
		if (!workspace) throw new UserError("Open a folder first.");
		if (typeof input !== "string" || !input) throw new UserError("Missing path.");
		const full = path.resolve(workspace.root, input);
		if (!insideWorkspace(full)) throw new UserError("That file is outside the open folder.");
		return full;
	}

	/**
	 * A picture the console may show, as a full path, or null: an image in the open folder, or one
	 * omp's generate_image saved.
	 */
	function shownImage(input) {
		if (typeof input !== "string" || !path.isAbsolute(input) || !IMAGE_FILE.test(input)) return null;
		const full = path.resolve(input);
		if (samePath(path.dirname(full), GENERATED_IMAGES) && GENERATED_IMAGE.test(path.basename(full))) return full;
		return workspace && insideWorkspace(full) ? full : null;
	}

	function inWorkspaceNotRoot(input) {
		const full = inWorkspace(input);
		if (samePath(full, workspace.root)) throw new UserError("That can't be done to the open folder itself.");
		return full;
	}

	const fsError = (err, what) =>
		new UserError(
			err.code === "ENOENT"
				? `${what} no longer exists.`
				: err.code === "EEXIST"
					? `${what} already exists.`
					: err.code === "EPERM" || err.code === "EACCES" || err.code === "EBUSY"
						? `${what} is locked or you don't have permission.`
						: `${what}: ${err.message}`,
		);

	// ── Agents ──────────────────────────────────────────────────────────────

	function requireAgent(id) {
		const agent = agents.get(id);
		if (!agent || !workspace || !samePath(agent.record.cwd, workspace.root)) throw new UserError("That agent no longer exists.");
		if (switching || closing) throw new UserError("The folder is closing.");
		return agent;
	}

	function parseImages(input) {
		if (input == null || (Array.isArray(input) && !input.length)) return undefined;
		if (!Array.isArray(input) || input.length > 8) throw new UserError("Attach at most 8 images.");
		return input.map(image => {
			if (typeof image?.data !== "string" || !/^image\/[\w.+-]+$/.test(image?.mimeType ?? "")) {
				throw new UserError("One of the attachments is not an image.");
			}
			return { type: "image", mimeType: image.mimeType, data: image.data };
		});
	}

	// ── Handlers ────────────────────────────────────────────────────────────

	const handlers = {
		session,

		/** The window frame's colours for the chosen theme, kept so the next launch starts in them. */
		"appearance.set": ({ system, dark, background, titleBar, symbol }) => {
			const look = { dark: dark === true, background, titleBar, symbol };
			if (!validColors(look)) throw new Error("Theme colours must be six-digit hex.");
			const previous = settings.appearance;
			if (system === true) {
				if (previous) {
					delete settings.appearance;
					saveFile(settingsFile);
				}
				desktop.applyAppearance({ system: true, ...look });
				return null;
			}
			if (previous?.dark !== look.dark || previous.background !== background || previous.titleBar !== titleBar || previous.symbol !== symbol) {
				settings.appearance = look;
				saveFile(settingsFile);
			}
			desktop.applyAppearance(look);
			return null;
		},

		"workspace.pick": async () => {
			const dir = await desktop.pickFolder(workspace?.root);
			return dir ? openWorkspace(dir) : null;
		},
		"workspace.open": ({ dir }) => openWorkspace(dir),

		"models.refresh": async () => {
			await refreshModels();
			return { models, modelsError };
		},

		"fs.list": async ({ dir }) => {
			const full = inWorkspace(dir);
			let entries;
			try {
				entries = await readdir(full, { withFileTypes: true });
			} catch (err) {
				throw fsError(err, `"${path.basename(full)}"`);
			}
			// A symbolic link or junction lists as itself; what it points at decides file or folder.
			const listed = await Promise.all(
				entries.map(async entry => {
					const file = path.join(full, entry.name);
					const dir = entry.isSymbolicLink() ? Boolean((await stat(file).catch(() => null))?.isDirectory()) : entry.isDirectory();
					return { name: entry.name, path: file, dir };
				}),
			);
			return listed
				.filter(entry => !(entry.dir && HIDDEN_DIRS.has(entry.name)))
				.sort((a, b) => Number(b.dir) - Number(a.dir) || compareNames(a.name, b.name));
		},

		"fs.read": async ({ path: input }) => {
			const full = inWorkspace(input);
			let bytes;
			try {
				const info = await stat(full);
				if (info.isDirectory()) throw new UserError(`"${path.basename(full)}" is a folder.`);
				if (info.size > MAX_FILE_BYTES) return { path: full, tooLarge: true };
				bytes = await readFile(full);
			} catch (err) {
				if (err.code === "ENOENT" || err.code === "ENOTDIR") return { path: full, missing: true };
				throw err.expected ? err : fsError(err, `"${path.basename(full)}"`);
			}
			if (bytes.includes(0)) return { path: full, binary: true };
			let text;
			try {
				text = utf8.decode(bytes);
			} catch {
				return { path: full, binary: true };
			}
			const bom = text.charCodeAt(0) === 0xfeff;
			return { path: full, text: bom ? text.slice(1) : text, bom };
		},

		"fs.write": async ({ path: input, text, bom }) => {
			const full = inWorkspaceNotRoot(input);
			if (typeof text !== "string") throw new UserError("Nothing to save.");
			try {
				await mkdir(path.dirname(full), { recursive: true });
				await writeFile(full, bom ? `\ufeff${text}` : text);
			} catch (err) {
				throw fsError(err, `"${path.basename(full)}"`);
			}
			return null;
		},

		"fs.create": async ({ dir, name, kind }) => {
			const full = path.join(inWorkspace(dir), requireFileName(name));
			try {
				if (kind === "folder") await mkdir(full);
				else await writeFile(full, "", { flag: "wx" });
			} catch (err) {
				throw fsError(err, `"${path.basename(full)}"`);
			}
			return { path: full };
		},

		"fs.rename": async ({ path: input, name }) => {
			const from = inWorkspaceNotRoot(input);
			const to = path.join(path.dirname(from), requireFileName(name));
			// A case-only rename is the same file on Windows and must stay possible.
			if (!samePath(from, to) && (await stat(to).catch(() => null))) throw new UserError(`"${path.basename(to)}" already exists.`);
			try {
				await rename(from, to);
			} catch (err) {
				throw fsError(err, `"${path.basename(from)}"`);
			}
			return { path: to };
		},

		"fs.trash": async ({ path: input }) => {
			const full = inWorkspaceNotRoot(input);
			try {
				await desktop.trash(full);
			} catch {
				throw new UserError(`"${path.basename(full)}" couldn't be moved to the Recycle Bin. It may be open in another program.`);
			}
			return null;
		},

		"fs.reveal": ({ path: input }) => {
			desktop.reveal(inWorkspace(input));
			return null;
		},

		"image.reveal": ({ path: input }) => {
			const full = shownImage(input);
			if (!full) throw new UserError("That picture can't be shown.");
			desktop.reveal(full);
			return null;
		},

		"agents.create": body => {
			if (!workspace) throw new UserError("Open a folder first.");
			if (switching || closing) throw new UserError("The folder is closing.");
			requireModel(body.provider, body.modelId);
			let name = cleanName(body.name);
			if (name) requireFreeName(name);
			else {
				const taken = new Set(folderAgents().map(agent => nameKey(agent.record.name)));
				let n = 1;
				while (taken.has(nameKey(`Agent ${n}`))) n++;
				name = `Agent ${n}`;
			}
			const record = {
				id: randomUUID(),
				name,
				cwd: workspace.root,
				provider: body.provider,
				modelId: body.modelId,
				thinking: requireOption(THINKING_LEVELS, body.thinking ?? "auto", "thinking effort"),
				approvalMode: requireOption(APPROVAL_MODES, body.approvalMode ?? "write", "permission setting"),
				instructions: cleanInstructions(body.instructions),
				sessionId: randomUUID(),
				createdAt: Date.now(),
			};
			const agent = new Agent(record, host);
			agents.set(record.id, agent);
			saveAgents();
			emit({ type: "agent", agent: agent.meta() });
			agent.wake().catch(() => {}); // a failed start is reported through the agent's status
			return agent.meta();
		},

		"agents.update": async ({ id, ...body }) => {
			const agent = requireAgent(id);
			const { record } = agent;
			if ("name" in body) {
				const name = cleanName(body.name);
				if (!name) throw new UserError("Give the agent a name.");
				if (name !== record.name) {
					requireFreeName(name, agent);
					agent.rename(name);
				}
			}
			if (body.provider && body.modelId && (body.provider !== record.provider || body.modelId !== record.modelId)) {
				requireModel(body.provider, body.modelId);
				await agent.setModel(body.provider, body.modelId);
			}
			if ("thinking" in body && body.thinking !== record.thinking) {
				await agent.setThinking(requireOption(THINKING_LEVELS, body.thinking, "thinking effort"));
			}
			const launch = {};
			if ("approvalMode" in body && body.approvalMode !== record.approvalMode) {
				launch.approvalMode = requireOption(APPROVAL_MODES, body.approvalMode, "permission setting");
			}
			if ("instructions" in body) {
				const instructions = cleanInstructions(body.instructions);
				if (instructions !== (record.instructions ?? "")) launch.instructions = instructions;
			}
			if (Object.keys(launch).length) await agent.setLaunchSettings(launch);
			return agent.meta();
		},

		"agents.delete": async ({ id }) => {
			const agent = requireAgent(id);
			if (isConsole(agent)) throw new UserError("The omp console can't be deleted.");
			agents.delete(id);
			saveAgents();
			emit({ type: "agent_removed", agentId: id });
			const stop = agent.stop();
			removed.add(stop);
			try {
				await stop;
			} finally {
				removed.delete(stop);
			}
			return null;
		},

		"agents.open": ({ id }) => {
			requireAgent(id)
				.wake()
				.catch(() => {});
			return null;
		},

		"agents.transcript": ({ id }) => requireAgent(id).snapshot(),

		/** The agent's slash commands; empty until its omp process has started. */
		"agents.commands": ({ id }) => requireAgent(id).commands,

		/** Summaries of the agent's past runs, oldest first. */
		"agents.summaries": ({ id }) => requireAgent(id).summaries(),

		/** The transcript of one of the agent's helper agents, as items. */
		"agents.helperTranscript": ({ id, helperId, runStartedAt }) => requireAgent(id).helperTranscript(String(helperId ?? ""), Number(runStartedAt)),

		"agents.clearSummaries": ({ id }) => {
			requireAgent(id).clearSummaries();
			return null;
		},

		/** omp's ghost text for a draft: `{ suffix }`, null when it has none or its predictor is unavailable. */
		"agents.predict": async ({ id, text, cursor }) => {
			if (typeof text !== "string" || !Number.isInteger(cursor)) return { suffix: null };
			const suffix = await requireAgent(id)
				.predictWord(text, cursor)
				.catch(() => null);
			return { suffix };
		},

		/** Starts a guess at the user's next message; it arrives as the agent's `suggestion`. */
		"agents.suggestNext": ({ id }) => {
			requireAgent(id)
				.suggestNext()
				.catch(() => {});
			return null;
		},

		"agents.predictFeedback": ({ id, text, cursor, suggestion, accepted }) => {
			if (typeof text === "string" && Number.isInteger(cursor) && typeof suggestion === "string") {
				requireAgent(id).predictFeedback(text, cursor, suggestion, accepted === true);
			}
			return null;
		},

		"agents.prompt": async ({ id, text, images }) => {
			const message = typeof text === "string" ? text.trim() : "";
			const attached = parseImages(images);
			if (!message && !attached) throw new UserError("Type a message first.");
			await requireAgent(id).prompt(message, attached);
			return null;
		},

		/** Stops the run and hands back the notes still waiting to be read, for the message box. */
		"agents.abort": ({ id }) => requireAgent(id).abort(),

		/** Continues the run its omp process left unfinished when it last ended. */
		"agents.resume": async ({ id }) => {
			await requireAgent(id).resumeUnfinished();
			return null;
		},

		"agents.dismissUnfinished": ({ id }) => {
			requireAgent(id).dismissUnfinished();
			return null;
		},

		"agents.respond": ({ id, requestId, ...answer }) => {
			requireAgent(id).respond(String(requestId ?? ""), answer);
			return null;
		},

		"agents.newChat": async ({ id }) => {
			await requireAgent(id).newChat();
			return null;
		},

		"agents.bash": async ({ id, command, share }) => {
			if (typeof command !== "string" || !command.trim()) throw new UserError("Type a command first.");
			await requireAgent(id).bash(command, share !== false);
			return null;
		},

		"agents.abortBash": async ({ id }) => {
			await requireAgent(id).abortBash();
			return null;
		},
	};

	// ── Startup ─────────────────────────────────────────────────────────────

	for (const record of await readJson(agentsFile, [], validAgents)) {
		// Migrate the legacy built-in console name.
		if (record.kind === "console" && record.name === "omp") record.name = CONSOLE_NAME;
		agents.set(record.id, new Agent(record, host));
	}
	await refreshModels();
	if (settings.recent[0]) await openWorkspace(settings.recent[0]).catch(() => {}); // last folder is gone: start screen

	return {
		handlers,
		/** `{ dark, background, titleBar, symbol }` saved by the last theme, or undefined before any. */
		appearance: () => settings.appearance,
		/** A picture for the console as `{ bytes, type }`, or null when it isn't one it may show. */
		async image(input) {
			const full = shownImage(input);
			if (!full) return null;
			try {
				const info = await stat(full);
				if (!info.isFile() || info.size > MAX_IMAGE_BYTES) return null;
				const bytes = await readFile(full);
				const type = imageType(bytes);
				return type ? { bytes, type } : null;
			} catch {
				return null;
			}
		},
		async shutdown() {
			closing = true;
			stopWatching?.();
			for (const child of lookups.keys()) child.kill("SIGKILL");
			const stops = [...removed, ...lookups.values()];
			for (const agent of agents.values()) stops.push(agent.stop());
			await Promise.all(stops);
			await saving;
			for (const file of failed.keys()) queueWrite(file);
			await saving;
			if (failed.size) throw new Error([...failed.values()].join("\n"));
		},
	};
}

// Client for one `omp --mode rpc-ui` child process: newline-delimited JSON over stdio.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const STDERR_TAIL = 4000;
const KILL_GRACE_MS = 5000;

/** A failure whose message is meant for the user (omp refused, the agent stopped, …). */
export class RpcError extends Error {
	expected = true;

	constructor(message, code) {
		super(message);
		this.code = code;
	}
}

class OmpRpc {
	#child;
	#onFrame;
	#pending = new Map();
	#seq = 0;
	#chunks = null;
	#exited = false;
	stderrTail = "";
	/** Resolves when the process has exited. */
	exited;

	constructor(child, onFrame) {
		this.#child = child;
		this.#onFrame = onFrame;
		this.exited = new Promise(resolve => child.once("close", resolve));
		child.stdin.on("error", () => {}); // EPIPE after the child died; the exit handler reports it
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", text => {
			this.stderrTail = (this.stderrTail + text).slice(-STDERR_TAIL);
		});
		child.stdout.setEncoding("utf8");
		createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", line => this.#line(line));
	}

	send(frame) {
		if (!this.#exited) this.#child.stdin.write(`${JSON.stringify(frame)}\n`);
	}

	/** `timeoutMs: 0` waits as long as the process lives (a shell command can run for minutes). */
	request(type, params = {}, timeoutMs = 30_000) {
		if (this.#exited) return Promise.reject(new RpcError("The agent is not running."));
		const id = `ui-${++this.#seq}`;
		return new Promise((resolve, reject) => {
			const timer =
				timeoutMs > 0
					? setTimeout(() => {
							this.#pending.delete(id);
							reject(new RpcError(`omp did not answer "${type}" in time.`, "timeout"));
						}, timeoutMs)
					: undefined;
			this.#pending.set(id, { resolve, reject, timer });
			this.send({ id, type, ...params });
		});
	}

	/** Closing stdin lets omp flush and dispose the session; kill only if it lingers. */
	stop() {
		if (this.#exited || this.#child.stdin.writableEnded) return;
		this.#child.stdin.end();
		const timer = setTimeout(() => this.#child.kill(), KILL_GRACE_MS).unref();
		this.#child.once("close", () => clearTimeout(timer));
	}

	markExited() {
		this.#exited = true;
		for (const { reject, timer } of this.#pending.values()) {
			clearTimeout(timer);
			reject(new RpcError("The agent stopped before answering."));
		}
		this.#pending.clear();
	}

	#line(line) {
		if (!line) return;
		let frame;
		try {
			frame = JSON.parse(line);
		} catch {
			return;
		}
		if (frame.type === "rpc_chunk") {
			frame = this.#reassemble(frame);
			if (!frame) return;
		}
		const waiter = frame.type === "response" && frame.id ? this.#pending.get(frame.id) : undefined;
		if (!waiter) {
			this.#onFrame(frame);
			return;
		}
		this.#pending.delete(frame.id);
		clearTimeout(waiter.timer);
		if (frame.success) waiter.resolve(frame.data);
		else waiter.reject(new RpcError(frame.error || "omp refused the request.", frame.code));
	}

	/** Protocol v2: an oversized frame arrives as an uninterrupted run of base64 chunks. */
	#reassemble(chunk) {
		if (chunk.index === 0) {
			this.#chunks = { id: chunk.chunkId, count: chunk.count, bytes: chunk.byteLength, parts: [] };
		}
		const run = this.#chunks;
		if (!run || run.id !== chunk.chunkId || run.count !== chunk.count || chunk.index !== run.parts.length) {
			this.#chunks = null;
			return null;
		}
		run.parts.push(Buffer.from(chunk.data, "base64"));
		if (run.parts.length < run.count) return null;
		this.#chunks = null;
		const bytes = Buffer.concat(run.parts);
		if (bytes.length !== run.bytes) return null;
		try {
			return JSON.parse(bytes.toString("utf8"));
		} catch {
			return null;
		}
	}
}

/**
 * Spawns omp and resolves once it is ready and on protocol v2.
 * `onExit(rpc, code)` fires only for a process that became ready.
 */
export function startOmp({ bin, args, cwd, onFrame, onExit }) {
	return new Promise((resolve, reject) => {
		const child = spawn(bin, args, { cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
		let ready = false;
		let startupError = "";
		const rpc = new OmpRpc(child, frame => {
			if (ready) {
				onFrame(frame);
			} else if (frame.type === "ready") {
				ready = true;
				const negotiate = frame.supportedProtocolVersions?.includes(2)
					? rpc.request("negotiate_protocol", { protocolVersion: 2 })
					: Promise.resolve();
				negotiate.then(
					() => resolve(rpc),
					err => {
						rpc.stop();
						reject(err);
					},
				);
			} else if (frame.type === "notice" && frame.level === "error") {
				startupError = frame.message;
			}
		});
		child.once("error", err => {
			rpc.markExited();
			if (!ready) reject(new Error(`Could not start omp (${bin}): ${err.message}`));
		});
		child.once("close", code => {
			rpc.markExited();
			if (ready) onExit(rpc, code);
			else reject(new Error(startupError || rpc.stderrTail.trim() || `omp exited with code ${code} while starting.`));
		});
	});
}

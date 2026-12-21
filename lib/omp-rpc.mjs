// Client for one `omp --mode rpc-ui` child process: newline-delimited JSON over stdio.
import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";

const STDERR_TAIL = 4000;
const KILL_GRACE_MS = 5000;
const DRAIN_MS = 2000;
const READY_TIMEOUT_MS = 30_000;
const MAX_FRAME_BYTES = 64 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });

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
	#maxFrameBytes = MAX_FRAME_BYTES;
	#exited = false;
	stderrTail = "";
	/** Resolves once omp has exited and its output has drained or reached the drain deadline. */
	exited;

	constructor(child, onFrame) {
		this.#child = child;
		this.#onFrame = onFrame;
		this.exited = new Promise(resolve => {
			let drain;
			child.once("exit", code => {
				this.#exited = true;
				// Keep reading final responses, but don't wait forever on inherited pipes.
				drain = setTimeout(() => {
					for (const stream of child.stdio) if (!stream.destroyed) stream.destroy();
					resolve(code);
				}, DRAIN_MS);
			});
			child.once("close", code => {
				clearTimeout(drain);
				resolve(code); // also handles spawn failures, which have no exit event
			});
		});
		child.stdin.on("error", () => {}); // EPIPE after the child died; the exit handler reports it
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", text => {
			this.stderrTail = (this.stderrTail + text).slice(-STDERR_TAIL);
		});
		child.stdout.setEncoding("utf8");
		createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", line => this.#line(line));
	}

	send(frame) {
		if (!this.#exited && this.#child.stdin.writable) this.#child.stdin.write(`${JSON.stringify(frame)}\n`);
	}

	/** `timeoutMs: 0` waits as long as the process lives (a shell command can run for minutes). */
	request(type, params = {}, timeoutMs = 30_000) {
		if (this.#exited || !this.#child.stdin.writable) return Promise.reject(new RpcError("The agent is not running."));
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
		const timer = setTimeout(() => {
			if (this.#exited) return;
			if (process.platform !== "win32") return this.#child.kill("SIGKILL");
			const args = ["/PID", String(this.#child.pid), "/T", "/F"];
			execFile("taskkill", args, { windowsHide: true, timeout: KILL_GRACE_MS }, err => {
				if (err && !this.#exited) this.#child.kill("SIGKILL");
			});
		}, KILL_GRACE_MS).unref();
		this.exited.then(() => clearTimeout(timer));
	}

	markExited() {
		this.#exited = true;
		this.#chunks = null;
		for (const { reject, timer } of this.#pending.values()) {
			clearTimeout(timer);
			reject(new RpcError("The agent stopped before answering."));
		}
		this.#pending.clear();
	}

	#line(line) {
		let frame;
		try {
			frame = JSON.parse(line);
			if (frame?.type === "rpc_chunk") frame = this.#reassemble(frame);
			else this.#chunks = null;
		} catch {
			this.#chunks = null;
			return;
		}
		if (typeof frame?.type !== "string") return;
		if (frame.type === "ready" && Number.isSafeInteger(frame.maxReassembledFrameBytes) && frame.maxReassembledFrameBytes > 0) {
			this.#maxFrameBytes = Math.min(MAX_FRAME_BYTES, frame.maxReassembledFrameBytes);
		}
		const waiter = frame.type === "response" && frame.id ? this.#pending.get(frame.id) : undefined;
		if (!waiter) {
			this.#onFrame(frame);
			return;
		}
		this.#pending.delete(frame.id);
		clearTimeout(waiter.timer);
		if (frame.success) waiter.resolve(frame.data);
		else waiter.reject(new RpcError(typeof frame.error === "string" ? frame.error : "omp refused the request.", frame.code));
	}

	/** Protocol v2: an oversized frame arrives as an uninterrupted run of base64 chunks. */
	#reassemble({ chunkId, index, count, byteLength, data }) {
		let run = this.#chunks;
		this.#chunks = null; // any mismatch abandons the partial frame
		if (typeof chunkId !== "string" || !chunkId || !Number.isSafeInteger(index) || index < 0) return null;
		if (!Number.isSafeInteger(byteLength) || byteLength < 1 || byteLength > this.#maxFrameBytes) return null;
		if (!Number.isSafeInteger(count) || count < 1 || count > byteLength || index >= count) return null;
		if (typeof data !== "string" || data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return null;
		const size = Buffer.byteLength(data, "base64");
		if (!run) {
			if (index !== 0 || size > byteLength) return null;
			run = { chunkId, count, next: 0, offset: 0, bytes: Buffer.allocUnsafe(byteLength) };
		}
		if (chunkId !== run.chunkId || count !== run.count || index !== run.next || byteLength !== run.bytes.length) return null;
		if (run.offset + size > byteLength) return null;
		run.offset += run.bytes.write(data, run.offset, "base64");
		if (++run.next < count) {
			if (run.offset < byteLength) this.#chunks = run;
			return null;
		}
		return run.offset === byteLength ? JSON.parse(utf8.decode(run.bytes)) : null;
	}
}

/** Return the transport immediately for startup dialogs and cancellation; `ready` waits for negotiation. */
export function startOmp({ bin, args, cwd, onFrame, onExit }) {
	const child = spawn(bin, args, { cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
	let rpc;
	const ready = new Promise((resolve, reject) => {
		let greeted = false;
		let startupError = "";
		const timer = setTimeout(() => {
			rpc.stop();
			reject(new RpcError("omp did not start in time.", "timeout"));
		}, READY_TIMEOUT_MS);
		rpc = new OmpRpc(child, frame => {
			if (greeted) {
				onFrame(frame);
			} else if (frame.type === "ready") {
				clearTimeout(timer);
				greeted = true;
				if (Array.isArray(frame.supportedProtocolVersions) && frame.supportedProtocolVersions.includes(2)) {
					resolve(rpc.request("negotiate_protocol", { protocolVersion: 2 }));
				} else {
					resolve();
				}
			} else if (frame.type === "notice" && frame.level === "error" && typeof frame.message === "string") {
				startupError = frame.message;
			}
		});
		child.once("error", err => {
			clearTimeout(timer);
			reject(new Error(`Could not start omp (${bin}): ${err.message}`));
		});
		rpc.exited.then(code => {
			clearTimeout(timer);
			rpc.markExited();
			if (!greeted) reject(new Error(startupError || rpc.stderrTail.trim() || `omp exited with code ${code} while starting.`));
			onExit(rpc, code);
		});
	});
	return { rpc, ready };
}

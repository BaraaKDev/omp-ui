// The "/" menu. While you type a slash command into a message box it lists omp's commands, then
// what can follow the one you picked: its subcommands, the choices its usage names ("[on|off]"),
// or the connected models for model commands. Same idea as omp's terminal. The catalog is omp's
// own; it arrives per agent from the main process and updates when omp's commands change.
import { call, h, state } from "/ui.js";

const MAX_ITEMS = 80;
/** agentId → omp's command catalog. */
const catalogs = new Map();
const fetching = new Set();
let menu;

export function resetCommands(agentId) {
	if (agentId) catalogs.delete(agentId);
	else {
		catalogs.clear();
		menu.close();
	}
}

/** A catalog pushed by the main process ("commands" event). */
export function setCommands(agentId, commands) {
	if (!state.agents.has(agentId)) return;
	catalogs.set(agentId, commands);
	menu.refresh(agentId);
}

function fetchCommands(agentId) {
	if (fetching.has(agentId)) return;
	fetching.add(agentId);
	call("agents.commands", { id: agentId })
		.then(commands => {
			// A push that arrived meanwhile is at least as fresh.
			if (!catalogs.has(agentId)) setCommands(agentId, commands);
		})
		.catch(() => {})
		.finally(() => fetching.delete(agentId));
}

/** 0 best … 3 worst, or -1 for no match. Names are matched by prefix first, then anywhere. */
function rank(q, names) {
	const lower = names.map(name => name.toLowerCase());
	if (lower[0] === q) return 0;
	if (lower[0].startsWith(q)) return 1;
	if (lower.some(name => name.startsWith(q))) return 2;
	if (lower.some(name => name.includes(q))) return 3;
	return -1;
}

function ranked(query, entries, namesOf) {
	if (!query) return entries.slice(0, MAX_ITEMS);
	const q = query.toLowerCase();
	const buckets = [[], [], [], []];
	for (const entry of entries) {
		const score = rank(q, namesOf(entry));
		if (score >= 0) buckets[score].push(entry);
	}
	const matches = [];
	for (const bucket of buckets) {
		for (const entry of bucket) {
			matches.push(entry);
			if (matches.length === MAX_ITEMS) return matches;
		}
	}
	return matches;
}

const findCommand = (commands, name) => {
	const lower = name.toLowerCase();
	return commands.find(command => command.name.toLowerCase() === lower || command.aliases?.some(alias => alias.toLowerCase() === lower));
};

/** "[on|off|status]" or "<plan|scan>" at the start of a usage hint → its words. */
const hintChoices = hint => hint?.match(/^[[<]([\w-]+(?:\|[\w-]+)+)[\]>]/)?.[1].split("|") ?? [];

/** What to offer for the text before the caret: `{ items, usage }`, or null when it is no command. */
function suggest(commands, before) {
	const head = before.match(/^\/(\S*)$/);
	if (head) {
		const items = ranked(head[1], commands, command => [command.name, ...(command.aliases ?? [])]).map(command => {
			const takesInput = Boolean(command.input || command.subcommands?.length);
			return {
				label: `/${command.name}`,
				hint: command.input?.hint ?? "",
				detail: command.description ?? "",
				aliases: command.aliases ?? [],
				tag: command.source && command.source !== "builtin" ? command.source : "",
				insert: `/${command.name}${takesInput ? " " : ""}`,
				final: !takesInput,
			};
		});
		return { items, usage: null };
	}
	const argument = before.match(/^\/(\S+)\s+(\S*)$/);
	if (!argument) return null;
	const command = findCommand(commands, argument[1]);
	if (!command) return null;
	const [, typed, query] = argument;
	const usage = { label: `/${command.name}`, hint: command.input?.hint ?? "", detail: command.description ?? "" };
	let items = [];
	if (command.subcommands?.length) {
		items = ranked(query, command.subcommands, sub => [sub.name]).map(sub => ({
			label: sub.name,
			hint: sub.usage ?? "",
			detail: sub.description ?? "",
			insert: `/${typed} ${sub.name}${sub.usage ? " " : ""}`,
			final: !sub.usage,
		}));
	} else if (/\bmodel\b/i.test(usage.hint)) {
		const ref = model => `${model.provider}/${model.id}`;
		items = ranked(query, state.models, model => [ref(model), model.id, model.name]).map(model => ({
			label: model.name,
			hint: ref(model),
			detail: "",
			insert: `/${typed} ${ref(model)}`,
			final: true,
		}));
	} else {
		items = ranked(query, hintChoices(usage.hint), choice => [choice]).map(choice => ({
			label: choice,
			hint: "",
			detail: "",
			insert: `/${typed} ${choice}`,
			final: true,
		}));
	}
	return { items, usage };
}

class SlashMenu {
	#input;
	#anchor;
	#agentId;
	#el = h("div", { class: "slash-menu", role: "listbox", hidden: true });
	#items = [];
	#active = 0;
	/** Escape hides the menu until the text changes. */
	#dismissed = false;

	constructor({ input, anchor, agentId }) {
		this.#input = input;
		this.#anchor = anchor;
		this.#agentId = agentId;
		document.body.append(this.#el);
		// Pressing an item must not take focus from the message box (that would close the menu).
		this.#el.addEventListener("mousedown", event => event.preventDefault());
		input.addEventListener("input", () => {
			this.#dismissed = false;
			this.update();
		});
		// Capturing, so the box's own Enter/arrow handling only sees keys the menu did not use.
		input.addEventListener("keydown", event => this.#onKey(event), true);
		input.addEventListener("keyup", event => {
			if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) this.update();
		});
		input.addEventListener("click", () => this.update());
		input.addEventListener("blur", () => this.close());
		window.addEventListener("resize", () => this.close());
	}

	get open() {
		return !this.#el.hidden;
	}

	close() {
		if (!this.open) return;
		this.#el.hidden = true;
		this.#el.replaceChildren();
		this.#items = [];
	}

	refresh(agentId) {
		if (this.open && agentId === this.#agentId()) this.update();
	}

	update() {
		const input = this.#input;
		const agentId = this.#agentId();
		const before = input.value.slice(0, input.selectionStart ?? input.value.length);
		if (this.#dismissed || input.disabled || !agentId || !before.startsWith("/") || document.activeElement !== input) {
			this.close();
			return;
		}
		const commands = catalogs.get(agentId);
		if (!commands) {
			fetchCommands(agentId);
			this.#render([], null, "Loading omp's commands…");
			return;
		}
		if (!commands.length) {
			this.#render([], null, "omp's commands appear once the agent has started.");
			return;
		}
		const suggestion = suggest(commands, before);
		if (!suggestion || (!suggestion.items.length && !suggestion.usage)) {
			this.close();
			return;
		}
		this.#render(suggestion.items, suggestion.usage);
	}

	#render(items, usage, note) {
		const previous = this.#items[this.#active]?.label;
		this.#items = items;
		this.#active = Math.max(0, items.findIndex(item => item.label === previous));
		const sections = [
			usage
				? h(
						"div",
						{ class: "slash-usage" },
						h("span", { class: "slash-label", text: usage.label }),
						usage.hint ? h("span", { class: "slash-hint", text: usage.hint }) : null,
						usage.detail ? h("span", { class: "slash-detail", text: usage.detail }) : null,
					)
				: null,
			h(
				"div",
				{ class: "slash-items" },
				items.map((item, index) =>
					h(
						"div",
						{
							class: `slash-item${index === this.#active ? " active" : ""}`,
							role: "option",
							"aria-selected": String(index === this.#active),
							onclick: () => this.#accept(index),
							onmousemove: () => this.#highlight(index),
						},
						h("span", { class: "slash-label", text: item.label }),
						item.hint ? h("span", { class: "slash-hint", text: item.hint }) : null,
						item.tag ? h("span", { class: "slash-tag", text: item.tag }) : null,
						item.detail || item.aliases?.length
							? h("span", { class: "slash-detail", text: [item.detail, item.aliases?.length ? `also /${item.aliases.join(", /")}` : ""].filter(Boolean).join(" · ") })
							: null,
					),
				),
			),
			note ? h("div", { class: "slash-note", text: note }) : null,
			items.length ? h("div", { class: "slash-keys", text: "↑↓ choose · Tab completes · Enter picks · Esc closes" }) : null,
		];
		this.#el.replaceChildren(...sections.filter(Boolean));
		const box = this.#anchor.getBoundingClientRect();
		this.#el.hidden = false;
		this.#el.style.left = `${Math.max(8, box.left)}px`;
		this.#el.style.width = `${Math.max(320, Math.min(box.width, window.innerWidth - 16))}px`;
		this.#el.style.bottom = `${window.innerHeight - box.top + 6}px`;
		this.#el.style.maxHeight = `${Math.max(140, Math.min(360, box.top - 16))}px`;
		this.#el.querySelector(".slash-item.active")?.scrollIntoView({ block: "nearest" });
	}

	#highlight(index) {
		if (index === this.#active) return;
		const rows = this.#el.querySelectorAll(".slash-item");
		rows[this.#active]?.classList.remove("active");
		rows[this.#active]?.setAttribute("aria-selected", "false");
		this.#active = index;
		rows[index]?.classList.add("active");
		rows[index]?.setAttribute("aria-selected", "true");
		rows[index]?.scrollIntoView({ block: "nearest" });
	}

	/** Puts the item into the box, replacing the word being typed. */
	#accept(index) {
		const item = this.#items[index];
		if (!item) return;
		const input = this.#input;
		const caret = input.selectionStart ?? input.value.length;
		const rest = input.value.slice(caret).replace(/^\S*/, "");
		input.value = item.insert + rest;
		input.setSelectionRange(item.insert.length, item.insert.length);
		input.dispatchEvent(new Event("input", { bubbles: true }));
		if (item.final) this.close();
	}

	#onKey(event) {
		if (!this.open || event.isComposing) return;
		const handled = () => {
			event.preventDefault();
			event.stopImmediatePropagation();
		};
		const count = this.#items.length;
		switch (event.key) {
			case "ArrowDown":
			case "ArrowUp":
				if (!count) return;
				handled();
				this.#highlight((this.#active + (event.key === "ArrowDown" ? 1 : count - 1)) % count);
				break;
			case "Tab":
				if (!count || event.shiftKey) return;
				handled();
				this.#accept(this.#active);
				break;
			case "Enter": {
				if (event.shiftKey) return;
				const item = this.#items[this.#active];
				// A complete command is filled in and sent by this same Enter; one that still needs
				// more input is only filled in.
				if (item && !item.final) {
					handled();
					this.#accept(this.#active);
				} else {
					if (item) this.#accept(this.#active);
					this.close();
				}
				break;
			}
			case "Escape":
				handled();
				this.#dismissed = true;
				this.close();
				break;
		}
	}
}

/**
 * Adds the menu to a message box. `anchor` is the element it opens above; `agentId()` names the
 * agent whose commands it offers.
 */
export function attachSlashMenu(options) {
	menu = new SlashMenu(options);
}

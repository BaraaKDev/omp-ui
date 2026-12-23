// The console header's dropdowns. A native <select> can't show icons or a "Recommended" tag in its
// list, so each picker is a button showing the current choice with its icon, and a list of the
// choices with an icon, a short explanation and the recommended one marked.
import { h } from "/ui.js";

const CHEVRON =
	'<svg class="picker-chevron" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';

/** Only one list is open at a time. */
let openPicker = null;

function iconOf(choice) {
	const span = h("span", { class: choice.tone ? `picker-icon tone-${choice.tone}` : "picker-icon" });
	span.innerHTML = choice.icon;
	return span;
}

/**
 * @param button             the header's button; its contents are replaced
 * @param options.label      what the choice is about: the list's heading
 * @param options.note       an optional line under the choices
 * @param options.width      the list's width in px
 * @param options.onPick     called with the value of a different choice
 * Choices: `{ value, icon (svg markup), title, button? (the button's text), text?, tone?: "ok" | "warn", recommended? }`.
 */
export function createPicker(button, { label, note = null, width = 320, onPick }) {
	const list = h("div", { class: "popover picker-pop", role: "listbox", "aria-label": label, hidden: true });
	list.style.width = `${width}px`;
	document.body.append(list);
	button.setAttribute("aria-haspopup", "listbox");
	button.setAttribute("aria-expanded", "false");
	let choices = [];
	let value = null;

	const items = () => [...list.querySelectorAll(".picker-item")];

	function renderButton() {
		const choice = choices.find(item => item.value === value);
		if (!choice) return button.replaceChildren();
		const text = h("span", { class: "picker-text", text: choice.button ?? choice.title });
		button.replaceChildren(iconOf(choice), text);
		button.insertAdjacentHTML("beforeend", CHEVRON);
	}

	function renderList() {
		const rows = [
			h("div", { class: "picker-head", text: label }),
			...choices.map(choice =>
				h(
					"button",
					{
						type: "button",
						class: choice.value === value ? "model-item picker-item selected" : "model-item picker-item",
						role: "option",
						"aria-selected": String(choice.value === value),
						onclick: () => pick(choice.value),
					},
					iconOf(choice),
					h(
						"span",
						{ class: "picker-copy" },
						h("b", {}, choice.title, choice.recommended ? h("span", { class: "tag", text: "Recommended" }) : null),
						choice.text ? h("small", { text: choice.text }) : null,
					),
				),
			),
		];
		if (note) rows.push(h("p", { class: "picker-note", text: note }));
		list.replaceChildren(...rows);
	}

	function place() {
		const box = button.getBoundingClientRect();
		const below = box.bottom + 6 + list.offsetHeight <= window.innerHeight - 8;
		list.style.top = `${below ? box.bottom + 6 : Math.max(8, box.top - 6 - list.offsetHeight)}px`;
		list.style.left = `${Math.max(8, Math.min(box.right - list.offsetWidth, window.innerWidth - list.offsetWidth - 8))}px`;
	}

	function open() {
		openPicker?.close();
		openPicker = picker;
		renderList();
		list.hidden = false;
		button.setAttribute("aria-expanded", "true");
		place();
		(list.querySelector(".picker-item.selected") ?? items()[0])?.focus();
	}

	function close({ focus = false } = {}) {
		if (list.hidden) return;
		list.hidden = true;
		button.setAttribute("aria-expanded", "false");
		if (openPicker === picker) openPicker = null;
		if (focus) button.focus();
	}

	function pick(next) {
		close({ focus: true });
		if (next !== value) onPick(next);
	}

	button.addEventListener("click", () => (list.hidden ? open() : close()));
	button.addEventListener("keydown", event => {
		if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
		event.preventDefault();
		open();
	});
	list.addEventListener("keydown", event => {
		const all = items();
		const at = all.indexOf(document.activeElement);
		const move = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: all.length - 1 }[event.key];
		if (move !== undefined) {
			event.preventDefault();
			all[(move + all.length) % all.length]?.focus();
		} else if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			close({ focus: true });
		} else if (event.key === "Tab") {
			// The list sits at the end of the page; Tab carries on from its button instead.
			close({ focus: true });
		}
	});
	// Focus leaving for somewhere else (a click elsewhere, a shortcut) closes the list.
	list.addEventListener("focusout", event => {
		if (!list.contains(event.relatedTarget) && event.relatedTarget !== button) close();
	});
	// Hiding the button (the console pane closing, another tab) takes its list with it.
	new ResizeObserver(() => {
		if (!button.offsetParent) close();
	}).observe(button);
	document.addEventListener("pointerdown", event => {
		if (!list.hidden && !list.contains(event.target) && !button.contains(event.target)) close();
	});
	window.addEventListener("resize", () => close());
	window.addEventListener("blur", () => close());

	const picker = {
		/** Shows `current` among `next`; an open list is redrawn in place. */
		set(next, current) {
			choices = next;
			value = current;
			renderButton();
			if (!list.hidden) {
				const focused = items().indexOf(document.activeElement);
				renderList();
				if (focused >= 0) items()[focused]?.focus();
			}
		},
		close,
	};
	return picker;
}

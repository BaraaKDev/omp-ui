// Renders the HTML form an agent sends through omp's `ask` tool and collects the answers in the
// shape omp's RPC `form` reply expects. The agent's HTML is untrusted: it is rebuilt from an
// allow-list of tags and attributes, never inserted as-is.

const CONTENT_TAGS = new Set([
	"p", "div", "span", "small", "b", "strong", "i", "em", "u", "s", "br", "hr", "ul", "ol", "li",
	"table", "thead", "tbody", "tr", "th", "td", "pre", "code", "blockquote",
	"h1", "h2", "h3", "h4", "h5", "h6", "img",
]);
const CONTROL_TAGS = new Set(["fieldset", "legend", "label", "input", "select", "option", "optgroup", "textarea"]);
const ATTRIBUTES = new Set([
	"name", "value", "type", "checked", "selected", "disabled", "multiple", "required", "placeholder",
	"min", "max", "step", "minlength", "maxlength", "pattern", "rows", "alt", "colspan", "rowspan",
]);
const INPUT_TYPES = new Set([
	"radio", "checkbox", "text", "number", "range", "date", "time", "datetime-local", "email", "url", "tel", "hidden",
]);
/** Marks the free-text "Other" toggle this file adds to a group; its `value` is never sent. */
const isOther = input => "other" in input.dataset;

let groupSeq = 0;

/** Copies `source`'s allowed children into `target`. Cards allow content only, no controls. */
function copyChildren(source, target, controlIds) {
	for (const node of source.childNodes) {
		if (node.nodeType === Node.TEXT_NODE) {
			target.append(node.textContent);
			continue;
		}
		if (node.nodeType !== Node.ELEMENT_NODE) continue;
		const tag = node.localName;
		if (tag === "booldeck" && controlIds) {
			target.append(buildDeck(node));
			continue;
		}
		if (!CONTENT_TAGS.has(tag) && !(controlIds && CONTROL_TAGS.has(tag))) {
			// Unknown wrapper: keep its text, drop the element. Scripts and styles vanish entirely.
			if (!["script", "style", "button"].includes(tag) && !CONTROL_TAGS.has(tag)) copyChildren(node, target, controlIds);
			continue;
		}
		if (tag === "input" && !INPUT_TYPES.has((node.getAttribute("type") || "text").toLowerCase())) continue;
		if (tag === "img") {
			const src = node.getAttribute("src") || "";
			if (!/^(https?:\/\/|data:image\/)/i.test(src)) {
				target.append(node.getAttribute("alt") || "");
				continue;
			}
		}
		const copy = document.createElement(tag);
		for (const { name, value } of node.attributes) {
			if (ATTRIBUTES.has(name)) copy.setAttribute(name, value);
		}
		if (tag === "img") copy.setAttribute("src", node.getAttribute("src"));
		const id = controlIds?.get(node);
		if (id) {
			if (tag === "label") copy.htmlFor = id;
			else copy.id = id;
		}
		copyChildren(node, copy, controlIds);
		target.append(copy);
	}
}

/** A `<booldeck>` is a run of yes/no cards; here each card becomes a small yes/no question. */
function buildDeck(deck) {
	const wrap = document.createElement("div");
	wrap.className = "deck";
	for (const card of deck.querySelectorAll("card")) {
		const name = card.getAttribute("name");
		if (!name) continue;
		const box = document.createElement("div");
		box.className = "deck-card";
		box.dataset.card = name;
		const body = document.createElement("div");
		copyChildren(card, body);
		const answers = document.createElement("div");
		answers.className = "deck-answers";
		const group = `deck-${++groupSeq}`;
		for (const [value, text] of [
			["yes", card.getAttribute("yes") || deck.getAttribute("yes") || "Yes"],
			["no", card.getAttribute("no") || deck.getAttribute("no") || "No"],
		]) {
			const label = document.createElement("label");
			const radio = document.createElement("input");
			Object.assign(radio, { type: "radio", name: group, value });
			label.append(radio, ` ${text}`);
			answers.append(label);
		}
		box.append(body, answers);
		wrap.append(box);
	}
	return wrap;
}

/**
 * The label naming `input`. Found by hand rather than via `input.labels`: the form isn't in the page
 * yet, and Chromium only looks for labels in the page.
 */
function captionOf(input, form) {
	const wrapping = input.closest("label");
	if (wrapping && form.contains(wrapping)) return wrapping;
	return input.id ? form.querySelector(`label[for="${CSS.escape(input.id)}"]`) : null;
}

const labelText = (input, form) => (captionOf(input, form)?.textContent ?? "").trim().toLowerCase();

/**
 * Gives each radio and checkbox one row: the box, then its words, which wrap beside it. Inside a
 * label the words go into one `.ask-choice-text` (so inline code doesn't become a separate flex
 * item); a box followed by its `<label for>` is wrapped with it in an `.ask-choice` row.
 */
function layoutChoices(form) {
	for (const input of form.querySelectorAll("input[type=radio], input[type=checkbox]")) {
		if (input.closest(".deck")) continue;
		const caption = captionOf(input, form);
		if (!caption) continue;
		if (caption.contains(input)) {
			if (input.parentElement !== caption) continue;
			const text = document.createElement("span");
			text.className = "ask-choice-text";
			text.append(...[...caption.childNodes].filter(node => node !== input));
			caption.classList.add("ask-choice");
			caption.append(text);
		} else if (input.nextElementSibling === caption) {
			const row = document.createElement("div");
			row.className = "ask-choice";
			input.before(row);
			row.append(input, caption);
		}
	}
}

function groupsOf(form) {
	const groups = new Map();
	for (const input of form.querySelectorAll("input[type=radio][name], input[type=checkbox][name]")) {
		if (input.closest(".deck")) continue;
		const key = `${input.type}:${input.name}`;
		if (!groups.has(key)) groups.set(key, []);
		groups.get(key).push(input);
	}
	return groups.values();
}

/** omp accepts one free-text answer for any radio/checkbox group of two or more options. */
function addOtherOptions(form) {
	for (const inputs of groupsOf(form)) {
		if (inputs.length < 2 || inputs.every(input => input.matches(":disabled")) || inputs.some(input => labelText(input, form) === "other")) continue;
		const last = inputs[inputs.length - 1];
		const label = document.createElement("label");
		label.className = "other";
		const toggle = document.createElement("input");
		Object.assign(toggle, { type: last.type, name: last.name });
		toggle.dataset.other = "";
		const text = document.createElement("input");
		Object.assign(text, { type: "text", placeholder: "Other…" });
		text.dataset.otherText = "";
		text.setAttribute("aria-label", "Other answer");
		text.addEventListener("input", () => {
			toggle.checked = text.value.trim() !== "";
			text.setCustomValidity("");
		});
		toggle.addEventListener("change", () => {
			if (toggle.checked) text.focus();
			text.setCustomValidity("");
		});
		label.append(toggle, text);
		(last.closest(".ask-choice") ?? last).after(label);
	}
}

function collect(form) {
	const data = {};
	for (const inputs of groupsOf(form)) {
		if (inputs.every(input => input.matches(":disabled"))) continue;
		const { name, type } = inputs[0];
		const chosen = [];
		for (const input of inputs) {
			if (!input.checked || input.matches(":disabled")) continue;
			if (!isOther(input)) {
				chosen.push(input.value);
				continue;
			}
			const text = input.closest("label").querySelector("[data-other-text]");
			const answer = text.value.trim();
			if (!answer) {
				text.setCustomValidity("Type your answer here, or pick another option.");
				text.reportValidity();
				return null;
			}
			chosen.push(answer);
		}
		const options = inputs.filter(input => !isOther(input)).length;
		if (type === "checkbox" && options >= 2) data[name] = [...new Set(chosen)];
		else if (chosen.length) data[name] = chosen[0];
	}
	for (const select of form.querySelectorAll("select[name]:enabled")) {
		const chosen = [...select.selectedOptions].filter(option => !option.matches(":disabled")).map(option => option.value);
		if (select.multiple && select.options.length >= 2) data[select.name] = chosen;
		else if (chosen.length && chosen[0] !== "") data[select.name] = chosen[0];
	}
	for (const field of form.querySelectorAll("textarea[name], input[name]")) {
		if (field.matches(":disabled") || ["radio", "checkbox", "hidden"].includes(field.type) || field.value === "") continue;
		const numeric = field.type === "number" || field.type === "range";
		data[field.name] = numeric && Number.isFinite(Number(field.value)) ? Number(field.value) : field.value;
	}
	for (const card of form.querySelectorAll(".deck-card")) {
		const answer = card.querySelector("input:checked:enabled");
		if (answer) data[card.dataset.card] = answer.value === "yes";
	}
	return data;
}

/**
 * Returns the live `<form>` element plus `read()`, which gives the answers, or `null` after
 * pointing the user at the first field that still needs attention.
 */
export function buildAgentForm(html) {
	const parsed = new DOMParser().parseFromString(html, "text/html");
	const form = document.createElement("form");
	form.className = "agent-form";
	// Preserve associations without exposing agent-supplied IDs to the rest of the window.
	const controlIds = new Map();
	for (const label of parsed.body.querySelectorAll("label[for]")) {
		const control = label.control;
		if (!control || !["input", "select", "textarea"].includes(control.localName)) continue;
		if (!controlIds.has(control)) controlIds.set(control, `agent-field-${++groupSeq}`);
		controlIds.set(label, controlIds.get(control));
	}
	copyChildren(parsed.body, form, controlIds);
	layoutChoices(form);
	addOtherOptions(form);
	return {
		form,
		read() {
			for (const text of form.querySelectorAll("[data-other-text]")) text.setCustomValidity("");
			if (!form.reportValidity()) return null;
			return collect(form);
		},
	};
}

// Ghost text: omp's guess at the rest of the word being typed, shown faded after the caret in a
// message box, like the suggestions in omp's terminal. Tab or → takes it; typing on ignores it.
// The guesses come from the agent's own omp (its `spelling.autocomplete` setting picks the
// engine), which also decides where to offer one: only at the end of a line, after a prose word.
// The box can also be offered a whole next message (`offer`), shown while it is empty; Esc
// dismisses that one.
import { call, h } from "/ui.js";

/** Pause in typing before asking, so a fast typist does not send a request per key. */
const ASK_DELAY_MS = 120;
/** Ends of a draft worth asking about; omp answers nothing for the rest anyway. */
const WORD_END = /[\p{L}\p{N}'’-]$/u;
/** Box styles the overlay copies so its text lines up with the box's own. */
const MIRRORED = [
	"fontFamily",
	"fontSize",
	"fontWeight",
	"fontStyle",
	"letterSpacing",
	"wordSpacing",
	"textTransform",
	"textIndent",
	"tabSize",
	"lineHeight",
	"paddingTop",
	"paddingRight",
	"paddingBottom",
	"paddingLeft",
	"borderTopWidth",
	"borderRightWidth",
	"borderBottomWidth",
	"borderLeftWidth",
	"boxSizing",
];

class GhostText {
	#input;
	#agentId;
	#typed = h("span", { class: "ghost-typed" });
	#suffix = h("span", { class: "ghost-suffix" });
	#overlay = h("div", { class: "ghost-overlay", "aria-hidden": "true", hidden: true }, this.#typed, this.#suffix, h("span", { class: "ghost-key", text: "Tab" }));
	/**
	 * The suggestion on screen: `{ agentId, text, suggestion, message }`, where `text` is the
	 * draft it was made for and `message` marks an offered whole message rather than a word.
	 */
	#shown = null;
	#timer = 0;
	#asked = 0;
	#onDismiss;

	/** `onDismiss(agentId, suggestion)` runs when Esc turns down an offered message. */
	constructor({ input, agentId, onDismiss }) {
		this.#input = input;
		this.#agentId = agentId;
		this.#onDismiss = onDismiss;
		input.parentElement.classList.add("has-ghost");
		input.after(this.#overlay);
		input.addEventListener("input", () => this.#changed());
		input.addEventListener("keydown", event => this.#onKey(event));
		input.addEventListener("keyup", event => {
			if (["ArrowLeft", "Home", "End", "PageUp", "PageDown"].includes(event.key)) this.#caretMoved();
		});
		input.addEventListener("click", () => this.#caretMoved());
		input.addEventListener("scroll", () => this.#scroll());
		// The box narrows when the file chip appears or a pane is resized; a suggestion on screen follows it.
		const relayout = new ResizeObserver(() => {
			if (this.#overlay.hidden) return;
			this.#layout();
			this.#scroll();
		});
		relayout.observe(input);
		relayout.observe(input.parentElement);
		// A word guess is about the caret; an offered message waits in the box until it is used.
		input.addEventListener("blur", () => {
			if (!this.#shown?.message) this.#hide();
		});
	}

	/**
	 * Shows `suggestion`, a whole next message from `agentId`, while the box is empty; null takes an
	 * offered message away. Typing its start keeps the rest showing.
	 */
	offer(agentId, suggestion) {
		const shown = this.#shown;
		if (!suggestion || this.#input.value) {
			if (shown?.message && (!suggestion || shown.suggestion !== suggestion)) this.#hide();
			return;
		}
		if (shown && !shown.message) return; // a word guess is in use
		this.#shown = { agentId, text: "", suggestion, message: true };
		// Drawn every time: the box may have moved or been hidden since.
		this.#render(suggestion);
	}

	/** The part of the suggestion not typed yet, or "" when the draft no longer continues it. */
	#remaining() {
		const shown = this.#shown;
		const value = this.#input.value;
		if (!shown || !value.startsWith(shown.text)) return "";
		const typed = value.slice(shown.text.length);
		return shown.suggestion.startsWith(typed) ? shown.suggestion.slice(typed.length) : "";
	}

	#atEnd() {
		const input = this.#input;
		return input.selectionStart === input.value.length && input.selectionEnd === input.value.length;
	}

	#changed() {
		const shown = this.#shown;
		if (shown) {
			const remaining = this.#atEnd() ? this.#remaining() : "";
			if (remaining) {
				// Still typing the suggested word: keep showing what is left of it.
				this.#render(remaining);
				return;
			}
			const tookIt = this.#input.value === shown.text + shown.suggestion;
			this.#feedback(tookIt);
		}
		this.#hide();
		this.#schedule();
	}

	#caretMoved() {
		if (this.#shown && !this.#atEnd()) this.#hide();
	}

	#schedule() {
		clearTimeout(this.#timer);
		this.#asked++;
		this.#timer = setTimeout(() => this.#ask(), ASK_DELAY_MS);
	}

	async #ask() {
		const input = this.#input;
		const agentId = this.#agentId();
		const text = input.value;
		if (!agentId || input.disabled || document.activeElement !== input || !this.#atEnd()) return;
		if (/^\s*[/!]/.test(text) || !WORD_END.test(text)) return;
		const asked = ++this.#asked;
		let suffix = null;
		try {
			({ suffix } = await call("agents.predict", { id: agentId, text, cursor: text.length }));
		} catch {
			return;
		}
		// Only the newest question counts, and only while the draft is as it was asked about.
		if (!suffix || asked !== this.#asked || input.value !== text || !this.#atEnd() || this.#agentId() !== agentId) return;
		if (document.activeElement !== input) return;
		this.#shown = { agentId, text, suggestion: suffix };
		this.#render(suffix);
	}

	#feedback(accepted) {
		const shown = this.#shown;
		if (!shown || shown.message) return; // only the word predictor learns from answers
		call("agents.predictFeedback", { id: shown.agentId, text: shown.text, cursor: shown.text.length, suggestion: shown.suggestion, accepted }).catch(() => {});
	}

	/** Puts the rest of the suggestion into the box. */
	#accept() {
		const input = this.#input;
		const value = input.value + this.#remaining();
		this.#feedback(true);
		this.#hide();
		input.value = value;
		input.setSelectionRange(value.length, value.length);
		// Notify the draft and slash menu listeners, then ask about the next word.
		input.dispatchEvent(new Event("input", { bubbles: true }));
	}

	#onKey(event) {
		if (event.isComposing) return;
		if (this.#shown && !this.#overlay.hidden && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
			if (event.key === "Tab" || (event.key === "ArrowRight" && this.#atEnd())) {
				event.preventDefault();
				this.#accept();
				return;
			}
			if (event.key === "Escape") {
				event.preventDefault();
				const shown = this.#shown;
				this.#feedback(false);
				this.#hide();
				if (shown.message) this.#onDismiss(shown.agentId, shown.suggestion);
				return;
			}
		}
		// Keys that send the message or swap the draft for another make the suggestion meaningless.
		if (["Enter", "ArrowUp", "ArrowDown", "PageUp", "PageDown"].includes(event.key)) this.reset();
	}

	reset() {
		clearTimeout(this.#timer);
		this.#asked++;
		this.#hide();
	}

	#hide() {
		this.#shown = null;
		this.#overlay.hidden = true;
		this.#input.classList.remove("ghosted");
	}

	/** Shows the draft in invisible ink, then the suggestion, laid exactly over the box. */
	#render(suffix) {
		this.#layout();
		this.#typed.textContent = this.#input.value;
		this.#suffix.textContent = suffix;
		this.#overlay.hidden = false;
		// The box's own hint would show through the suggestion.
		this.#input.classList.add("ghosted");
		this.#scroll();
	}

	/** Gives the overlay the box's position, size and text styles. */
	#layout() {
		const input = this.#input;
		const overlay = this.#overlay;
		const style = getComputedStyle(input);
		for (const property of MIRRORED) overlay.style[property] = style[property];
		// The single-line console input centres its text vertically in its content area.
		overlay.style.lineHeight = `${input.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)}px`;
		overlay.style.left = `${input.offsetLeft}px`;
		overlay.style.top = `${input.offsetTop}px`;
		overlay.style.width = `${input.offsetWidth}px`;
		overlay.style.height = `${input.offsetHeight}px`;
	}

	#scroll() {
		this.#overlay.scrollLeft = this.#input.scrollLeft;
		this.#overlay.scrollTop = this.#input.scrollTop;
	}
}

/** Adds ghost text to a message box; `agentId()` names the agent whose omp makes the guesses. */
export function attachGhostText(options) {
	return new GhostText(options);
}

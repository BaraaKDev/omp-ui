// Pane sizes and visibility: the file tree, the omp console and the agent panel can each be
// resized by dragging their edge, or hidden from the View menu. Remembered between launches.
import { $ } from "/ui.js";

const LAYOUT_KEY = "omp-ide:layout";
const LIMITS = { explorer: [160, 520], agent: [320, 900], terminal: [90, 700] };
const layout = {
	explorer: 250,
	agent: 440,
	terminal: 280,
	hidden: { explorer: false, agent: false, terminal: false },
	...JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? "{}"),
};

let agentVisibilityChanged;

function apply() {
	const ide = $("ide");
	for (const pane of Object.keys(LIMITS)) {
		ide.style.setProperty(`--${pane}-size`, `${layout[pane]}px`);
		ide.classList.toggle(`hide-${pane}`, layout.hidden[pane]);
	}
}

/** Shows or hides a pane (`show` omitted: flips it). Returns whether it is now visible. */
export function togglePane(pane, show = layout.hidden[pane]) {
	if (layout.hidden[pane] === !show) return show;
	layout.hidden[pane] = !show;
	apply();
	if (pane === "agent") agentVisibilityChanged(show);
	localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout));
	return show;
}

function startDrag(splitter, down) {
	const pane = splitter.dataset.resize;
	const [least, most] = LIMITS[pane];
	down.preventDefault();
	splitter.setPointerCapture(down.pointerId);
	splitter.classList.add("dragging");
	const move = event => {
		const ide = $("ide").getBoundingClientRect();
		const size =
			pane === "explorer"
				? event.clientX - ide.left
				: pane === "agent"
					? ide.right - event.clientX
					: $("center").getBoundingClientRect().bottom - event.clientY;
		layout[pane] = Math.round(Math.max(least, Math.min(most, size)));
		$("ide").style.setProperty(`--${pane}-size`, `${layout[pane]}px`);
	};
	const stop = () => {
		splitter.removeEventListener("pointermove", move);
		splitter.classList.remove("dragging");
		localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout));
	};
	splitter.addEventListener("pointermove", move);
	splitter.addEventListener("lostpointercapture", stop, { once: true });
}

export function initLayout(onAgentVisibilityChange) {
	agentVisibilityChanged = onAgentVisibilityChange;
	for (const splitter of document.querySelectorAll(".splitter")) {
		splitter.addEventListener("pointerdown", event => startDrag(splitter, event));
	}
	apply();
	agentVisibilityChanged(!layout.hidden.agent);
}

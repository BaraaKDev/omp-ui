// The app's looks. A theme is one stylesheet in /themes (its colours, and optionally its own
// shapes, type and rules) plus one entry here. Switching is instant: the stylesheet is selected by
// the `data-theme` attribute on <html>, the code editor is re-coloured, and the main process is
// told the colours for the window frame.
import { applyEditorTheme } from "/editor.js";
import { $, call, fail, h } from "/ui.js";

/** Must match the key in boot.js, which applies the saved theme before the first paint. */
const THEME_KEY = "omp-ide:theme";
const systemLight = matchMedia("(prefers-color-scheme: light)");

/**
 * `editorBase` is the built-in editor palette the theme starts from. With `editorFromTokens`, the
 * editor's colours are generated from the theme's CSS tokens instead (see editor.js).
 */
const THEMES = [
	{
		id: "basic-dark",
		name: "Basic – Dark",
		blurb: "The original look. Calm dark panels with blue accents.",
		dark: true,
		editorBase: "vs-dark",
	},
	{
		id: "basic-light",
		name: "Basic – Light",
		blurb: "The original look on a light background.",
		dark: false,
		editorBase: "vs",
	},
	{
		id: "cyberpunk",
		name: "Cyberpunk",
		blurb: "Neon on black. Hard angles, glowing edges and a techno typeface.",
		dark: true,
		editorBase: "vs-dark",
		editorFromTokens: true,
	},
	{
		id: "synthwave",
		name: "Synthwave",
		blurb: "An 80s night drive. Sunset colours, a neon grid and chrome lettering.",
		dark: true,
		editorBase: "vs-dark",
		editorFromTokens: true,
	},
	{
		id: "feudal-japan",
		name: "Feudal Japan",
		blurb: "Black lacquer, vermilion and gold leaf. Mincho lettering, seigaiha waves and a torii at sunset.",
		dark: true,
		editorBase: "vs-dark",
		editorFromTokens: true,
	},
	{
		id: "cozy-cabin",
		name: "Cozy Cabin",
		blurb: "A log cabin in the Alaskan winter. Lamplight, buffalo plaid and snow falling under the northern lights.",
		dark: true,
		editorBase: "vs-dark",
		editorFromTokens: true,
	},
];

const findTheme = id => THEMES.find(theme => theme.id === id);

function previewCard(theme) {
	const line = (...parts) => h("div", { class: "mini-row" }, parts.map(([kind, width]) => h("i", { class: kind, style: `width: ${width}%` })));
	const card = h(
		"button",
		{ class: "theme-card", type: "button", onclick: () => setTheme(theme) },
		h(
			"div",
			{ class: "mini", "aria-hidden": "true" },
			h("div", { class: "mini-title" }),
			h(
				"div",
				{ class: "mini-body" },
				h("div", { class: "mini-side" }, h("i"), h("i", { class: "sel" }), h("i"), h("i")),
				h(
					"div",
					{ class: "mini-editor" },
					line(["c", 55]),
					line(["k", 14], ["f", 22], ["t", 12]),
					line(["t", 8], ["k", 16], ["s", 34]),
					line(["t", 8], ["f", 20], ["t", 10], ["s", 18]),
					line(["k", 12], ["t", 26]),
				),
				h("div", { class: "mini-chat" }, h("div", { class: "mini-bubble" }), h("i"), h("i"), h("div", { class: "mini-send" })),
			),
			h("div", { class: "mini-status" }),
		),
		h("b", {}, theme.name, h("span", { class: "theme-current", text: "In use" })),
		h("small", { text: theme.blurb }),
	);
	card.dataset.theme = theme.id;
	return card;
}

/** Brings everything that is not plain CSS in line with the theme on <html>. */
function sync(theme, system = false) {
	applyEditorTheme(theme);
	$("theme-name").textContent = theme.name;
	for (const card of $("theme-cards").children) {
		const current = card.dataset.theme === theme.id;
		card.setAttribute("aria-pressed", String(current));
		card.querySelector(".theme-current").hidden = !current;
	}
	const tokens = getComputedStyle(document.documentElement);
	const token = name => tokens.getPropertyValue(name).trim();
	call("appearance.set", {
		...(system && { system: true }),
		dark: theme.dark,
		background: token("--bg"),
		titleBar: token("--titlebar-bg"),
		symbol: token("--titlebar-text"),
	}).catch(fail);
}

function followSystem() {
	const theme = findTheme(systemLight.matches ? "basic-light" : "basic-dark");
	document.documentElement.dataset.theme = theme.id;
	sync(theme, true);
}

function setTheme(theme) {
	systemLight.removeEventListener("change", followSystem);
	document.documentElement.dataset.theme = theme.id;
	localStorage.setItem(THEME_KEY, theme.id);
	sync(theme);
}

export function openThemePicker() {
	$("dlg-theme").showModal();
	$("theme-cards").querySelector('[aria-pressed="true"]')?.focus();
}

/** Call once the editor exists. */
export function initThemes() {
	$("theme-cards").replaceChildren(...THEMES.map(previewCard));
	$("theme-button").addEventListener("click", openThemePicker);
	const theme = findTheme(localStorage.getItem(THEME_KEY));
	if (theme) sync(theme);
	else {
		localStorage.removeItem(THEME_KEY);
		systemLight.addEventListener("change", followSystem);
		followSystem();
	}
}

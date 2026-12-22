// omp IDE: Electron main process. Owns the window, the native menu, and the backend that talks to
// omp. The window is served from the app's own files over a private `app://` scheme; nothing
// listens on a network port.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, protocol, shell } from "electron";
import { createBackend } from "./lib/backend.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const ORIGIN = "app://ide";
/** Pictures from agents load from here, as `/@image?path=<full path>`; the backend decides which. */
const IMAGE_ROUTE = "/@image";
const ASSET_ROOTS = [
	["/monaco/", path.join(ROOT, "node_modules", "monaco-editor", "min")],
	["/", path.join(ROOT, "renderer")],
];
const MIME = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".webp": "image/webp",
	".ttf": "font/ttf",
	".woff2": "font/woff2",
};
const CSP = [
	"default-src 'self'",
	"script-src 'self'",
	"style-src 'self' 'unsafe-inline'",
	"img-src 'self' data: https: http:",
	"font-src 'self' data:",
	"worker-src 'self' blob:",
].join("; ");

/** Where omp lives: an explicit override, the standard per-user install, else whatever PATH finds. */
function findOmp() {
	if (process.env.OMP_BIN) return process.env.OMP_BIN;
	const name = process.platform === "win32" ? "omp.exe" : "omp";
	const installed = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "omp", name) : null;
	return installed && existsSync(installed) ? installed : "omp";
}

protocol.registerSchemesAsPrivileged([{ scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
if (process.env.OMP_IDE_DATA) app.setPath("userData", path.resolve(process.env.OMP_IDE_DATA));

/** @type {BrowserWindow | null} */
let win = null;
/** True once the page has said it can answer "request-close"; a broken page must still close. */
let pageReady = false;
let closeConfirmed = false;

const TITLE_BAR_HEIGHT = 36; // matches --titlebar-height in the stylesheet
const sendCommand = name => () => win?.webContents.send("omp:command", name);

/** The parts of a theme the page cannot draw: native menus and the minimise/maximise/close buttons. */
function applyAppearance({ system, dark, background, titleBar, symbol }) {
	nativeTheme.themeSource = system ? "system" : dark ? "dark" : "light";
	if (!win) return;
	win.setBackgroundColor(background);
	win.setTitleBarOverlay({ color: titleBar, symbolColor: symbol, height: overlayHeight() });
}

/** Windows' window buttons are sized in screen pixels; the page's title bar grows with zoom. */
const overlayHeight = () => Math.round(TITLE_BAR_HEIGHT * win.webContents.getZoomFactor());

/** Zooms the whole window one step in or out; `0` returns to actual size. */
function zoomBy(steps) {
	const contents = win.webContents;
	contents.setZoomLevel(steps === 0 ? 0 : Math.max(-3, Math.min(5, contents.getZoomLevel() + steps)));
	win.setTitleBarOverlay({ height: overlayHeight() });
	return null;
}
const isExternal = url => /^(https?:|mailto:)/i.test(url);

async function serveImage(backend, file) {
	const image = await backend.image(file);
	if (!image) return new Response("Not found", { status: 404 });
	return new Response(image.bytes, { headers: { "content-type": image.type, "cache-control": "no-store", "x-content-type-options": "nosniff" } });
}

async function serveAsset(backend, request) {
	const url = new URL(request.url);
	const pathname = decodeURIComponent(url.pathname);
	if (pathname === IMAGE_ROUTE) return serveImage(backend, url.searchParams.get("path"));
	const [prefix, base] = ASSET_ROOTS.find(([start]) => pathname.startsWith(start));
	const file = path.join(base, pathname === "/" ? "index.html" : pathname.slice(prefix.length));
	if (!file.startsWith(base + path.sep)) return new Response("Not found", { status: 404 });
	try {
		return new Response(await readFile(file), {
			headers: {
				"content-type": MIME[path.extname(file)] ?? "application/octet-stream",
				// Chromium would otherwise keep serving scripts from an older version of the app.
				"cache-control": "no-store",
				"content-security-policy": CSP,
				"x-content-type-options": "nosniff",
			},
		});
	} catch {
		return new Response("Not found", { status: 404 });
	}
}

/**
 * The menus behind the title bar's File / View / Agent / Help buttons. Shortcuts are listed for
 * reference only: the page handles the key presses itself, so they are not registered here.
 */
function buildMenu() {
	const item = (label, command, accelerator) => ({ label, accelerator, registerAccelerator: false, click: sendCommand(command) });
	const zoomItem = (label, accelerator, steps) => ({ label, accelerator, registerAccelerator: false, click: () => zoomBy(steps) });
	Menu.setApplicationMenu(
		Menu.buildFromTemplate([
			{
				label: "File",
				submenu: [
					item("Open Folder…", "open-folder", "CmdOrCtrl+O"),
					{ type: "separator" },
					item("Save", "save", "CmdOrCtrl+S"),
					item("Close Tab", "close-tab", "CmdOrCtrl+W"),
					{ type: "separator" },
					{ role: "quit", label: "Exit" },
				],
			},
			{
				label: "View",
				submenu: [
					item("Show or Hide Files", "toggle-explorer", "CmdOrCtrl+B"),
					item("Show or Hide omp Console", "toggle-terminal", "CmdOrCtrl+`"),
					item("Show or Hide Agents", "toggle-agent", "CmdOrCtrl+Alt+B"),
					{ type: "separator" },
					item("Change Theme…", "pick-theme", "CmdOrCtrl+Shift+T"),
					{ type: "separator" },
					zoomItem("Zoom In", "CmdOrCtrl+=", 0.5),
					zoomItem("Zoom Out", "CmdOrCtrl+-", -0.5),
					zoomItem("Actual Size", "CmdOrCtrl+0", 0),
					{ type: "separator" },
					{ role: "togglefullscreen" },
				],
			},
			{
				label: "Agent",
				submenu: [
					item("New Agent…", "new-agent", "CmdOrCtrl+Shift+N"),
					item("New Chat", "new-chat"),
					item("Write a Message", "focus-chat", "CmdOrCtrl+L"),
					item("Stop Working", "stop-agent", "CmdOrCtrl+Shift+Backspace"),
					{ type: "separator" },
					item("Refresh Model List", "refresh-models"),
				],
			},
			{ label: "Help", submenu: [{ role: "toggleDevTools", label: "Developer Tools" }] },
		]),
	);
}

/** Opens one of the application menus under its title-bar button (`x`, `y` in page pixels). */
function popupMenu({ label, x, y }) {
	const menu = Menu.getApplicationMenu().items.find(entry => entry.label === label)?.submenu;
	if (!menu) throw new Error(`Unknown menu: ${label}`);
	const zoom = win.webContents.getZoomFactor();
	menu.popup({ window: win, x: Math.round(x * zoom), y: Math.round(y * zoom) });
	return null;
}

/** Native right-click menu for the file tree; resolves with the chosen action id, or null. */
function explorerMenu({ root }) {
	return new Promise(resolve => {
		const item = (label, id) => ({ label, click: () => resolve(id) });
		const template = [item("New File…", "new-file"), item("New Folder…", "new-folder"), { type: "separator" }];
		if (!root) template.push(item("Rename…", "rename"), item("Delete", "delete"), { type: "separator" });
		template.push(item("Mention in Chat", "mention"), item("Show in File Explorer", "reveal"));
		// The close callback can run before the click handler; give the click a moment to win.
		Menu.buildFromTemplate(template).popup({ window: win, callback: () => setTimeout(() => resolve(null), 150) });
	});
}

/** `appearance` is what the last theme saved; before any, the Basic theme matching Windows. */
function createWindow(appearance, quit) {
	nativeTheme.themeSource = !appearance ? "system" : appearance.dark ? "dark" : "light";
	const look =
		appearance ??
		(nativeTheme.shouldUseDarkColors
			? { background: "#17181a", titleBar: "#2a2b2f", symbol: "#e9e9e6" }
			: { background: "#f6f6f4", titleBar: "#efefec", symbol: "#1d1d1b" });
	win = new BrowserWindow({
		width: 1440,
		height: 900,
		minWidth: 940,
		minHeight: 560,
		show: false,
		title: "omp IDE",
		icon: path.join(ROOT, "renderer", "icon.ico"),
		backgroundColor: look.background,
		// The page draws the title bar; Windows only overlays its three window buttons.
		titleBarStyle: "hidden",
		titleBarOverlay: { color: look.titleBar, symbolColor: look.symbol, height: TITLE_BAR_HEIGHT },
		webPreferences: {
			preload: path.join(ROOT, "preload.cjs"),
			contextIsolation: true,
			sandbox: true,
			nodeIntegration: false,
		},
	});
	win.once("ready-to-show", () => win.show());
	const resetPageReady = () => {
		pageReady = false;
	};
	win.webContents.on("did-start-loading", resetPageReady);
	win.webContents.on("render-process-gone", resetPageReady);
	// Chromium remembers the zoom level between launches.
	win.webContents.on("did-finish-load", () => win.setTitleBarOverlay({ height: overlayHeight() }));
	// Links in replies open in the user's browser; the window itself never leaves the app.
	win.webContents.setWindowOpenHandler(({ url }) => {
		if (isExternal(url)) shell.openExternal(url);
		return { action: "deny" };
	});
	win.webContents.on("will-navigate", (event, url) => {
		if (url.startsWith(`${ORIGIN}/`)) return;
		event.preventDefault();
		if (isExternal(url)) shell.openExternal(url);
	});
	// The page gets to ask about unsaved files first; it answers with the "window.close" call.
	const requestClose = event => {
		if (closeConfirmed || !pageReady) return quit(event);
		event.preventDefault();
		win.webContents.send("omp:command", "request-close");
	};
	win.on("close", requestClose);
	// Windows logoff skips the usual quit events. Flush what we can without vetoing logoff.
	win.on("session-end", () => quit());
	win.on("closed", () => {
		win = null;
	});
	win.loadURL(`${ORIGIN}/index.html`);
}

async function start() {
	const notices = [];
	const backend = await createBackend({
		ompBin: findOmp(),
		dataDir: app.getPath("userData"),
		emit(event) {
			if (event.type === "notice" && !pageReady) notices.push(event);
			else win?.webContents.send("omp:event", event);
		},
		desktop: {
			async pickFolder(startAt) {
				const result = await dialog.showOpenDialog(win, {
					title: "Open Folder",
					defaultPath: startAt,
					properties: ["openDirectory", "createDirectory"],
				});
				return result.canceled ? null : result.filePaths[0];
			},
			trash: file => shell.trashItem(file),
			reveal: file => shell.showItemInFolder(file),
			applyAppearance,
		},
	});
	protocol.handle("app", request => serveAsset(backend, request));

	const handlers = {
		...backend.handlers,
		"menu.explorer": explorerMenu,
		"menu.popup": popupMenu,
		"window.zoom": ({ steps }) => zoomBy(Number(steps) || 0),
		"window.ready": () => {
			pageReady = true;
			for (const event of notices) win.webContents.send("omp:event", event);
			notices.length = 0;
			return null;
		},
		"window.close": () => {
			closeConfirmed = true;
			win?.close();
			return null;
		},
	};

	let shuttingDown = false;
	let finished = false;
	async function quit(event) {
		if (finished) return;
		event?.preventDefault();
		if (shuttingDown) return;
		shuttingDown = true;
		closeConfirmed = true;
		win?.hide();
		try {
			await backend.shutdown();
		} catch (err) {
			if (event) dialog.showErrorBox("omp IDE could not save changes", err.message);
			else console.error(err);
		} finally {
			finished = true;
			app.quit();
		}
	}

	ipcMain.handle("omp:call", async (event, name, args) => {
		if (shuttingDown) return { ok: false, error: "omp IDE is closing." };
		try {
			if (!event.senderFrame?.url.startsWith(`${ORIGIN}/`)) throw new Error("Forbidden.");
			if (!Object.hasOwn(handlers, name)) throw new Error(`Unknown call: ${name}`);
			return { ok: true, value: await handlers[name](args ?? {}) };
		} catch (err) {
			if (!err.expected) console.error(err);
			return { ok: false, error: err.message || "Something went wrong." };
		}
	});

	app.on("will-quit", quit);
	app.on("window-all-closed", () => app.quit());
	buildMenu();
	createWindow(backend.appearance(), quit);
}

if (!app.requestSingleInstanceLock()) {
	app.quit();
} else {
	app.on("second-instance", () => {
		if (!win) return;
		if (win.isMinimized()) win.restore();
		win.focus();
	});
	// Not awaited: Electron holds back "ready" until this module has finished loading.
	app.whenReady()
		.then(start)
		.catch(err => {
			dialog.showErrorBox("omp IDE could not start", err.stack ?? String(err));
			app.exit(1);
		});
}

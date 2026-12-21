// The file tree of the open folder. Folders load when first expanded and refresh when the main
// process reports changes on disk.
import { activeFile, drainSaves, fileDeleted, onActiveFileChange, openFile, renamePath } from "/editor.js";
import { $, ask, baseName, call, dirName, fail, h, pathKey, relativePath, state } from "/ui.js";

/** Loaded folders: `pathKey(dir)` → `{ dir, entries }`. */
const loaded = new Map();
const expanded = new Set();
const visible = new Map();

function evict(key) {
	const folder = loaded.get(key);
	loaded.delete(key);
	expanded.delete(key);
	if (!folder) return;
	for (const entry of folder.entries) if (entry.dir) evict(pathKey(entry.path));
}

async function load(dir) {
	const key = pathKey(dir);
	// Clearing the workspace, evicting a subtree or starting another load invalidates this slot.
	const folder = { dir, entries: loaded.get(key)?.entries ?? [] };
	loaded.set(key, folder);
	let entries;
	try {
		entries = await call("fs.list", { dir });
	} catch {
		if (loaded.get(key) === folder) evict(key);
		return;
	}
	if (loaded.get(key) !== folder) return;
	const removed = new Set();
	for (const entry of folder.entries) {
		if (!entry.dir) continue;
		const child = pathKey(entry.path);
		if (loaded.has(child)) removed.add(child);
	}
	if (removed.size) {
		for (const entry of entries) if (entry.dir) removed.delete(pathKey(entry.path));
		for (const child of removed) evict(child);
	}
	folder.entries = entries;
}

function rows(key, depth, out) {
	for (const entry of loaded.get(key)?.entries ?? []) {
		const entryKey = pathKey(entry.path);
		const open = entry.dir && expanded.has(entryKey);
		const row = h(
			"div",
			{
				class: "tree-row",
				role: "treeitem",
				title: relativePath(entry.path),
				style: `padding-left: ${8 + depth * 14}px`,
			},
			h("span", { class: "chevron", text: entry.dir ? (open ? "▾" : "▸") : "" }),
			h("span", { class: `tree-name${entry.dir ? " folder" : ""}`, text: entry.name }),
		);
		row.dataset.path = entry.path;
		if (entry.dir) row.dataset.dir = "";
		visible.set(entryKey, row);
		out.append(row);
		if (open) rows(entryKey, depth + 1, out);
	}
}

function highlight(file) {
	$("tree").querySelector(".active")?.classList.remove("active");
	if (file) visible.get(pathKey(file))?.classList.add("active");
}

function render() {
	const root = state.workspace?.root;
	$("workspace-name").textContent = state.workspace?.name ?? "";
	$("workspace-name").title = root ?? "";
	visible.clear();
	if (!root || !loaded.has(pathKey(root))) return $("tree").replaceChildren();
	const list = document.createDocumentFragment();
	rows(pathKey(root), 0, list);
	if (!list.childElementCount) list.append(h("p", { class: "tree-empty", text: "This folder is empty." }));
	$("tree").replaceChildren(list);
	highlight(activeFile());
}

async function toggle(dir) {
	const key = pathKey(dir);
	if (expanded.has(key)) {
		expanded.delete(key);
	} else {
		expanded.add(key);
		if (!loaded.has(key)) await load(dir);
	}
	render();
}

async function reveal(dir) {
	expanded.add(pathKey(dir));
	await load(dir);
	render();
}

async function create(dir, kind) {
	const { workspace } = state;
	const name = await ask({
		title: kind === "folder" ? "New folder" : "New file",
		message: `Inside ${relativePath(dir) === "." ? state.workspace.name : relativePath(dir)}`,
		okLabel: "Create",
		input: { placeholder: kind === "folder" ? "Folder name" : "File name, for example notes.md" },
	});
	if (!name || workspace !== state.workspace) return;
	try {
		const created = await call("fs.create", { dir, name, kind });
		if (workspace !== state.workspace) return;
		await reveal(dir);
		if (kind === "file" && workspace === state.workspace) openFile(created.path);
	} catch (err) {
		if (workspace === state.workspace) fail(err);
	}
}

async function renameEntry(file) {
	const { workspace } = state;
	const name = await ask({ title: `Rename ${baseName(file)}`, okLabel: "Rename", input: { value: baseName(file) } });
	if (!name || name === baseName(file) || workspace !== state.workspace) return;
	try {
		if (!(await renamePath(file, name)) || workspace !== state.workspace) return;
		evict(pathKey(file));
		await reveal(dirName(file));
	} catch (err) {
		if (workspace === state.workspace) fail(err);
	}
}

async function deleteEntry(file) {
	const { workspace } = state;
	const confirmed = await ask({
		title: `Delete ${baseName(file)}?`,
		message: "It goes to the Recycle Bin, so you can get it back from there.",
		okLabel: "Delete",
		danger: true,
	});
	if (!confirmed || workspace !== state.workspace) return;
	try {
		if (!(await drainSaves(file)) || workspace !== state.workspace) return;
		await call("fs.trash", { path: file });
		if (workspace !== state.workspace) return;
		evict(pathKey(file));
		fileDeleted(file);
		await reveal(dirName(file));
	} catch (err) {
		if (workspace === state.workspace) fail(err);
	}
}

async function contextMenu(file, isDir, mention) {
	const { workspace } = state;
	const action = await call("menu.explorer", { root: pathKey(file) === pathKey(workspace.root) });
	if (workspace !== state.workspace) return;
	const dir = isDir ? file : dirName(file);
	if (action === "new-file") create(dir, "file");
	else if (action === "new-folder") create(dir, "folder");
	else if (action === "rename") renameEntry(file);
	else if (action === "delete") deleteEntry(file);
	else if (action === "mention") mention(file);
	else if (action === "reveal") call("fs.reveal", { path: file }).catch(fail);
}

/** `paths` are the files and folders that changed on disk, or null when too many to list. */
export async function handleFsChange(paths) {
	const touched = paths && new Set(paths.flatMap(file => [pathKey(file), pathKey(dirName(file))]));
	const stale = [...loaded.values()].filter(folder => !touched || touched.has(pathKey(folder.dir)));
	if (!stale.length) return;
	await Promise.all(stale.map(folder => load(folder.dir)));
	render();
}

/** Shows the tree of the folder in `state.workspace` from scratch. */
export async function showWorkspace() {
	loaded.clear();
	expanded.clear();
	render();
	if (state.workspace) await reveal(state.workspace.root);
}

/** @param mention called with a path when the user picks "Mention in Chat" */
export function initExplorer(mention) {
	onActiveFileChange(highlight);
	const tree = $("tree");
	tree.addEventListener("click", event => {
		const row = event.target.closest(".tree-row");
		if (!row) return;
		if ("dir" in row.dataset) toggle(row.dataset.path);
		else openFile(row.dataset.path);
	});
	tree.addEventListener("contextmenu", event => {
		event.preventDefault();
		const row = event.target.closest(".tree-row");
		if (row) contextMenu(row.dataset.path, "dir" in row.dataset, mention).catch(fail);
		else if (state.workspace) contextMenu(state.workspace.root, true, mention).catch(fail);
	});
	$("explorer-new-file").addEventListener("click", () => state.workspace && create(state.workspace.root, "file"));
	$("explorer-new-folder").addEventListener("click", () => state.workspace && create(state.workspace.root, "folder"));
	$("explorer-refresh").addEventListener("click", () => handleFsChange(null));
}

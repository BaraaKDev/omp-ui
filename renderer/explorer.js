// The file tree of the open folder. Folders load when first expanded and refresh when the main
// process reports changes on disk.
import { activeFile, fileDeleted, fileRenamed, onActiveFileChange, openFile } from "/editor.js";
import { $, ask, baseName, call, dirName, fail, h, pathKey, relativePath, state } from "/ui.js";

/** Loaded folders: `pathKey(dir)` → `{ dir, entries }`. */
const loaded = new Map();
const expanded = new Set();
const visible = new Map();

async function load(dir) {
	try {
		loaded.set(pathKey(dir), { dir, entries: await call("fs.list", { dir }) });
	} catch {
		// Deleted or unreadable: it disappears from its parent's listing on the next refresh.
		loaded.delete(pathKey(dir));
		expanded.delete(pathKey(dir));
	}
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
	if (!root) return $("tree").replaceChildren();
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
	const name = await ask({
		title: kind === "folder" ? "New folder" : "New file",
		message: `Inside ${relativePath(dir) === "." ? state.workspace.name : relativePath(dir)}`,
		okLabel: "Create",
		input: { placeholder: kind === "folder" ? "Folder name" : "File name, for example notes.md" },
	});
	if (!name) return;
	try {
		const created = await call("fs.create", { dir, name, kind });
		await reveal(dir);
		if (kind === "file") openFile(created.path);
	} catch (err) {
		fail(err);
	}
}

async function renameEntry(file) {
	const name = await ask({ title: `Rename ${baseName(file)}`, okLabel: "Rename", input: { value: baseName(file) } });
	if (!name || name === baseName(file)) return;
	try {
		const renamed = await call("fs.rename", { path: file, name });
		fileRenamed(file, renamed.path);
		await reveal(dirName(file));
	} catch (err) {
		fail(err);
	}
}

async function deleteEntry(file) {
	const confirmed = await ask({
		title: `Delete ${baseName(file)}?`,
		message: "It goes to the Recycle Bin, so you can get it back from there.",
		okLabel: "Delete",
		danger: true,
	});
	if (!confirmed) return;
	try {
		await call("fs.trash", { path: file });
		fileDeleted(file);
		await reveal(dirName(file));
	} catch (err) {
		fail(err);
	}
}

async function contextMenu(file, isDir, mention) {
	const root = state.workspace.root;
	const action = await call("menu.explorer", { root: pathKey(file) === pathKey(root) });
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
	if (state.workspace) await reveal(state.workspace.root);
	else render();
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

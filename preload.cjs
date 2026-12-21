// The only bridge between the window and the main process. The page gets three functions and no
// Node or Electron access.
const { contextBridge, ipcRenderer } = require("electron");

// Keep both the Electron event and ipcRenderer.on's return value inside the preload.
const subscribe = channel => listener => {
	ipcRenderer.on(channel, (_event, payload) => listener(payload));
};

contextBridge.exposeInMainWorld("omp", {
	/** Runs a named backend handler; resolves `{ ok: true, value }` or `{ ok: false, error }`. */
	call: (name, args) => ipcRenderer.invoke("omp:call", name, args),
	/** Agent, model and file-change events pushed by the main process. */
	onEvent: subscribe("omp:event"),
	/** Menu and window commands ("save", "open-folder", …). */
	onCommand: subscribe("omp:command"),
});

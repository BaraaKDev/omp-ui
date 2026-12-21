// Builds the app folder in dist/omp IDE.
//
// The folder is Electron's own runtime, byte for byte, with this app placed in resources/app. The
// executable is only renamed, never edited: Windows Smart App Control decides per file whether an
// unsigned program may run, and rejects some rebuilt executables while accepting the official
// Electron one. Run with `npm run build`, then `npm run install-app`.
import { cpSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const manifest = createRequire(import.meta.url)("./package.json");
const runtime = path.join(root, "node_modules", "electron", "dist");
const out = path.join(root, "dist", manifest.productName);
const app = path.join(out, "resources", "app");

if (!existsSync(path.join(runtime, "electron.exe"))) {
	throw new Error("Electron's runtime is missing. Run: node node_modules/electron/install.js");
}

rmSync(out, { recursive: true, force: true });
cpSync(runtime, out, { recursive: true });
renameSync(path.join(out, "electron.exe"), path.join(out, `${manifest.productName}.exe`));
rmSync(path.join(out, "resources", "default_app.asar"));

mkdirSync(app, { recursive: true });
for (const entry of ["main.mjs", "preload.cjs", "lib", "renderer"]) {
	cpSync(path.join(root, entry), path.join(app, entry), { recursive: true });
}
// The editor is the only runtime dependency, and only its minified build is loaded.
const monaco = path.join("node_modules", "monaco-editor");
for (const entry of ["min", "LICENSE", "ThirdPartyNotices.txt"]) {
	cpSync(path.join(root, monaco, entry), path.join(app, monaco, entry), { recursive: true });
}
const { name, productName, version, description, type, main } = manifest;
writeFileSync(path.join(app, "package.json"), `${JSON.stringify({ name, productName, version, description, type, main }, null, "\t")}\n`);

console.log(`Built ${out}`);

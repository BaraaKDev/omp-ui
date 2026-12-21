// Syntax-checks every script in the app: the main process, the backend and the window's modules.
// Run with `npm run check`.
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";

const files = [
	"main.mjs",
	"preload.cjs",
	...readdirSync("lib").map(name => `lib/${name}`),
	...readdirSync("renderer").filter(name => name.endsWith(".js")).map(name => `renderer/${name}`),
];
for (const file of files) execFileSync(process.execPath, ["--check", file], { stdio: "inherit" });
console.log(`Checked ${files.length} files.`);

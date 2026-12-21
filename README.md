# omp IDE

A desktop IDE for [omp](https://omp.sh), the coding agent. The app adds no AI of its own: every agent, model, command and permission prompt you see is a real omp session running behind the window. It gives you:

- A file explorer and a code editor (Monaco, the editor from VS Code).
- **Your agents**: a searchable list of omp agents, each with its own model, thinking level and freedom (how often it asks before acting). Each card shows whether the agent is idle, working, waiting for you or asleep.
- **omp console**: talk to the selected agent. Type `/` for omp's commands, `!` to run a shell command the agent can see, `!!` for one it can't. omp suggests your next message, and the rest of a word as you type (press Tab to take it).
- **Helper agents**: watch the `smol`, `task` and other subagents an agent starts, live, and read what each one did.
- **Process summary**: after every request, how many agents worked on it, how long it took, the tokens used and an estimated cost in Canadian dollars.
- Conversations, drafts and summaries are saved automatically. Unfinished work can be resumed after a restart.
- Four themes: Basic Dark, Basic Light, Cyberpunk and Synthwave.

## Requirements

> [!IMPORTANT]
> **omp is required.** This app is only an interface to omp and does nothing without it.

1. **omp**, installed and signed in to at least one model provider.
   - Windows (PowerShell): `irm https://omp.sh/install.ps1 | iex`
   - macOS / Linux: `curl -fsSL https://omp.sh/install | sh`
   - Then run `omp` once in a terminal to sign in and pick a default model. See the [omp docs](https://omp.sh/docs/quickstart).
   - Built and tested with omp 19.8.6.
2. **Node.js** with npm (tested with Node 26).
3. **Windows** for the build and install scripts. Running from source with `npm start` uses plain Electron, but has only been tested on Windows.

The app looks for omp in this order:

1. the `OMP_BIN` environment variable, if set;
2. the standard install location, `%LOCALAPPDATA%\omp\omp.exe`;
3. `omp` on your `PATH`.

## Getting started

```sh
git clone https://github.com/BaraaKDev/omp-ui.git
cd omp-ui
npm install
npm start
```

Open a folder, then pick an agent on the right (or create one with **+ New agent**) and type in the omp console.

## Building and installing (Windows)

```sh
npm run build        # creates "dist/omp IDE"
npm run install-app  # copies it to %LOCALAPPDATA%\Programs\omp IDE and adds Desktop and Start menu shortcuts
```

Close omp IDE before running `install-app`.

## Other scripts

| Command | What it does |
| --- | --- |
| `npm run check` | Syntax-checks every script in the app |

## Where things are saved

- Your agents, settings and process summaries: `%APPDATA%\omp IDE`. Set `OMP_IDE_DATA` to use a different folder.
- Conversations themselves are omp sessions, stored by omp in `~/.omp/agent/sessions`. You can also continue them in the omp terminal.

## Project layout

```
main.mjs        Electron main process: windows, menus, file access
preload.cjs     Bridge between the window and the main process
lib/            Backend: runs omp in RPC mode and tracks agents, runs and summaries
renderer/       The window: explorer, editor, agents list, console, themes
build.mjs       Builds dist/omp IDE
install.ps1     Installs the build for the current user
```

## License

[MIT](LICENSE). Bundled fonts are under the SIL Open Font License (see `renderer/fonts`). The Monaco editor is under the MIT License.

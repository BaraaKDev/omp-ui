# omp IDE

A desktop IDE for [omp](https://omp.sh), the coding agent. The app adds no AI of its own: every agent, model, command and permission prompt you see is a real omp session running behind the window.

![omp IDE in the Synthwave theme: the file explorer, the editor, an agent's finished reply in the omp console, and the agents list](docs/screenshots/hero.png)

It gives you:

- A file explorer and a code editor (Monaco, the editor from VS Code).
- **Your agents**: a searchable list of omp agents, each with its own model, thinking level and freedom (how often it asks before acting), all of which you can change from the console's header. Helper agents follow their agent's freedom: unless it works without asking, it asks you before handing them work. Each card shows whether the agent is idle, working, waiting for you or asleep.
- **omp console**: talk to the selected agent. Type `/` for omp's commands, `!` to run a shell command the agent can see, `!!` for one it can't. omp suggests your next message, and the rest of a word as you type (press Tab to take it). Pictures an agent generates (with omp's `generate_image` enabled) or opens show right in the conversation; click one to see it full size. A timer in the console's header counts up while the agent works on a request, then shows how long it took, and a chime plays when an agent finishes one (click the speaker to mute it).
- **Helper agents**: watch the `smol`, `task` and other subagents an agent starts, live, and read what each one did. Each request folds open to the helpers that worked on it; the newest starts open.
- **Process summary**: after each completed agent run, how many agents worked on it, how long it took, the tokens used and an estimated cost in Canadian dollars.
- Conversations, drafts and summaries are saved automatically. Unfinished work can be resumed after a restart.
- Six themes: Basic Dark, Basic Light, Cyberpunk, Synthwave, Feudal Japan and Cozy Cabin.

## Screenshots

**An agent at work.** The Default agent has split a request between three helpers: a `smol` scout and two `task` agents. Its card expands to show them live with their model, time and tokens, and so does the console.

![The Default agent's expanded card and the omp console while it waits on three helper agents](docs/screenshots/working.png)

**Helper agents.** Open a helper to see the instructions it was given and the steps it took, when omp has its transcript.

![The Helper agents tab showing one helper's instructions and tool calls](docs/screenshots/helper-detail.png)

**Process summary.** Each completed run gets a summary: who worked on it, for how long, the tokens used and an estimated cost.

![The Process summary tab for a request handled by four agents](docs/screenshots/summary.png)

**omp's commands.** Type `/` in the console to open omp's slash commands with descriptions, then keep typing to search them.

![The slash command menu in the Basic Dark theme](docs/screenshots/slash.png)

**Themes.** Switch looks at any time with Ctrl+Shift+T.

![The theme picker with Basic Dark, Basic Light, Cyberpunk, Synthwave, Feudal Japan and Cozy Cabin, shown in the Cozy Cabin theme](docs/screenshots/themes.png)

Synthwave, Cyberpunk, Feudal Japan and Cozy Cabin each have a painting on the start screen and behind the empty editor, and a small animated scene in the corners: a cassette and a neon sign, a bowl of ramen and a hologram, a bowl of matcha and a stone lantern, a mug of coffee and a fireplace. The animations stop when Windows is set to show fewer animations.

![The empty editor and corner scenes of the Synthwave, Cyberpunk, Feudal Japan and Cozy Cabin themes](docs/screenshots/theme-gallery.png)

## Requirements

> [!IMPORTANT]
> **omp is required.** This app is only an interface to omp: every agent, model and command comes from it. Without omp you can still browse and edit files, but nothing else works.

1. **omp**, installed and signed in to at least one model provider.
   - Windows (PowerShell): `irm https://omp.sh/install.ps1 | iex`
   - macOS / Linux: `curl -fsSL https://omp.sh/install | sh`
   - Then run `omp` once in a terminal to sign in and pick a default model. See the [omp docs](https://omp.sh/docs/quickstart).
   - Built and tested with omp 19.8.6.
2. **Node.js** 22.12 or newer, with npm (tested with Node 26).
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
npm run build        # creates "dist/omp IDE" (downloads Electron's runtime the first time)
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
docs/           README screenshots
build.mjs       Builds dist/omp IDE
install.ps1     Installs the build for the current user
```

## License

[MIT](LICENSE). Bundled fonts are under the SIL Open Font License (see `renderer/fonts`). The Monaco editor is under the MIT License. The theme paintings (`renderer/themes/art`) were made for this project with OpenAI's GPT Image.

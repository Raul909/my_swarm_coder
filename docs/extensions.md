# Extensions

Part of [Swarm IDE](../README.md). How extensions work, and how to make one.

An extension adds any of these to Swarm:

| | Where it shows up |
|---|---|
| **Color themes** | Settings → Appearance, and the theme button in the title bar |
| **Coding agents** | The agent picker under the message box |
| **Skills** | Skills, under the message box |
| **Tools** | Settings → Tools, opened next to the conversation |

Nothing an extension adds runs by itself. An agent runs when you choose it and send a
message; a tool opens when you open it. That is the same as adding an agent or a tool by
hand in Settings.

## Installing

Open **Extensions** in the sidebar (⌘4 or ⇧⌘X). Search, or filter by kind, then
**Install**. An installed extension can be disabled (it stays installed but adds nothing)
or uninstalled.

For anything that is not on the page, press **Add…** and give Swarm what you have:

| You have | For example |
|---|---|
| A repository, or one folder in it | `anthropics/skills`, `https://github.com/owner/repo/tree/main/skills/one`. Needs `git` on your computer. |
| An install command from an agent's README | `/plugin install …`, `npx skills add …`, `gemini extensions install …` |
| The page of a VS Code theme, or its name | `dracula-theme.theme-dracula`, or its address on Open VSX or the Visual Studio Marketplace |
| A folder on this computer | `~/my-skills` |
| A `.vsix` or `.zip` file | Choose it, or drop it on the Extensions page |

An address can also go straight into the search box. Swarm fetches it, shows what is in it
and what it would run, and installs exactly that copy when you agree. A folder is copied
into Swarm's data folder, without `node_modules`, `.git` or links, so you can move or
delete the original. **Update…** on an extension's page looks at the same place again.

The **VS Code themes** filter searches [Open VSX](https://open-vsx.org), the marketplace
that VS Code forks use. Your search is sent there. A download is checked against its
published checksum.

### What Swarm can use

- **Swarm extensions**, described below.
- **Skills made for other agents**: any folder or repository with `SKILL.md` files, a
  Claude Code plugin or marketplace, a Gemini CLI extension. Every agent in Swarm can
  follow them, not only the one they were written for. A plugin's commands, hooks and MCP
  servers work only in its own app; Swarm leaves them out and says so.
- **VS Code color themes.** Swarm converts the theme's UI colors, token colors and terminal
  colors. Other kinds of VS Code extension (language servers, debuggers, commands) are
  written against VS Code's own API and can't run in Swarm. Swarm says so instead of
  installing them.

Installed extensions live in `<data folder>/.swarm/extensions/`. That is the checkout
when you run from source, and the app's data folder in the desktop app (Help → Open Data
Folder).

## Making one

An extension is a folder with a `swarm-extension.json`:

```json
{
  "id": "yourname.night-owl",
  "name": "Night Owl",
  "version": "1.0.0",
  "publisher": "Your Name",
  "description": "A theme for late nights, and an agent to go with it.",
  "license": "MIT",
  "homepage": "https://github.com/yourname/night-owl",
  "contributes": {
    "themes": [
      {
        "id": "night-owl",
        "label": "Night Owl",
        "type": "dark",
        "colors": { "bg": "#011627", "text": "#d6deeb", "accent": "#82aaff" },
        "syntax": { "keyword": "#c792ea", "function": "#82aaff", "string": "#ecc48d", "comment": "#7f8fa6" }
      }
    ],
    "agents": [
      { "id": "my-agent", "name": "My Agent", "command": "my-agent",
        "args": ["--message", "{prompt}"], "argsEdit": ["--yes"],
        "install": "npm install -g my-agent", "site": "https://example.com" }
    ],
    "skills": ["skills/review"],
    "tools": [
      { "id": "docs", "name": "Docs", "url": "http://localhost:4000", "note": "Start it with npm run docs." }
    ]
  }
}
```

Add a `README.md` next to it: the Extensions page shows it under the extension's details.

### Fields

| Field | |
|---|---|
| `id` | **Required.** `publisher.name`, in lowercase letters, digits and dashes. Installing the same id again updates the extension. |
| `name` | **Required.** Shown in the list. |
| `version`, `publisher`, `description`, `license`, `homepage` | Shown in the details. |
| `contributes` | **Required.** At least one theme, agent, skill or tool. |

### Themes

| Field | |
|---|---|
| `id`, `label` | **Required.** The id is unique within the extension. |
| `type` | `dark` (the default) or `light`. Swarm uses it to choose a theme when it follows the system's light or dark mode. |
| `colors` | **Required:** `bg`, `text`, `accent`. Optional: `surface1`–`surface4`, `text2`, `text3`, `accentInk`, `link`, `selection`, `border`, `border2`. |
| `syntax` | Optional: `keyword`, `function`, `string`, `number`, `comment`, `type`, `property`, `tag`, `attribute`, `operator`. Used by the editor, code in answers and the terminal. |
| `terminal` | Optional: `background`, `foreground`, `cursor`, and the 16 ANSI colors (`black` … `brightWhite`). Without it, the terminal palette is made from the syntax colors. |

Colors are hex (`#rgb`, `#rrggbb` or `#rrggbbaa`); anything else is dropped. Three colors
are enough: surfaces, borders, muted text and washes are derived from them. Muted text is
kept readable, at a contrast of 4.5:1 or better.

### Agents

| Field | |
|---|---|
| `id`, `name` | **Required.** In the picker, the agent's id becomes `ext-<id>`. |
| `command` | **Required.** One program name or path, found on your `PATH`. No spaces or shell symbols. |
| `args` | **Required.** An array (or a string split on spaces) that includes `{prompt}`. `{cwd}` and `{model}` are filled in too. |
| `argsPlan`, `argsEdit`, `argsFull` | Optional arrays of arguments added for what the conversation may do: **Plan only**, **Edit files**, **Full access** (which gets `argsEdit` when there is no `argsFull`). For example aider's `--yes-always` in `argsEdit`. They go after `args`, or before a `--` in it. No `{prompt}`. The install confirmation shows them. |
| `argsFolder` | Optional array that lets the agent read one more folder, with `{folder}` for its path: a skill can bring files that are outside the project. |
| `signIn` | Optional. The command that signs the program in, when it has one. Swarm types it into a terminal for the user. |
| `envAllow` | Optional array of environment variable names, or `PREFIX_*` patterns, the agent may see besides the base set. A bare `*` is refused. |
| `install`, `site`, `note` | Shown in the details, and in Settings → Coding agents when the program isn't installed yet. |
| `models` | Optional list of model names to offer. |

The agent runs in the project folder, and each turn gets the conversation so far, like an
agent you add in Settings → Coding agents.

### Skills

A list of folders inside the extension. Each folder is either a skill (it has a
`SKILL.md`) or holds skill folders. A `SKILL.md` has front matter with `name` and
`description`, then the instructions. This is the format Claude Code and other agents use.

### Tools

| Field | |
|---|---|
| `id`, `name`, `url` | **Required.** `url` is an `http(s)` address. |
| `note` | How to start the tool. Extensions can't give tools a start command. |

## The catalog

The catalog is in `server/extensions/catalog/`, one folder per extension, in the same
format. It ships with the server, so the desktop apps include it. To add to it, add a
folder and run `npm run ext:check`, which validates every catalog entry.

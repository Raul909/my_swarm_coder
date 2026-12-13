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

| From | How |
|---|---|
| Swarm's catalog | Listed on the page. Ships with Swarm, so it works offline. |
| VS Code themes | The **VS Code themes** filter searches [Open VSX](https://open-vsx.org), the marketplace that VS Code forks use. Your search is sent there. The download is checked against its published checksum before it is installed. |
| A folder | **Install from… → A folder on this computer**. The folder is copied into Swarm's data folder, without `node_modules`, `.git` or links, so you can move or delete the original. |
| A Git repository | **Install from… → A Git repository**, with its `https://` address. Needs `git` on your computer. |
| A `.vsix` file | **Install from… → A .vsix file**. |

A folder, repository or `.vsix` can be a Swarm extension or a **VS Code color theme**.
Swarm reads the theme's UI colors, token colors and terminal colors and converts them when
it installs the theme. Other kinds of VS Code extension (language servers, debuggers,
commands) are written against VS Code's own API and can't run in Swarm. Swarm says so
instead of installing them.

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
| `argsEdit` | Optional array of arguments added after `args` only when the conversation may edit files (permission `edit` or `full`), never in `plan`. For example aider's `--yes-always`. No `{prompt}`. The install confirmation shows them. |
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

# Swarm IDE

A coding workbench that puts your AI models and coding agents in one conversation. It runs
on your computer, with your own keys and logins.

[![Download](https://img.shields.io/github/v/release/Raul909/my_swarm_coder?label=download)](https://github.com/Raul909/my_swarm_coder/releases/latest)

![Swarm IDE: OpenCode reads a project, then Claude Code continues the same conversation](docs/images/conversation.png)

## Features

- Claude Code, OpenCode, Gemini CLI, Codex, or any command-line agent you add, in one
  conversation. Switch agents mid-task and the next one gets the conversation so far.
- Several Claude accounts. Switch account mid-conversation without losing context, or let
  Swarm move to the next one when an account reaches its usage limit.
- Auto picks a model for each request: a fast one for small questions, the strongest you
  have for hard ones. Works with 14 hosted providers (Groq, NVIDIA NIM, Gemini, OpenRouter,
  OpenAI, DeepSeek, Mistral and others) and local models through Ollama. If a key or a
  model fails, the request moves on.
- Every answer shows its tokens, time to first token, speed and cost. The usage page keeps
  the history.
- Skills in the `SKILL.md` format, and other apps (such as Open Design) opened next to
  the conversation.
- Extensions, as in VS Code: color themes, coding agents, skills and tools, from Swarm's
  catalog, from a folder, a Git repository or a `.vsix` file. VS Code color themes work
  too, including ones found on Open VSX. See [docs/extensions.md](docs/extensions.md).
- Themes and settings: a theme gallery that can follow your system's light or dark mode,
  plus settings for the editor, terminal and file explorer. Settings has a search box.
- A file explorer that shows every folder, however deep, including hidden ones such as
  `.github`. Each folder can be seen in detail: sizes, dates, what kinds of files it
  holds, and its largest files. Find a file by name, and see any file's properties. Files
  changed by a terminal, an agent or another editor show up by themselves.
- A terminal, a file editor, and a phone app to send tasks from your phone.

![Usage page](docs/images/usage.png)

## Download

Get the latest version from the [releases page](https://github.com/Raul909/my_swarm_coder/releases/latest).

| | |
|---|---|
| Mac (Apple Silicon, macOS 13+) | `Swarm-IDE-<version>-macOS-arm64.dmg` |
| Windows 10 / 11 | `Swarm-IDE-<version>-Windows-x64-Setup.exe` |
| Android | `Swarm-Dispatch-<version>-Android.apk` |

The apps are not signed by Apple or Microsoft yet. The first time, right-click the app and
choose Open (Mac), or choose More info → Run anyway (Windows).

## Getting started

1. Add an API key in Settings → API keys. Groq, NVIDIA NIM and Gemini have free tiers; with
   no key yet, the first message you send takes you to the Groq box and its free key.
   Claude Code uses your existing login.
2. Open the folder you work in, from the top of the sidebar.
3. Ask. The menu under the message box chooses who answers: Auto, Multi-agent, or a
   coding agent.
4. Optional: pick a theme in Settings → Appearance, or install more themes, agents and
   skills from Extensions in the sidebar.

Coding agents need to be installed on your computer. Gemini CLI also needs a Gemini API
key, because Google no longer accepts personal Google sign-ins for it.

## Run from source

Needs [Node.js](https://nodejs.org) 24 and Git.

```bash
git clone https://github.com/Raul909/my_swarm_coder.git
cd my_swarm_coder
npm install
npm start            # then open http://127.0.0.1:3000
```

**Windows: "npm.ps1 cannot be loaded because running scripts is disabled on this system".**
PowerShell blocks npm's script. Allow scripts in this window only, then run the commands
again:

```powershell
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
```

Or use Command Prompt, or type `npm.cmd` instead of `npm`.

More for developers: [docs/development.md](docs/development.md).

## Privacy

Swarm runs on your computer and only talks to the model providers you choose (and to Open
VSX when you browse extensions). Other devices can reach it only if you turn on phone
access, and then they have to sign in. API keys saved to a Swarm account are encrypted
with your password. Keys saved for the computer itself are plain text in a key file. A key
pasted into a message by mistake is not sent, and `.env` files and private keys in your
projects are not read into code search. How requests are trusted: [SECURITY.md](SECURITY.md).

## Documentation

- [Developing and testing](docs/development.md) and [testing](docs/testing.md)
- [HTTP API](docs/api.md): every route and who may call it
- [Configuration](docs/configuration.md)
- [Security](SECURITY.md) and [third-party notices](THIRD-PARTY-NOTICES)

## License

MIT. Routing ideas adapted from [OmniRoute](https://github.com/diegosouzapw/OmniRoute) (MIT).

# Swarm IDE

Claude Code, Codex, Gemini CLI and OpenCode in one conversation. Switch agents in the
middle of a task and the next one carries on from where the last one stopped. It runs on
your computer, with your own keys or local models.

[![Download](https://img.shields.io/github/v/release/Raul909/my_swarm_coder?label=download)](https://github.com/Raul909/my_swarm_coder/releases/latest)

![Swarm IDE: OpenCode reads a project, then Claude Code continues the same conversation](docs/images/conversation.png)

## Why Swarm

- **All your coding agents in one chat.** Hand a task from one agent to another without
  copying anything across.
- **Free to start.** Groq, NVIDIA NIM and Gemini have free keys, and Ollama runs models on
  your own machine.
- **It picks the model.** Auto sends small questions to a fast model and hard ones to your
  strongest. If a key or a model fails, the request moves on to the next.
- **No more usage-limit stops.** Add several Claude accounts and Swarm switches to the
  next one when an account hits its limit.
- **See what each answer costs.** Tokens, speed and cost for every reply.
- **A full workbench.** Editor, terminal, file explorer, themes (VS Code themes work) and
  extensions, plus a phone app for sending tasks.

## Download

Get it from the [releases page](https://github.com/Raul909/my_swarm_coder/releases/latest):
Mac (Apple Silicon, macOS 13+), Windows 10/11, and the Android companion app.

The apps are not signed by Apple or Microsoft yet. The first time you open one, right-click
it and choose Open (Mac), or click More info → Run anyway (Windows).

## Get started

1. Open Swarm and add a key in Settings → API keys. If you don't have one yet, send a
   message and Swarm takes you to Groq's free key. Claude Code uses the login you already have.
2. Open your project folder from the top of the sidebar.
3. Ask. The menu under the message box picks who answers: Auto, Multi-agent, or a
   specific coding agent.

Coding agents are programs of their own. Pick one that is not on your computer yet, and
Swarm types its install command into the terminal for you. Gemini CLI also needs a Gemini
API key.

## Run from source

Needs [Node.js](https://nodejs.org) 24 and Git.

```bash
git clone https://github.com/Raul909/my_swarm_coder.git
cd my_swarm_coder
npm install
npm start            # then open http://127.0.0.1:3000
```

Windows tips and the test commands are in [docs/development.md](docs/development.md).

## Privacy

Swarm runs on your computer. It connects only to the model providers you choose, and to
Open VSX when you browse extensions. Other devices can reach it only if you turn on phone
access, and they have to sign in. Details: [SECURITY.md](SECURITY.md).

## Docs

[Extensions](docs/extensions.md) · [Configuration](docs/configuration.md) ·
[Development](docs/development.md) · [HTTP API](docs/api.md) · [Security](SECURITY.md)

## Support the project

If Swarm saves you time, starring the repo helps other people find it. Found a bug or have
an idea? [Open an issue](https://github.com/Raul909/my_swarm_coder/issues).

## License

MIT. Routing ideas adapted from [OmniRoute](https://github.com/diegosouzapw/OmniRoute) (MIT).
Third-party notices: [THIRD-PARTY-NOTICES](THIRD-PARTY-NOTICES).

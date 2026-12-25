<div align="center">

<img src="docs/images/logo.svg" width="80" height="80" alt="">

# Swarm IDE

**All your AI coding agents in one conversation.**

Ask why a test fails, let Claude Code fix it, and have Codex review the fix.<br>
Each one gets the conversation so far, so you copy nothing from tool to tool.<br>
Free, open source, and on your own computer, with your logins, your keys or local models.

[![Download for Mac](https://img.shields.io/badge/Download-Mac-47800f?style=for-the-badge&labelColor=1b1b19)](https://github.com/Raul909/my_swarm_coder/releases/latest)
[![Download for Windows](https://img.shields.io/badge/Download-Windows-47800f?style=for-the-badge&labelColor=1b1b19)](https://github.com/Raul909/my_swarm_coder/releases/latest)
[![Download for Android](https://img.shields.io/badge/Download-Android-47800f?style=for-the-badge&labelColor=1b1b19)](https://github.com/Raul909/my_swarm_coder/releases/latest)

[Get started](#get-started) · [What it works with](#what-it-works-with) · [Questions](#questions) · [Docs](#docs) · [What's new](CHANGELOG.md)

<img src="docs/images/demo.gif" width="940" alt="A conversation in Swarm IDE. Auto explains why a test fails, Claude Code fixes the code and runs the tests, and Codex CLI reviews the fix.">

<sub>The real app with a sample project. The answers were scripted for this recording.</sub>

</div>

## Why Swarm

- **Change agents in the middle of a task.** Claude Code, Codex, Gemini CLI, OpenCode and
  other command-line agents answer in the same conversation. The next one carries on from
  where the last one stopped.
- **Start for free.** Groq, NVIDIA NIM and Gemini have free keys, and Ollama runs models on
  your own computer.
- **Use the logins you have.** Claude Code and Codex work with the account you are already
  signed in to. Several Claude accounts, such as work and personal, can sit side by side.
- **Let Swarm pick the model.** Auto sends small questions to a fast model and hard ones to
  your strongest. If a key or a model fails, the next one answers.
- **See what each answer took.** Tokens and time under every reply, and the price when the
  agent reports it.
- **Stay in one window.** Code editor, file explorer, terminal and themes (VS Code color
  themes work too).

## Several models on one job

Pick **Multi-agent** for bigger requests. It splits the work into parts, gives each part to a
model that suits it, has the results reviewed, and puts them together. A part that does not
pass the review goes back to be corrected. You see who did what, and with which model.

<img src="docs/images/multi-agent.png" width="836" alt="A Multi-agent answer in four parts, done by four different models. Three passed the review, one was corrected after it.">

## Extensions, and your phone

**Add what you need.** The Extensions page has more agents, themes, skills and tools. For
anything else, press **Add…** and give it a GitHub repository, the install command from an
agent's README, a folder or a `.vsix` file. Swarm shows what is in it before anything is
installed. Skills made for one agent work for all of them.

**Go on from your phone.** It has the same conversations. Scan the QR code in Settings →
Phone, send a task and put the phone away: your computer does the work.

<p align="center">
  <img src="docs/images/extensions.png" width="70%" alt="The Extensions page, with agents and themes to install">
  &nbsp;
  <img src="docs/images/phone.png" width="25%" alt="The same conversation on a phone">
</p>

## What it works with

| | Works with Swarm |
|---|---|
| **Coding agents, built in** | Claude Code, Codex CLI, Gemini CLI, OpenCode |
| **From the Extensions page** | Aider, GitHub Copilot CLI, Goose, Qwen Code, Factory Droid |
| **Any other agent** | Every command-line agent that takes a task as text: add its command in Settings |
| **Models, with your key** | Groq, NVIDIA NIM, Google Gemini, OpenRouter, OpenAI, DeepSeek, Mistral, xAI, Moonshot Kimi, Cohere, Hugging Face, Together AI, Fireworks AI, Perplexity |
| **Models on your computer** | Ollama |
| **Skills and themes** | `SKILL.md` collections, the skills of Claude Code plugins and Gemini CLI extensions, VS Code color themes |
| **Your devices** | Mac (Apple Silicon, macOS 13 or newer), Windows 10 and 11, Linux from source. As a remote: the Android app, or Safari on an iPhone |

## Get started

1. **[Download Swarm](https://github.com/Raul909/my_swarm_coder/releases/latest)** and open
   it. The app is not signed by Apple or Microsoft yet, so your computer asks the first time:
   - **Mac:** open the app once and close the warning. Then go to System Settings → Privacy &
     Security, scroll down and click **Open Anyway**. On macOS 13 and 14, right-click the app
     and choose **Open** instead.
   - **Windows:** click **More info**, then **Run anyway**.
2. **Open your project folder** at the top of the sidebar.
3. **Ask something.** The menu under the message box picks who answers. Without a key, Swarm
   takes you to a free one. An agent you don't have yet is set up from the same menu: Swarm
   types its install command into the terminal, and you press Enter.

Gemini CLI needs a Gemini API key. Claude Code and Codex use their own login.

This page describes the newest code. What the current download does not have yet is listed
under "Unreleased" in the [changelog](CHANGELOG.md).

### Run it from source

You need [Node.js](https://nodejs.org) 24 and Git.

```bash
git clone https://github.com/Raul909/my_swarm_coder.git
cd my_swarm_coder
npm install
npm start            # then open http://127.0.0.1:3000
```

Tips for Windows and the test commands are in [docs/development.md](docs/development.md).

## Questions

**Is it free?** Yes. If you use paid models or agents, you pay their provider, not Swarm.

**Do I need an API key?** Not for Claude Code or Codex with your own login, and not for local
models with Ollama. For the rest, a free key is enough to start.

**Where does my code go?** To the model or agent that answers, and to nobody else. Keys and
conversations are stored on your computer, and there is no tracking. With local models in
Ollama, your code stays on your computer.

**What else does it connect to?** The place an extension comes from, when you look for one or
add one. Web search, when Multi-agent researches something for you. Run from source, it also
downloads a small model from Hugging Face once, to search your code on your own computer.
Other devices reach Swarm only if you turn on phone access, and they have to sign in. More in
[SECURITY.md](SECURITY.md).

**Can an agent change my files without asking?** You choose for each conversation: **Plan
only**, **Edit files** or **Full access**. Goose is the exception: it always has full access,
and its page says so.

**Why not run the agents in terminals?** You can, and Swarm runs the same programs. It adds
the shared conversation, one place for keys, files and costs, and your phone.

## Docs

[Extensions](docs/extensions.md) · [Routing and Multi-agent](docs/routing.md) ·
[Configuration](docs/configuration.md) · [Phone app](mobile/README.md) ·
[HTTP API](docs/api.md) · [Development](docs/development.md) · [Security](SECURITY.md)

## Take part

- **Like it?** Star the repository. That is how other people find it, and how you find it
  again.
- **Something broken, or an idea?** [Open an issue](https://github.com/Raul909/my_swarm_coder/issues/new).
- **Your favourite agent or theme is missing?** Most need one JSON file:
  [how to make an extension](docs/extensions.md#making-one).

## License

MIT. Routing ideas adapted from [OmniRoute](https://github.com/diegosouzapw/OmniRoute) (MIT).
Third-party notices: [THIRD-PARTY-NOTICES](THIRD-PARTY-NOTICES).

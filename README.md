# Swarm IDE

**Every AI model and coding agent you use, in one conversation, on your own computer.**

Ask a question and Swarm picks the model that fits it. Hand the work to Claude Code, then
to OpenCode or Gemini CLI, and each one picks up where the last one stopped. Every answer
shows exactly what it cost.

[![Latest release](https://img.shields.io/github/v/release/Raul909/my_swarm_coder?label=download)](https://github.com/Raul909/my_swarm_coder/releases/latest)
[![macOS · Windows · Android](https://img.shields.io/badge/runs%20on-macOS%20%C2%B7%20Windows%20%C2%B7%20Android-555)](#download)
[![MIT license](https://img.shields.io/badge/license-MIT-555)](#license)

![A conversation in Swarm IDE: OpenCode reads the project, then Claude Code takes over with the whole conversation](docs/images/conversation.png)

**[Download](#download)** · [What makes it different](#what-makes-it-different) ·
[Get started](#get-started) · [Coding agents](#coding-agents) · [Your phone](#your-phone) ·
[Privacy](#privacy) · [Changelog](CHANGELOG.md)

## What makes it different

**Hand a conversation from agent to agent.** Start a task with Claude Code, continue it
with OpenCode, finish it with Gemini CLI or an agent of your own. The next agent gets the
conversation so far, so nothing is explained twice.

**Several Claude accounts, one conversation.** Add a second Claude account and switch to
it mid-conversation without losing context. Turn on auto-switch and, when one account
reaches its usage limit, Swarm carries on with the next.

**The right model for each request.** A quick question goes to a fast model. A hard
problem goes to the strongest model you have. Bring keys for any of 16 providers (Groq,
NVIDIA NIM, Gemini, OpenRouter, OpenAI, DeepSeek, Mistral and more), or run models locally
with Ollama. When a key, a model or a provider fails, only that one is set aside and the
request moves on.

**Every token accounted for.** Each answer shows its input and output tokens, time to
first token, speed, cost and the model that gave it. The usage dashboard shows it all over
time: by provider, by model, latency percentiles and your Claude subscription windows.

![The usage dashboard](docs/images/usage.png)

**Bring your own skills and tools.** Use the `SKILL.md` skills you already have for
Claude Code, or write new ones, and any model or agent follows them. Open other apps you
use, such as [Open Design](https://github.com/nexu-io/open-design), right beside the
conversation.

**Made for the Mac.** On Apple Silicon, background work runs on the efficiency cores and
local models step aside when memory gets tight, so your Mac stays cool and quiet.

**Your phone as a remote.** Send tasks to your computer from your phone on the same
network.

## Download

From the **[latest release](https://github.com/Raul909/my_swarm_coder/releases/latest)**:

| Device | File |
|---|---|
| Mac with Apple Silicon, macOS 13 or later | `Swarm-IDE-<version>-macOS-arm64.dmg`: open it and drag Swarm IDE to Applications |
| Windows 10 (1809) or 11 | `Swarm-IDE-<version>-Windows-x64-Setup.exe`, or the portable `.zip` |
| Android phone | `Swarm-Dispatch-<version>-Android.apk` |
| iPhone | Open the phone page in Safari, then Share → Add to Home Screen |

Everything is included; there is nothing else to install. The apps are not signed by
Apple or Microsoft yet, so the first launch asks once: on a Mac, right-click the app and
choose **Open**; on Windows, choose **More info → Run anyway**. Each release lists every
file's checksum in `SHA256SUMS.txt`.

## Get started

1. **Add a key.** Open **Settings → API keys** and paste a key. Groq, NVIDIA NIM and
   Google AI Studio (Gemini) all have free tiers. Already use Claude Code? It works with
   your own login, no key needed.
2. **Open your project.** Click the folder name at the top and choose **Open folder**.
   Answers can then use your code, and coding agents can work in it.
3. **Ask.** The picker under the message box says who answers: **Auto** picks a model for
   you, **Multi-agent** plans the work and has specialists and a reviewer handle it, or
   choose a coding agent.

## Coding agents

Pick one in the message box, and switch whenever you like.

| Agent | What you need |
|---|---|
| Claude Code | Claude Code installed and signed in. Add more accounts under **Settings → Claude accounts**. |
| OpenCode | OpenCode installed. Choose any of its models in the message box. |
| Gemini CLI | Gemini CLI installed and a Gemini API key in **Settings → API keys**. Google sign-in for individuals no longer works with Gemini CLI. |
| Codex | Codex CLI installed. |
| Any other | Add it under **Settings → Coding agents** with the command that runs it. |

Each agent works in your project folder. Choose what it may do: **Plan only**, **Edit
files**, or **Full access**.

## Your phone

1. In the desktop app: **Account → Connect a phone…** It shows a QR code.
2. On your phone: open **Swarm Dispatch** and scan the code (Android), or open the address
   in Safari (iPhone).
3. Sign in with your Swarm account.

Your phone needs to be on the same network, and Swarm IDE needs to stay open. More in
[mobile/README.md](mobile/README.md).

## Privacy

- Swarm runs on your computer. Your code and conversations go only to the model providers
  you choose.
- Only your computer can reach Swarm, unless you turn on phone access. Then every other
  device has to sign in.
- API keys are only ever shown masked. Sign in to a Swarm account and the keys you save
  are encrypted with your password.

## Run from source

```bash
git clone https://github.com/Raul909/my_swarm_coder.git
cd my_swarm_coder
npm install
npm run dev        # then open http://127.0.0.1:3000
```

Needs Node.js 24. Want to change Swarm itself? See [docs/development.md](docs/development.md).

## Support the project

If Swarm IDE saves you time, a star on GitHub helps other people find it. Found a bug or
want a feature? [Open an issue](https://github.com/Raul909/my_swarm_coder/issues).

## License

MIT. The routing design is adapted from [OmniRoute](https://github.com/diegosouzapw/OmniRoute)
by Diego Souza (MIT).

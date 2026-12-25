# GitHub Copilot CLI

Adds [GitHub Copilot CLI](https://github.com/features/copilot/cli) to the agent picker.

1. Install the program: `npm install -g @github/copilot`
2. Sign in: `copilot login`
3. Pick **GitHub Copilot** in the composer and send a message.

Swarm runs, in your project folder:

```
copilot --prompt="…your message…" --silent --no-ask-user
```

| In the composer | Swarm adds | Copilot can |
|---|---|---|
| Plan only | nothing | read files and run commands that only read |
| Edit files | `--allow-tool=write` | also change files |
| Full access | `--allow-all-tools` | also run any command |

Copilot cannot ask for permission here, so it refuses anything else and says so.

# Qwen Code

Qwen's command-line coding agent. Adds Qwen Code to the agent picker; it works in your project folder.

Needs `qwen` installed and on your PATH:

```sh
npm install -g @qwen-code/qwen-code
```

It needs Node.js 22 or later. To sign in or set a key, run `qwen` in a terminal and type `/auth`.

Then choose **Qwen Code** in the composer's agent picker. Each turn runs:

```sh
qwen --prompt={prompt}
```

| In the composer | Swarm adds | Qwen Code can |
|---|---|---|
| Plan only | `--approval-mode plan` | read files |
| Edit files | `--approval-mode auto-edit` | also change files |
| Full access | `--yolo` | also run any command |

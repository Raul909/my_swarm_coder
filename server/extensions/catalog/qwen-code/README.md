# Qwen Code

Qwen's command-line coding agent. Adds Qwen Code to the agent picker; it works in your project folder.

Needs `qwen` installed and on your PATH:

```sh
npm install -g @qwen-code/qwen-code
```

Then choose **Qwen Code** in the composer's agent picker. Each turn runs:

```sh
qwen --yolo --prompt {prompt}
```

Sign in or set a key the first time by running qwen in a terminal. --yolo lets it edit files without asking.

# Aider

AI pair programming in your terminal. Adds Aider to the agent picker; it edits files in your project folder and commits its changes with git.

Needs `aider` installed and on your PATH:

```sh
python -m pip install aider-install && aider-install
```

Then choose **Aider** in the composer's agent picker. Each turn runs:

```sh
aider --no-pretty --no-stream --message {prompt}
```

Aider uses its own model keys (for example OPENAI_API_KEY or ANTHROPIC_API_KEY in your environment).

This entry does not pass `--yes-always`, so Aider never answers its own questions (run a command, add a file) on your behalf. If you want that, add Aider yourself as a custom agent with the arguments `--yes-always --message {prompt}`: it is then your choice, made in the open.

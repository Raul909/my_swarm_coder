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

Aider asks before it runs a command or adds a file, and cannot ask here. When the conversation is set to **Edit files** or **Full access**, Swarm adds `--yes-always`, so the answer is yes. In **Plan only** it is not added.

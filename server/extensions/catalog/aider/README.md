# Aider

AI pair programming in your terminal. Adds Aider to the agent picker; it edits files in your project folder and commits its changes with git.

Needs `aider` installed and on your PATH:

```sh
python -m pip install aider-install && aider-install
```

Then choose **Aider** in the composer's agent picker. Each turn runs:

```sh
aider --yes-always --no-pretty --no-stream --message {prompt}
```

Aider uses its own model keys (for example OPENAI_API_KEY or ANTHROPIC_API_KEY in your environment).

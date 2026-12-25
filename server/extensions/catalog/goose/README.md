# Goose

An open-source, on-machine AI agent from Block. Adds Goose to the agent picker; it runs one task per turn in your project folder.

Needs `goose` installed and on your PATH:

```sh
brew install block-goose-cli
```

Then choose **Goose** in the composer's agent picker. Each turn runs:

```sh
goose run --text={prompt}
```

Choose a model provider first by running `goose configure` in a terminal.

Goose edits files and runs commands without asking, also when the conversation is set to **Plan only**: `goose run` has no read-only mode.

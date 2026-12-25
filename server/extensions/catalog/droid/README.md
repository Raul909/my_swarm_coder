# Factory Droid

Adds [Droid](https://factory.com), Factory's coding agent, to the agent picker.

1. Install the program: `npm install -g droid`
2. Sign in: run `droid` in a terminal and type `/login`
3. Pick **Droid** in the composer and send a message.

Swarm runs, in your project folder:

```
droid exec -- "…your message…"
```

| In the composer | Swarm adds | Droid can |
|---|---|---|
| Plan only | nothing | read files and run commands that only read |
| Edit files | `--auto low` | also change files |
| Full access | `--auto high` | also install packages, run code and push to Git |

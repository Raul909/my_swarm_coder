# my_swarm_coder — Claude Code

Part of the unified agent environment under `/Users/viveksharma/Documents/GitHub/`.
**All development happens in this folder and nowhere else.**

Shared brain: [../HEADROOM.md](file:///Users/viveksharma/Documents/GitHub/HEADROOM.md) — read it for the project
registry, **Deployment Doctrine**, and **Behavioral Doctrine**.

## Your lane

**Architect/Systems.** Architecture, scaffolding, code, CI wiring. **Antigravity owns
deployments** — check the Deployment Doctrine before shipping anything.

## Critical Rules

1. Read a file before editing it.
2. Absolute paths, or verify `pwd`. **One repo per session.**
3. No browsing `node_modules/` for docs.
4. **Smallest diff that solves the stated problem.** Fix only what was named; report
   anything else you notice instead of fixing it.
5. Two failed attempts at the same thing = stop, state your hypothesis, ask.
6. Never drop or recreate a database as a side effect.

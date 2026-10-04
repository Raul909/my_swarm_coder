# Recovering a clone from before 10 Aug 2026

Part of [Swarm IDE](../README.md).

`node_modules` had been committed early in this repo's life, leaving ~137MB of ONNX models
and dylibs in every clone forever. Purging it meant rewriting all 67 commits, so every SHA
changed and older clones have a history with no common ancestor. **`git clone` fresh, or
run one command:**

```bash
git fetch origin && git show origin/main:scripts/resync.sh | bash
# already on the new history? then just: npm run resync
```

That uses the clone's own git credentials, so it works on a private repo — a
`raw.githubusercontent.com` URL does not, it 404s without a token.

It parks anything local on a `backup/pre-rewrite-*` branch (and stashes uncommitted
edits), re-points you at the rewritten history, and prunes. On a clone with no local work
that is **113M → 708K**, automatic.

<details>
<summary>What <code>git pull</code> does instead, measured</summary>

| Your config | What happens |
|---|---|
| default | Fails safely: *"Need to specify how to reconcile divergent branches"*. Nothing broken, nothing explained. |
| `pull.ff=only` | Fails safely: *"Not possible to fast-forward, aborting"*. |
| `pull.rebase=true` | **Bad.** Replays all 67 old commits onto the new history, conflicts on the second, strands you mid-rebase. |

This cannot be made to fast-forward. For that, the old commits would have to be ancestors
of the new tip — which means putting `node_modules` back and undoing the entire point.
The two goals are mutually exclusive, so the aim is a safe one-command recovery instead.

The script decides whether it can delete your backup branch by **content**, not by a
guess: if the old tip's tree is byte-identical to the new tip's, nothing can be lost.
Otherwise it keeps the branch and lists exactly which commits are yours versus which are
rewrite artifacts.
</details>

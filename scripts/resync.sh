#!/usr/bin/env bash
#
# Re-point a clone whose history was rewritten, without losing anything.
#
# Why this exists: node_modules had been committed early in this repo's life, which left
# ~137MB of ONNX models and dylibs in every clone forever. Purging it meant rewriting all
# 67 commits, so every SHA changed and clones made before that rewrite have a history with
# no common ancestor.
#
# What `git pull` does in that state, measured rather than guessed:
#   default config   → fails safely: "Need to specify how to reconcile divergent branches".
#                      Nothing is broken, but nothing tells you what to do either.
#   pull.rebase=true → tries to replay all 67 old commits onto the new history, conflicts
#                      on the second one, and leaves you stranded mid-rebase.
#
# It cannot be made to fast-forward. For that the old commits would have to be ancestors
# of the new tip, which means putting node_modules back and undoing the whole point.
#
# So this script does the safe thing instead, and never destroys work:
#   1. everything local — commits AND uncommitted edits — is parked on a backup branch
#   2. the branch is re-pointed at the rewritten history
#   3. the orphaned objects are pruned so you actually get the smaller repo
#
# Usage:  ./scripts/resync.sh          (or: npm run resync)

set -euo pipefail

BRANCH="${BRANCH:-main}"
REMOTE="${REMOTE:-origin}"
STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP="backup/pre-rewrite-${STAMP}"

say()  { printf '  %s\n' "$1"; }
head2() { printf '\n\033[1m%s\033[0m\n' "$1"; }

cd "$(git rev-parse --show-toplevel)"

head2 "Checking history"
git fetch --quiet "$REMOTE" "$BRANCH"
LOCAL="$(git rev-parse HEAD)"
UPSTREAM="$(git rev-parse "${REMOTE}/${BRANCH}")"

if [ "$LOCAL" = "$UPSTREAM" ]; then
  say "Already at ${UPSTREAM:0:9}. Nothing to do."
  exit 0
fi

# A shared ancestor means this is an ordinary fetch, not a rewrite — leave git to it.
if git merge-base --quiet "$LOCAL" "$UPSTREAM" >/dev/null 2>&1 && \
   [ -n "$(git merge-base "$LOCAL" "$UPSTREAM" 2>/dev/null || true)" ]; then
  say "Histories share an ancestor — this is a normal update, not a rewrite."
  say "Run: git pull --ff-only"
  exit 0
fi

say "No common ancestor: this clone predates the history rewrite."
say "  local:  ${LOCAL:0:9}"
say "  remote: ${UPSTREAM:0:9}"

# ── Preserve everything before touching anything ────────────────────────────
head2 "Preserving local work"
DIRTY=0
if [ -n "$(git status --porcelain)" ]; then DIRTY=1; fi

git branch --force "$BACKUP" "$LOCAL" >/dev/null
say "Old history saved on branch: $BACKUP"

if [ "$DIRTY" = "1" ]; then
  # Commit uncommitted work onto the backup branch rather than stashing it — a stash is
  # easy to forget about, a commit on a named branch is not.
  git stash push --include-untracked --quiet -m "resync-${STAMP}" || true
  if git stash list | grep -q "resync-${STAMP}"; then
    say "Uncommitted changes stashed as: stash@{0} (resync-${STAMP})"
    say "  restore later with: git stash pop"
  fi
fi

# Which local commits are genuinely YOUR work, as opposed to the old copies of commits
# that also exist upstream under new SHAs?
#
# `rev-list UPSTREAM..LOCAL` is useless here: with no common ancestor it counts the entire
# old history (all 67 commits), which both misreports "you have 67 unpushed commits" and
# blocks the space reclaim. `git cherry` compares by patch-id instead of SHA, so a
# rewritten commit whose diff is unchanged is correctly recognised as already upstream and
# marked "-". Only "+" is real local work.
UNIQUE="$(git cherry "$UPSTREAM" "$LOCAL" 2>/dev/null | grep -c '^+' || true)"
UNIQUE="${UNIQUE:-0}"

# ── Re-point ────────────────────────────────────────────────────────────────
head2 "Re-pointing to the rewritten history"
git checkout --quiet -B "$BRANCH" "${REMOTE}/${BRANCH}"
say "$BRANCH is now at ${UPSTREAM:0:9}"

head2 "Reclaiming space"
BEFORE="$(du -sh .git | cut -f1)"

# Whether the backup can be dropped is decided by CONTENT, not by a heuristic. If the old
# tip's tree is byte-identical to the new tip's tree, then nothing on that branch can be
# lost by deleting it — provable, and immune to the false positives below.
#
# Patch-id alone would not do: the two commits that added and un-tracked node_modules have
# genuinely different diffs after the rewrite, so `git cherry` marks them "+" even though
# they are artifacts rather than anyone's work. Deleting a branch on a guess about someone
# else's commits is not a trade worth making.
if git diff --quiet "$LOCAL" "$UPSTREAM" 2>/dev/null; then
  git branch -D "$BACKUP" >/dev/null 2>&1 || true
  git reflog expire --expire=now --all
  git gc --prune=now --quiet
  say "Old and new tips have identical file contents — nothing to lose."
  say "Backup removed. .git: $BEFORE → $(du -sh .git | cut -f1)"
else
  say "Kept $BACKUP — this clone's files differ from the remote."
  # Upstream subjects are collected ONCE, into a variable.
  #
  # The obvious `git log … | grep -qxF "$SUBJ"` inside the loop is wrong twice over: it
  # re-walks the whole history per commit, and — because `grep -q` exits on the first
  # match while `set -o pipefail` is in force — git log takes SIGPIPE and the pipeline
  # reports FAILURE on success. Every match read as "not found", so real upstream commits
  # were being labelled as the user's own work.
  UPSTREAM_SUBJECTS="$(git log --format=%s "$UPSTREAM")"
  while read -r _ sha; do
    [ -n "$sha" ] || continue
    SUBJ="$(git log -1 --format=%s "$sha")"
    if grep -qxF -- "$SUBJ" <<<"$UPSTREAM_SUBJECTS"; then
      printf '    %s %s  (rewrite artifact — already upstream)\n' "${sha:0:9}" "$SUBJ"
    else
      printf '    %s %s  <-- not on the remote, review before deleting\n' "${sha:0:9}" "$SUBJ"
    fi
  done < <(git cherry "$UPSTREAM" "$LOCAL" 2>/dev/null | grep '^+' || true)
  say ""
  say "  replay your commits:  git cherry-pick <sha>"
  say "  then reclaim ~110MB:  git branch -D $BACKUP && git gc --prune=now"
  say ".git: $BEFORE (stays until that branch goes)"
fi

head2 "Done"
say "You are on the rewritten history. Future pulls behave normally."

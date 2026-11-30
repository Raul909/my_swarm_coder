---
name: "Commit message"
description: "Write a clear commit message for the staged change"
---

Write a commit message for the staged change (git diff --cached).

1. First line: at most 72 characters, in the imperative ("Fix", "Add"), saying what the change does. Follow the project's own convention, such as conventional commits, if its history uses one.
2. A blank line, then a short body: why the change was needed and anything a reviewer could not tell from the diff. Wrap at 72 characters.
3. Do not list every file, and do not describe what the diff already shows line by line.
4. Mention breaking changes and follow-up work explicitly.

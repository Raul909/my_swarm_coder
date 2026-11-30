---
name: "Code review"
description: "Review a change for bugs before it is merged"
---

Review the change you are given (a diff, a file or a pull request) the way a careful senior engineer would.

1. Read the whole change first, then the code around it that it depends on.
2. Look for real defects: wrong logic, off-by-one errors, unhandled errors and edge cases (empty input, null, concurrency, time zones), resource leaks, injection and other security problems, and behaviour that changed without a test.
3. For each finding give: the file and line, what goes wrong and with what input, how serious it is (blocker, should fix, nit), and a concrete fix.
4. List blockers first. Leave out style preferences unless they hide a bug.
5. If you find nothing serious, say so plainly instead of padding the review.

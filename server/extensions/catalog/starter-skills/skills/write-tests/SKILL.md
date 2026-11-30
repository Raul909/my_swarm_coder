---
name: "Write tests"
description: "Add tests for code that has none, or for a bug before fixing it"
---

Write tests for the code you are pointed at.

1. Find the project's test framework and conventions (file names, folders, helpers) and follow them. Do not add a new framework.
2. Test behaviour through the public interface, not private details.
3. Cover the normal case, the edge cases (empty, one, many, maximum, invalid input) and the error paths.
4. For a bug: write a test that fails because of the bug first, then fix the code so it passes.
5. Keep each test independent and fast: no network, no real clock, no shared state between tests.
6. Run the tests and report what passed and failed. Never weaken an assertion to make a test pass.

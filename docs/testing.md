# Testing

Part of [Swarm IDE](../README.md). What each check proves, and the numbers it measured.

```bash
npm run ci                 # what CI runs: lint, types, npm test, every check below and both browser
                           # checks, in an empty home folder, so no real key or login is used
npm test                   # the tests in test/: one for each bug that was fixed, and whole turns with a
                           # stand-in model and agent, on the server, the computer's page and the phone's
npm run check              # everything below except the browser checks: 405 checks + the version check
npm run settings:check     # clamping, precedence, presets, and that settings reach code (43)
npm run prefs:check        # theme and editor preferences: schema checks, partial updates (8)
npm run files:check        # explorer: any depth, hidden/generated flags, path checks,
                           # folder totals and name search                              (24)
npm run ext:check          # extensions: catalog, install/disable/uninstall, what they add,
                           # manifest checks, VS Code theme conversion, .vsix           (40)
npm run mac:check          # QoS reaches E-cores, containment enforced, sampler cost   (9)
npm run governor:check     # machine pressure: no flapping around a limit, presets     (15)
npm run routing:check      # breaker, lockout, scoring, strategies, TTFT budget       (38)
npm run task:check         # which model a question needs, by its words and its size  (22)
npm run moa:check          # Multi-agent: order, failures, corrections, stopping      (28)
npm run hub:check          # what each coding agent is started with, and its output;
                           # skills and tools                                         (25)
npm run compression:check  # compression safety first, ratios second                  (23)
npm run ollama:check       # eviction, fit checks, debounce, unreachable Ollama       (20)
npm run vector:check       # ranking matches the reference + layout benchmark         (22)
npm run sse:check          # no event lost or reordered + syscall reduction           (14)
npm run pool:check         # DNS cache contract, async callback, one shared agent     (16)
npm run workbench:check    # keys, routing scopes, streaming usage, ledger, accounts,
                           # guard, terminals, Claude sessions and account switching    (58)
npm run version:check      # package.json, the lockfile and both apps agree on the version
npm run ui:check           # drives the workbench in a browser (needs `npx playwright install chromium`)
npm run mobile:check       # drives the phone page as a phone does: sign-in, both send modes, every tab
```

The browser tests in `test/ui/` and the two browser checks need a browser: without one they
are skipped, not failed. See `CHROMIUM_PATH` in [development](development.md#tests).

The desktop app has two end-to-end tests of its own: one drives every view of the app from
source, the other checks a build the way a user gets it (from the `.dmg`, or through the
Windows installer). Both also turn phone access on and look at it from a phone's side. See
[desktop/README.md](../desktop/README.md#test).

The phone app has unit and widget tests (`cd mobile && flutter test`) and an end-to-end
test that pairs, signs in and dispatches against a real server on a device; CI runs it on
an Android emulator. See [mobile/README.md](../mobile/README.md#develop).

`mac:check` and `vector:check` run against the real machine and exit non-zero on failure,
so a regression like the one that once made every wrapped subprocess exit 64 is caught
before it ships. The rest are pure logic — no network, no keys, no running Ollama.

Measured on this M5:

| | Before | After |
|---|---|---|
| Governor overhead (idle) | 60 forks/min | **~4.8 forks/min** |
| RAG search, 6000 × 384d | 428ms / 200q, 17.6MB | **227ms, 8.8MB** (1.89×) |
| Query embeds per request | 3 × 3.2ms, serial | **1** (repeats 0.01ms) |
| SSE writes, 2000 tokens | 2002 | **253** (7.9× fewer) |
| Stalled fast provider | 9s before failover | **4s** (scaled to its own EWMA) |
| Cold provider handshake | paid on first request | **pre-warmed at boot** (45–75ms) |
| Socket pools | 2 (chat + MoA, unshared) | **1** |
| Runaway generated code | reached 4GB, climbing | **killed at 1536MB** |
| Repeated-context prompt | — | **48% smaller** (85% stacked) |

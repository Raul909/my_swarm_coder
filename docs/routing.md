# Routing and prompt compression

Part of [Swarm IDE](../README.md). How a request picks its provider, model and key, what happens when one fails, and how prompts are made smaller without changing code.

## Routing

Modelled on [OmniRoute](https://github.com/diegosouzapw/OmniRoute), scaled to this
codebase. Providers are scored live across 12 weighted factors — circuit state, health,
rolling success rate, latency EWMA, model availability, key-pool headroom, daily quota,
rate-limit headroom, role match, cost tier, runtime fit and last-known-good stickiness.

Gates are kept separate from scores. A provider with no keys, an open circuit, every
model locked out, or local generation suspended by the governor is **excluded**, not
merely ranked low — otherwise it can still win by being the least-bad option.

### Strategies

| Strategy | Picks |
|----------|-------|
| `auto` (default) | Highest composite score |
| `priority` | First eligible provider in `ROUTING_PRIORITY` order |
| `round-robin` | Cycles the eligible pool |
| `cost` | Cheapest eligible tier, score as tiebreak |
| `latency` | Lowest observed latency (EWMA over real traffic) |
| `lkgp` | Sticks to the last-known-good path for this task type |
| `free-first` | Best-scoring provider with no marginal cost |
| `local-first` | Ollama when the machine can take it |

OmniRoute's `fusion`, `pipeline` and `context-relay` strategies are **not** implemented —
they need a judge model and a cross-target session store this app doesn't have.

### Three-layer resilience

| Layer | Isolates | Behaviour |
|-------|----------|-----------|
| Circuit breaker | A whole provider | Opens after 4 failures/120s, or instantly on 401/403. Tiered recovery (60s subprocess · 30s API key · 15s local), half-open admits one trial |
| Model lockout | One `provider:model` pair | 404/400 → 30m · 429 → 60s (`Retry-After` wins) · 5xx → 15s. Exponential backoff with jitter, decays on success |
| Account cooldown | One key in a pool | Existing multi-account rotation |

The middle layer is the one that matters most in practice: a 404 on `kimi-k3` used to
mark the entire Moonshot account degraded even though `moonshot-v1-32k` on the same key
worked fine.

### Cost

`server/routing/catalog.js` carries an **ordinal cost tier**, not $/token. Nearly
everything here is a free tier, NIM credits or a Claude subscription, so quoting dollar
figures would be inventing precision — and a wrong price silently steers every
cost-optimized decision. Supply real numbers with `ROUTING_PRICES` if you have them.
Flat-rate providers read as free to the `cost` strategy while staying quota-managed.

## Multi-agent

**Multi-agent** answers one message with several models (`server/moa/`):

1. **Plan.** A model splits the request into parts and says which part needs which. A
   request with one part goes to one agent, and its text is the answer. At the same time
   the project's code and earlier results are searched for what is relevant.
2. **Work.** Coding, research, math, writing and lead-list agents do the parts, side by side
   where they can. Each agent gets the request, the plan, the code that was found, the
   conversation, the chosen skills, and the results of the parts it depends on. Each part is
   routed on its own, as above; when a model fails half-way, another starts that part again.
3. **Review.** A model checks the results. A rejected part goes back once, with what was
   wrong. **Fast** skips this step.
4. **Answer.** A model writes what holds the parts together and marks where each part goes.
   Swarm puts the agents' own text there, so code reaches the answer as it was written.

A part that fails does not end the run: the parts that work are still answered, and the
answer says what is missing. Stop keeps what is finished. The conversation keeps a record
of every run: who did what, with which model, how long it took and what the review said.

## Prompt Compression

Only engines that cannot change meaning, because this app sends code:

| Engine | Does | Applies to |
|--------|------|-----------|
| `lite` | Trailing whitespace, blank-line runs, base64/data-URI blobs. **Never** touches indentation | Everything |
| `dedup` | Repeated code blocks become a back-reference to the first copy | History only |
| `rtk` | Middle-elides oversized blocks, keeping head and tail | Old history only |

Modes: `off` · `lite` · `balanced` (default) · `aggressive`. The system prompt, the RAG
block and the turn you just typed are never compressed. Measured 48% on a
two-repeat conversation, 85% stacked.

Deliberately **not** implemented: LLMLingua-2 semantic pruning, caveman prose rewriting
and context-as-image. Those trade fidelity for tokens, and a rewrite that drops a
decorator costs more than the tokens it saves.

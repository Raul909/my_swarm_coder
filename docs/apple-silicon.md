# Apple Silicon

Part of [Swarm IDE](../README.md). How the server lives with a 16 GB unified-memory Mac: the runtime governor, local models, and the resource budget you control.

## Apple Silicon Optimization

Everything here was measured on the target machine. The point of this section is that the
optimization is *checkable*, not asserted:

```bash
npm run mac:check
```

```
PASS  taskpolicy clamps accepted — utility / background / maintenance all exec cleanly
PASS  background QoS reaches the efficiency cluster — default 1338ms vs background 5817ms (4.35× slower)
PASS  memory telemetry sampled — 82% free · 8.6GB available · 373MB swap · pressure=normal
PASS  concurrency budget derived — remote=10 local=1 background=3 (power=ac, load=idle)
PASS  sampler stays cheap — 19 forks / 12 ticks = 1.58 per tick → ~4.8/min idle
PASS  wrapped subprocess executes (node) — stdout 42
PASS  kernel containment available — 1536MB ceiling, jetsam band 3, kill on exhaustion
PASS  runaway process is killed at the ceiling — Killed by the kernel memory limit (1536MB)
```

### What makes this machine different, and what follows from it

| Hardware fact (this M5) | What the app does about it |
|---|---|
| **Unified memory** — CPU, GPU and ANE share one 16GB pool | Local model residency is enforced, not advised. There is no separate VRAM to absorb a mistake |
| **4 P-cores + 6 E-cores**, scheduled by QoS class | Helper processes are clamped to the E-cluster; indexing inside the server is capped by thread count; the request you are watching stays on P-cores |
| **16MB L2** on the performance cluster, **128-byte** cache lines | The vector index is one contiguous `Float32Array` (8.8MB) so it fits in L2 and every line carries 32 useful values |
| **16KB pages**, compressor before swap | Pressure is read from the kernel's own counters, and the compressor is watched rather than `os.freemem()` |
| Jetsam kills by priority band under pressure | Helpers sit *below* the server, so the kernel sacrifices a sandbox rather than your stream |

### Reading your code follows the preset

Indexing a folder runs the embedding model inside the server, where QoS clamps cannot
reach, and ONNX Runtime defaults to one thread per physical core. `onnxruntime-node` 1.14
also ignores every session option when the model is handed over as a buffer, which is how
transformers.js loads it, so a thread limit set the obvious way does nothing. Swarm writes
the model to the data folder once and loads it from there, capped at the preset's
background budget. Measured embedding 300 code chunks on an M5 (4P + 6E):

| Preset | Threads | Cores busy | Time |
|---|---|---|---|
| Battery saver | 1 | 1.0 | 23.7 s |
| Balanced | 3 | 2.9 | 10.4 s |
| Performance | 5 | 4.7 | 11.4 s |

Before, every preset used about 4.7 cores.

### Pressure states do not flap

Memory and CPU readings wander a point or two either side of a threshold. Without a
margin the governor flipped between states every 5-20 seconds (seen with Battery saver's
30% free-memory line), switching local models and background work on and off each time.
Getting worse still applies at once; getting better has to clear the threshold by 5
points of free memory, or fall below 85% of the CPU threshold, and the state has to have
held for 20 seconds. `npm run governor:check` replays that wobble.

### QoS is real, not decorative

Background work is clamped with `taskpolicy -c background -b -t 1`, which relocates it to
the efficiency cluster — a measured **4.35× slowdown** on a pure-CPU loop, which is the
*proof* it left the P-cores. A startup probe execs every clamp before the app relies on
it; if any is rejected, wrapping is disabled and commands run bare. Userland cannot raise
QoS, so the `interactive` level honestly wraps nothing rather than pretending to boost.

### Kernel-enforced containment

QoS decides *where* work runs; containment decides how much damage it can do. Model-written
code used to run with no ceiling — measured, an allocation loop reached **4GB** and was
still climbing.

| Workload | Memory ceiling | Jetsam band | On exhaustion |
|---|---|---|---|
| Generated code (`/api/execute`) | 1536MB | 3 | killed |
| Background indexing | 1024MB | 1 | killed |
| Swarm interns | 3072MB | 5 | killed |
| **The server itself** | uncapped, P-cores | default | — |

Ceilings scale down with available memory. Lower jetsam bands die first, so under real
pressure macOS kills a code sandbox before it touches the process serving your request.

### The governor doesn't heat the machine itself

It used to fork five processes every 5s — 60/minute, forever, on battery, with nobody
using the app. Now the hot path is a single `sysctl` carrying free %, kernel pressure
level, swap and compressor state; `vm_stat`, thermal and power-source probes are staged
across ticks; and the cadence backs off from 5s to 20s when no requests are in flight.
**~4.8 forks/minute idle.** It reports its own measured cost at `/api/runtime`.

### A heat signal that works on ARM

`pmset -g therm` almost never reports `CPU_Speed_Limit` on Apple Silicon, so the thermal
gate read `nominal` no matter how hot the package got. Sustained CPU saturation from
`os.loadavg()` (free, no fork) is the signal that actually tracks it, and it drives
local-vs-remote routing, the concurrency budget and the QoS clamps.

| Machine state | Effect |
|---------------|--------|
| Memory pressure critical | Local models **evicted**, generation suspended, background stopped |
| SoC saturated | Generation routed to a hosted provider, background clamped to `maintenance` |
| On battery | Background concurrency reduced |
| Healthy | Foreground work keeps full P-core priority |

### Things I measured and chose *not* to ship

Every one of these was implemented or benchmarked first, then rejected on the number.
Kept here so nobody re-litigates them from intuition:

| Change | Measurement | Verdict |
|---|---|---|
| Raise `UV_THREADPOOL_SIZE` from 4 | 600 parallel reads × 5: **4→53ms, 6→58ms, 8→65ms, 10→67ms**. Separately, DNS under fs contention: 2ms → 3.5–8ms, and raising the pool did not reliably help | Rejected — but the *reason* was wrong the first time. These are page-cached reads, so the work is memcpy, not IO; extra threads only add contention. The genuine issue underneath (DNS sharing the pool) was fixed properly with a DNS cache instead |
| `--max-semi-space-size=32/64` | Re-measured with allocations that **survive** across async ticks and GC instrumentation: **0.7ms total GC, 5 scavenges, 0 major collections** | Rejected — the first benchmark was a tight loop of immediately-dead strings, which proved nothing. The honest version still shows no headroom to win |
| Index-scan SSE parsing instead of `split('\n')` | 20,000 tokens: 6.2ms → 5.3ms (**1.17×**) | Rejected — 0.0003ms/token, against real buffer-management complexity in a stream parser |
| Async/batched chat persistence | Sync whole-file read+write per `appendMessage`: **0.10ms at 18KB, 0.17ms at 145KB** | Rejected — I expected this to be a major event-loop stall. APFS and the page cache absorb it; ~0.7ms per request does not justify restructuring persistence |
| QoS-clamp the server process | — | Rejected — it streams what you are watching |

## Local Inference (the unlimited-token fallback)

Local models are what keep the IDE working when every cloud key is spent, so they have to
actually run well on 16GB rather than merely exist.

Ollama's defaults fight that: **`OLLAMA_MAX_LOADED_MODELS` defaults to 3**, and every
`OLLAMA_NUM_PARALLEL` slot carries its own KV cache. Three resident models plus caches
does not fit alongside the OS, a browser and Node — what happens instead is sustained
compressor churn and swap.

```bash
curl -s localhost:3000/api/ollama/residency   # what's resident + the command to fix it
curl -sX POST localhost:3000/api/ollama/evict # force an eviction pass
```

The governor **evicts for real** via `keep_alive: 0`, driven by the pressure transition
rather than a poll, so memory is freed as the machine tips rather than after it starts
swapping. It also refuses to load a model that will not fit — checked against real
on-disk size, because a `7b` tag says nothing about quantization and q4 vs f16 is several
gigabytes. If nothing fits, local is skipped and the fallback chain finds a hosted
provider.

## Resource Settings

Everything below is adjustable from the **⚙ Resource Settings** panel in the top bar, or
over the API. This is the answer to "how much of my Mac may this have".

```bash
curl -s localhost:3000/api/settings | jq '.preset, .machine'
curl -sX POST localhost:3000/api/settings/preset -d '{"preset":"battery-saver"}' -H 'content-type: application/json'
curl -sX PUT localhost:3000/api/settings -d '{"cpu.maxLocalConcurrency":0}' -H 'content-type: application/json'
```

| Group | Controls |
|---|---|
| **Memory** | Node heap cap · generated-code ceiling · indexing ceiling · swarm-intern ceiling · memory reserved for local models · max indexed chunks |
| **CPU & workers** | Concurrent cloud requests · concurrent local generations · background workers · background QoS level · throttle on battery |
| **Pressure & heat** | Elevated/critical memory thresholds · SoC saturation point · governor cadence (active and idle) |
| **Local models** | Evict under pressure · max resident models |
| **Network** | Stream batching window · DNS cache lifetime · health probe interval |
| **Context** | Compression mode · routing strategy |

Three properties make this trustworthy rather than decorative:

- **Defaults come from your machine.** The heap cap, memory ceilings, worker count and
  resident-model count are all derived from total memory and the real P/E core split —
  not from constants tuned on someone else's hardware.
- **Values are clamped to what the machine can honour.** Asking for a 64GB heap on a 16GB
  Mac clamps to what fits and the UI tells you it did, rather than accepting the number
  and quietly ignoring it.
- **Nothing is stored that nothing reads.** Every setting names its consuming module, and
  the test suite asserts *behaviour* — that changing the exec ceiling changes the actual
  `taskpolicy -m` argument, that pressure thresholds change how a state classifies, and
  so on. The three settings that genuinely need a restart (V8 fixes the heap at process
  start) are badged **restart** instead of pretending to apply.

Precedence is **user setting → environment variable → machine default**, and the panel
badges which one each value came from.

# Benchmark methodology

Run `pnpm bench` for individual capture, replay and delivery timings. The suite includes 100 and 10,000 records with 1, 4 and 16 virtual windows, plus eight handles in one window. The payload tests verify that 32 synchronous writes produce one Range Commit and one notification per handle. They use `v8.serialize` on messages from virtual windows and exclude Electron framing.

## Paired comparisons

Build both revisions with their own frozen lockfiles. Keep each `dist` next to its dependencies. From the candidate checkout, run the following on an otherwise idle machine.

```bash
pnpm build
node benchmarks/compare.mjs /path/to/baseline/dist
```

[compare.mjs](compare.mjs) launches five pairs of fresh Node processes sequentially, alternating which build runs first. Within a pair, [sample.mjs](sample.mjs) uses the same shuffled scenario order. The seeds are 20261212 through 20261216. Each process first runs 20,000 partial and 20,000 draft writes through one window. Each delivery scenario then warms up for 2,000 iterations and each Main-only scenario for 10,000. Each records 2,000 more iterations.

Each column reports the median of five process-level P50, P95 and P99 values in microseconds. The delta and range use the five paired P50 differences (candidate minus baseline). A negative delta means lower latency. The difference between the two medians can differ from the median of paired differences. A range spanning zero indicates that the direction varied or a pair tied.

Scenario labels give the number of records (`r`), virtual windows (`w`), stores (`s`), handles per store per window (`h`) and synchronous writes per sample (`x`).

| Scenario | Operation |
|---|---|
| `partial`, `draft` | Update the first store's top-level counter. The records array stays unchanged. |
| `capture`, `wide` | Measure Main alone. Both increment a draft counter. The first has two root fields, the second has 100. |
| `deep` | Increment the last record's nested value in a 10,000-element array. |
| `batch` | Update the same counter 32 times before the microtask flush. Timing covers the whole batch. |
| `shared` | Deliver one partial update to eight handles in one window. |

All clients are ready before timing starts. Delivery timing includes the write, microtask flush and verification of revision, value and exactly one notification for every subscribed handle of the changed store. A missed update fails the run. If the baseline supports only one subscription per store per window, pass `--single-client-baseline` to skip only the baseline's shared case. The candidate must still pass.

## Electron IPC

### Two-window delivery

Run the [two-window workload](electron/main.mjs) on the built package with
default microtask batching and with a 16 ms interval.

```bash
pnpm bench:electron
pnpm bench:electron --batched
```

On headless Linux, prefix these commands with `xvfb-run -a`. Xvfb provides
a display. The default command still needs a working Chromium sandbox.
The disposable Linux test environment used for the recorded results ran
`xvfb-run -a pnpm bench:electron --no-sandbox`, as in the E2E launcher.
Keep that flag confined to trusted local fixtures in isolated test environments.

For repeated runs after building, use `pnpm exec electron benchmarks/electron/main.mjs`
with the same flags. Alternate which configuration runs first between pairs
of fresh processes. Keep the machine idle and record its environment.

Both hidden windows have background throttling disabled. They subscribe to
one store with a 64 KiB ASCII string and 10,000 records through the E2E
Preload bridge. There is no React tree. Each round rotates the starting
scenario. The fixture warms up for 24 rounds and records 120 more.

| Scenario | Operation per sample | Action calls | Revisions |
| --- | --- | ---: | ---: |
| `increment` | Increment a top-level counter | 1 | 1 |
| `append` | Append 16 ASCII characters to the growing string | 1 | 1 |
| `deep` | Increment the last record's value in a draft | 1 | 1 |
| `calls` | Issue 32 independent increments concurrently | 32 | 32 |
| `loop` | Perform 32 synchronous increments in one handler | 1 | 32 |
| `add` | Add 32 in a single write | 1 | 1 |

The final JSON line reports one initial subscription-to-ready observation
per window in `readyMs`. For each scenario it gives the range of commit
messages per window and the nearest-rank P50, P95 and P99 in milliseconds.
All four timings start together on the initiating window's clock.

| Field | End of measurement |
| --- | --- |
| `resultMs` | The last action reply reaches the local transport, before the visibility check. |
| `localMs` | A local subscriber reads the expected revision and values. This can precede the reply. |
| `settledMs` | All action promises resolve. |
| `peerAckMs` | A confirmation arrives from the other window after its subscriber checks the update. This includes the return trip over a benchmark-only BroadcastChannel. |

Every sample waits for both windows before advancing. Timing excludes
paint. The benchmark checks the number of results, revision and changed
values per sample, then checks the complete text, every record and total
handler executions at the end. Extra snapshots, recovery, unexpected
message counts or a missing confirmation fail the run. `pnpm test:e2e`
runs both modes with `--smoke` (one warm-up and two measured rounds).
CI checks correctness without imposing machine-specific latency limits.
See the [Linux results](results/2026-12-13-electron.md) for the effect of
the batch interval and a separate comparison of string prefix checks.

### React action settlement

Build the fixtures and run the CJS application with two hidden BrowserWindows. On headless Linux use the following commands.

```bash
pnpm build
pnpm build:e2e-fixtures
MIREL_BENCH=1 xvfb-run -a pnpm exec electron --no-sandbox tests/e2e/fixture/main.cjs
```

The timer starts immediately before a renderer action and stops when the action resolves. The fixture verifies local visibility after each action and checks the other window's final revision separately. Timing excludes paint and the second window's catch-up time.

Record the revision, CPU, OS, Node and Electron versions with each run. See the [Linux comparison](results/2026-12-12-linux.md) for the Electron-first API. The [earlier Windows baseline](results/2026-07-14-windows.md) used different hardware and a different API.

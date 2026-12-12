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

Build the fixtures and run the CJS application with two hidden BrowserWindows. On headless Linux use the following commands.

```bash
pnpm build
pnpm build:e2e-fixtures
MIREL_BENCH=1 xvfb-run -a pnpm exec electron --no-sandbox tests/e2e/fixture/main.cjs
```

The timer starts immediately before a renderer action and stops when the action resolves. The fixture verifies local visibility after each action and checks the other window's final revision separately. Timing excludes paint and the second window's catch-up time.

Record the revision, CPU, OS, Node and Electron versions with each run. See the [Linux comparison](results/2026-12-12-linux.md) for the Electron-first API. The [earlier Windows baseline](results/2026-07-14-windows.md) used different hardware and a different API.

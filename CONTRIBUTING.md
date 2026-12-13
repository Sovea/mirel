# Contributing to Mirel

Thank you for your interest in contributing to Mirel!

## Before you start

Read [AGENTS.md](AGENTS.md) and the documents in [docs/](docs/) to understand Mirel's core architectural invariants, security boundaries, and current 0.1 scope boundaries.

## Local development

```bash
pnpm install
pnpm check       # lint + build + typecheck + docs + unit/property/React tests + exports/publint/attw
pnpm test:e2e    # real multi-window Electron CJS & ESM E2E tests
pnpm bench       # in-memory benchmarks and payload size metrics
pnpm bench:electron  # real two-window delivery and action timings
```

On headless Linux, run the Electron checks with Xvfb.

```bash
xvfb-run --auto-servernum pnpm test:e2e
xvfb-run --auto-servernum pnpm bench:electron
```

See the [benchmark procedure](benchmarks/README.md) for batching modes and timing definitions.

## Documentation examples

Start each fenced `ts` or `tsx` example in the README and guides with a
unique file path such as `// renderer/Counter.tsx`. The examples form one
TypeScript project, so relative imports can refer to another example.
Run `pnpm build` followed by `pnpm test:docs` to check the snippets against
the built public entry points. This check also runs in `pnpm check`.

## Pull request guidelines

1. Keep changes focused and well-tested.
2. Add unit, state-machine, property, or E2E tests for any behavior, protocol, validation, or public type change.
3. Never expose Mutative `Patch` types or package-private wire protocol types in public declarations.
4. Keep `README.md`, `docs/`, and `AGENTS.md` consistent with any public API or invariant change.
5. Run `pnpm check` (and `pnpm test:e2e` for Electron/protocol changes) before opening a PR.

# Share tasks between two Electron windows

![Adding a task in one window and completing it in the other](sync.gif)

## Run the example

Use Node.js 22.12 or later for the example's Electron tooling. From the
repository root, build the library before installing the example's local
package dependency.

```sh
pnpm install
pnpm build
cd examples/multi-window-react
pnpm install
pnpm start
```

## Try it

1. Type a task in Window A. The draft stays in A. Press Enter to add it to
   both windows. Both revision numbers advance by one.
2. Check the task in B. A shows the same completed task.
3. Click **Import task** in A, then **Cancel import** before three seconds
   pass. Only A shows the cancel button. No task is added.
4. Import again and let it finish. Both windows show **Review imported notes**.

Run `pnpm test` in this directory to exercise cancellation, retry and
synchronization in two real windows.

## Follow an update

- [Main](src/main.ts) owns the list and authorizes the two local pages.
  The import passes the action's signal to a timer and writes only on success.
- [Preload](src/preload.ts) exposes the bridge to each isolated window.
- [React](src/renderer.tsx) reads the list and revision locally. Each window
  owns its input and pending request. The store type comes from Main via
  `import type`.

See [actions and cancellation](../../docs/actions.md) for how cancellation
interacts with writes that already reached Main.

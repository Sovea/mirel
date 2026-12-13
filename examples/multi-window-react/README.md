# Sync a Canvas window and floating Inspector in Electron

![Adjusting lighting, exposure, and grid in the floating Inspector updates the Canvas window live.](sync.gif)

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

1. Switch the lighting preset (`Daylight`, `Mist`, `Dusk`), drag the **Exposure**
   slider, or toggle **Alignment grid** in the **Inspector** window. **Canvas**
   updates continuously and both revision badges stay in lockstep.
2. Type a new title in **Canvas**. The draft stays strictly local while you type
   and synchronizes to Main when you click **Apply**.
3. Click **Export snapshot** in **Inspector**, then click **Cancel export**
   before it finishes. Only **Inspector** shows the in-progress state, and Main
   aborts the pending action without changing shared state.
4. Click **Export snapshot** again and let it finish. **Canvas** displays the
   updated export count.

Run `pnpm test` in this directory to verify live sync, cancellation, and retry
across two real Electron windows.

## Follow an update

- [Main](src/main.ts) owns the shared studio state and authorizes the two local
  window URLs. `exportSnapshot` forwards `getActionContext().signal` to its
  async work and commits only on completion.
- [Preload](src/preload.ts) exposes the fixed Mirel bridge to each sandboxed
  window.
- [React](src/renderer.tsx) renders two distinct window roles (`#canvas` and
  `#inspector`) from the same typed store via `import type`.

See [actions and cancellation](../../docs/actions.md) for how cancellation
interacts with writes that already reached Main.

# Control access to shared state

Treat every value a window can read as visible to that window. A selector
only changes which updates a component observes. A subscription receives the
store's full snapshot. Keep private fields in Main or split them into stores
with separate permissions.

## Restrict requests in Main

Configure the default runtime before opening windows. The following policy
assumes the app serves its own page at exactly `app://desktop/index.html`.
Replace that URL with your own trusted page. The policy permits reads and
one counter action, along with lifecycle requests from that same page.

```ts
// main/access.ts
import { configureMain } from '@sovea/mirel/main'
import './counter'

export const runtime = configureMain({
  authorize({ url, store, type, action }) {
    if (url !== 'app://desktop/index.html' || store !== 'counter') return false
    return type !== 'ACTION' || action === 'increment'
  },
})
```

Main enforces the main-frame check before your policy. Use `webContents`
to restrict specific windows and check the full scoped store name for
document-specific permissions. An asynchronous policy can pass its
`signal` to the lookup. Allow legitimate cleanup requests such as
`UNSUBSCRIBE` and `CANCEL_ACTION`, which do not carry a handler name.

If access is revoked while a window is subscribed, use
`runtime.disconnect(webContents.id)` to end existing subscriptions and
cancel in-flight work. A new request will be evaluated by your policy.

## Validate business inputs

The bridge validates what can cross IPC. Main checks the request,
registered store, version, action name and [value types](serialization.md).
A serializable string can still be an invalid document ID or title. Check
application-specific constraints inside the action before changing state.
Keep error messages and error data safe for the caller to see.

Use the [fixed Preload bridge](getting-started.md#load-the-bridge). Keep
privileged Electron objects and channel names private. For vulnerability
reports, see [the security policy](../SECURITY.md).

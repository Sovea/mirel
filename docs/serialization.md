# SyncValue data model

Mirel uses Electron structured-clone semantics paired with a strict tree-shaped runtime and compile-time contract (`ValidSyncState`).

## Supported

- `undefined`, `null`, `boolean`, `string`, `number`, `bigint`
- plain objects (`Object.prototype` and `Object.create(null)`, normalized to standard plain objects on clone) with enumerable data properties and safe string keys
- dense arrays without custom properties
- `Map` with any `SyncPrimitive` key (including `null` and `undefined`) and `SyncValue` values
- `Set` with any `SyncPrimitive` member
- valid `Date` (`Number.isFinite(date.getTime())`)
- `RegExp` with `lastIndex === 0` (source and flags are preserved)
- `ArrayBuffer`, `DataView`, standard TypedArray values (including `Float16Array` when supported by the runtime), and Node.js `Buffer` (automatically normalized into tightly sliced standard `Uint8Array` copies so pooled slabs are never retained or sent across IPC)

Object, Array, Map, and Set mutations produce fine-grained semantic changes. `Date`, `RegExp`, `ArrayBuffer`, `DataView`, and TypedArray values are replacement-only atomic values.

## Rejected

- `Function`, `Promise`, `Symbol`, `WeakMap`, `WeakSet`, `SharedArrayBuffer` (including views or `Buffer` backed by `SharedArrayBuffer`)
- DOM, Electron, Node objects and arbitrary class instances (including subclassed `Buffer` / `TypedArray` / `DataView`)
- circular object graphs
- sparse arrays, custom properties on arrays or atomic values (for TypedArrays, subclassing and symbol properties are rejected in O(1) and cloning constructs a clean standard view without enumerating integer indices), accessors, non-enumerable fields, symbol keys
- object `Map` keys or object `Set` members
- invalid `Date` or stateful `RegExp` (`lastIndex !== 0`)
- `__proto__`, `prototype`, and `constructor` in object or change paths

## Single-pass tree cloning & DAG handling

At ingress and serialization boundaries (`createStore`, Snapshots, action arguments, action results, and newly introduced Commit values), Mirel validates and clones values in a single traversal (`cloneSyncTree`).

Circular references are strictly rejected. Non-cyclic shared references (DAGs, such as reused immutable constant arrays or default config objects) are split into independent tree copies so stored state never contains hidden cross-branch aliases while keeping normal JavaScript/React patterns ergonomic.

Values returned by `getState()` are immutable by contract outside `set()`. Steady-state data is intentionally not deep-frozen to preserve O(path.length) updates.

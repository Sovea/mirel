import { create } from 'mutative'
import { describe, expect, test } from 'vitest'
import { MirelError } from '../src'
import {
  type MutativePatchLike,
  type WireChange,
  applyWireChangeGroups,
  applyWireChanges,
  assertWireChanges,
  coalesceCommitBatch,
  compilePartialWireChanges,
  compileWireChanges,
  squashCommitBatch,
} from '../src/internal/changes'
import { deserializeError, isSerializedMirelError, serializeError } from '../src/internal/errors'
import { assertSyncValue, cloneSyncTree } from '../src/internal/sync-value'
import {
  assertScopeId,
  assertStoreName,
  formatScopedStoreName,
  normalizeVersion,
  parseScopedStoreName,
} from '../src/internal/types'

describe('SyncValue & cloneSyncTree', () => {
  test('accepts and clones the complete default value model in a single pass', () => {
    const rawBuffer = new ArrayBuffer(8)
    new Uint8Array(rawBuffer).set([10, 20, 30, 40, 50, 60, 70, 80])
    const slice = new Uint8Array(rawBuffer, 2, 3)

    const value = {
      undef: undefined,
      nil: null,
      bool: true,
      num: 42,
      bigint: 10n,
      str: 'hello',
      nested: [{ ok: true }],
      map: new Map<undefined | null | string, unknown>([
        [undefined, 'undef'],
        [null, 'nil'],
        ['date', new Date(1)],
      ]),
      set: new Set([undefined, null, true, 1, 2n, 'x']),
      date: new Date(123),
      regexp: /mirel/gi,
      arrayBuffer: new ArrayBuffer(4),
      bytes: slice,
      view: new DataView(rawBuffer, 4, 4),
    }

    expect(() => assertSyncValue(value)).not.toThrow()
    const cloned = cloneSyncTree(value)
    expect(cloned).toEqual(value)
    expect(cloned).not.toBe(value)
    expect(cloned.map).not.toBe(value.map)
    expect(cloned.bytes).not.toBe(value.bytes)
    // Tight buffer slicing: cloned TypedArray/DataView does not retain the oversized parent buffer.
    expect(cloned.bytes.buffer.byteLength).toBe(3)
    expect(Array.from(cloned.bytes)).toEqual([30, 40, 50])
    expect(cloned.view.buffer.byteLength).toBe(4)
  })

  test('splits non-cyclic shared references (DAGs) into independent tree copies', () => {
    const sharedTags: string[] = ['a']
    const sharedConfig = { retries: 3 }
    const input = {
      activeTags: sharedTags,
      archivedTags: sharedTags,
      primary: sharedConfig,
      fallback: sharedConfig,
    }

    expect(() => assertSyncValue(input)).not.toThrow()
    const cloned = cloneSyncTree(input)
    expect(cloned).toEqual(input)
    expect(cloned.activeTags).not.toBe(cloned.archivedTags)
    expect(cloned.primary).not.toBe(cloned.fallback)
  })

  test('normalizes Node.js Buffer into tightly sliced standard Uint8Array and Object.create(null) into plain objects', () => {
    const pooled = Buffer.from([11, 22, 33, 44])
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
      key: 'value',
      nested: Object.assign(Object.create(null) as Record<string, unknown>, { count: 7 }),
    })

    const input = { raw: pooled, meta: nullProto }
    expect(() => assertSyncValue(input)).not.toThrow()

    const cloned = cloneSyncTree(input)
    expect(cloned.raw).toBeInstanceOf(Uint8Array)
    expect(Buffer.isBuffer(cloned.raw)).toBe(false)
    expect(Object.getPrototypeOf(cloned.raw)).toBe(Uint8Array.prototype)
    expect(cloned.raw.buffer.byteLength).toBe(4)
    expect(Array.from(cloned.raw)).toEqual([11, 22, 33, 44])

    expect(Object.getPrototypeOf(cloned.meta)).toBe(Object.prototype)
    expect(Object.getPrototypeOf((cloned.meta as Record<string, unknown>).nested)).toBe(Object.prototype)
    expect(cloned.meta).toEqual({ key: 'value', nested: { count: 7 } })

    const Float16Ctor = (globalThis as { readonly Float16Array?: new (values: number[]) => ArrayBufferView })
      .Float16Array
    if (typeof Float16Ctor === 'function') {
      const f16 = new Float16Ctor([1.5, 2.5])
      expect(() => assertSyncValue(f16)).not.toThrow()
      const clonedF16 = cloneSyncTree(f16)
      expect(clonedF16).toBeInstanceOf(Float16Ctor)
      expect(clonedF16).not.toBe(f16)
      expect(Array.from(clonedF16 as unknown as ArrayLike<number>)).toEqual([1.5, 2.5])
    }
  })

  test.each([
    ['function', { bad: () => undefined }],
    ['promise', { bad: Promise.resolve() }],
    ['symbol', { bad: Symbol('bad') }],
    ['WeakMap', { bad: new WeakMap() }],
    ['WeakSet', { bad: new WeakSet() }],
    ['SharedArrayBuffer', { bad: new SharedArrayBuffer(4) }],
    ['SharedArrayBuffer view', { bad: new Uint8Array(new SharedArrayBuffer(4)) }],
    ['SharedArrayBuffer-backed Node Buffer', { bad: Buffer.from(new SharedArrayBuffer(4)) }],
    [
      'subclassed Node Buffer',
      { bad: Object.setPrototypeOf(Buffer.from('abc'), Object.create(Buffer.prototype)) },
    ],
    ['symbol property on Node Buffer', { bad: Object.assign(Buffer.from('abc'), { [Symbol('s')]: 1 }) }],
    ['unsafe key on null-proto object', Object.assign(Object.create(null), { constructor: 'bad' })],
    ['class instance', { bad: new (class Domain {})() }],
    ['invalid Date', { bad: new Date(Number.NaN) }],
    ['non-zero RegExp.lastIndex', Object.assign(/x/g, { lastIndex: 1 })],
    ['object Map key', { bad: new Map([[{}, 1]]) }],
    ['object Set member', { bad: new Set([{}]) }],
    ['custom property on Date', Object.assign(new Date(1), { extra: 1 })],
    ['custom property on array', Object.assign([1, 2], { extra: 1 })],
    ['subclassed TypedArray', { bad: new (class CustomBytes extends Uint8Array {})(4) }],
    [
      'subclassed DataView',
      { bad: Object.setPrototypeOf(new DataView(new ArrayBuffer(4)), Object.create(DataView.prototype)) },
    ],
    ['symbol property on TypedArray', { bad: Object.assign(new Uint8Array(4), { [Symbol('s')]: 1 }) }],
    ['symbol key on object', { [Symbol('k')]: 1 }],
  ])('rejects %s in both assertSyncValue and cloneSyncTree', (_name, value) => {
    expect(() => assertSyncValue(value)).toThrow(MirelError)
    expect(() => cloneSyncTree(value)).toThrow(MirelError)
  })

  test('validates and clones large TypedArray payloads in O(1) validation time without enumerating indices', () => {
    const payload = new Uint8Array(256 * 1024)
    payload[0] = 42
    payload[payload.length - 1] = 99

    const start = performance.now()
    for (let i = 0; i < 10; i += 1) {
      assertSyncValue(payload)
      const cloned = cloneSyncTree(payload)
      expect(cloned).toBeInstanceOf(Uint8Array)
      expect(cloned.byteLength).toBe(payload.byteLength)
      expect(cloned[0]).toBe(42)
      expect(cloned[cloned.length - 1]).toBe(99)
    }
    expect(performance.now() - start).toBeLessThan(200)
  })

  test('rejects cycles, sparse arrays, accessors, non-enumerable fields, maxDepth, and prototype-pollution keys', () => {
    const cycle: Record<string, unknown> = {}
    cycle.self = cycle

    const sparse = Array.from({ length: 2 })
    delete sparse[0]

    const accessor = {}
    Object.defineProperty(accessor, 'x', { get: () => 1, enumerable: true })

    const nonEnum = {}
    Object.defineProperty(nonEnum, 'x', { value: 1, enumerable: false })

    const dangerous = Object.create(Object.prototype) as Record<string, unknown>
    Object.defineProperty(dangerous, '__proto__', { value: 1, enumerable: true })

    for (const value of [cycle, sparse, accessor, nonEnum, dangerous]) {
      expect(() => assertSyncValue(value)).toThrow(MirelError)
      expect(() => cloneSyncTree(value)).toThrow(MirelError)
    }

    expect(() => assertSyncValue({ a: { b: { c: 1 } } }, { maxDepth: 1 })).toThrow(/maximum depth/)
    expect(() => cloneSyncTree({ a: { b: { c: 1 } } }, { maxDepth: 1 })).toThrow(/maximum depth/)
  })
})

describe('errors', () => {
  test('serializes and deserializes MirelError, standard Error, and primitive throws', () => {
    const withData = new MirelError('ACTION_FAILED', 'boom', { detail: 1 })
    const serialized = serializeError(withData)
    expect(serialized).toEqual({ code: 'ACTION_FAILED', message: 'boom', data: { detail: 1 } })
    expect(isSerializedMirelError(serialized)).toBe(true)
    expect(isSerializedMirelError(null)).toBe(false)
    expect(isSerializedMirelError({ code: 123 })).toBe(false)

    const restored = deserializeError(serialized)
    expect(restored).toBeInstanceOf(MirelError)
    expect(restored.code).toBe('ACTION_FAILED')
    expect(restored.data).toEqual({ detail: 1 })

    expect(serializeError(new Error('plain'), 'ACTION_FAILED')).toEqual({
      code: 'ACTION_FAILED',
      message: 'plain',
    })
    expect(serializeError(new Error(''))).toEqual({
      code: 'UNEXPECTED',
      message: 'An unexpected error occurred.',
    })
    expect(serializeError('string err')).toEqual({ code: 'UNEXPECTED', message: 'string err' })
    expect(serializeError(123)).toEqual({ code: 'UNEXPECTED', message: 'An unexpected error occurred.' })
  })
})

describe('store naming & partial fast-path compilation', () => {
  test('validates store names, scopeIds, versions, and scoped wire names', () => {
    expect(() => assertStoreName('counter')).not.toThrow()
    expect(() => assertStoreName('app.settings_v2-main')).not.toThrow()
    expect(() => assertStoreName('1bad')).toThrow(/Store name/)
    expect(() => assertStoreName('has:colon')).toThrow(/Store name/)
    expect(() => assertScopeId('doc_2026.01-beta')).not.toThrow()
    expect(() => assertScopeId('')).toThrow(/scopeId/)
    expect(() => assertScopeId('a:b')).toThrow(/scopeId/)
    expect(() => assertScopeId('dir/sub')).toThrow(/scopeId/)

    expect(normalizeVersion(undefined)).toBe(1)
    expect(normalizeVersion(3)).toBe(3)
    expect(() => normalizeVersion(0)).toThrow(/version/)
    expect(() => normalizeVersion(1.5)).toThrow(/version/)

    expect(formatScopedStoreName('doc', 'abc-1')).toBe('doc:abc-1')
    expect(parseScopedStoreName('doc', 'doc:abc-1')).toBe('abc-1')
    expect(parseScopedStoreName('doc', 'doc:a:b')).toBeUndefined()
    expect(parseScopedStoreName('doc', 'other:abc-1')).toBeUndefined()
    expect(parseScopedStoreName('doc', 'doc:')).toBeUndefined()
  })

  test('compilePartialWireChanges compiles shallow merges without Proxy, including string/append and array/splice', () => {
    const longPrefix = '0123456789abcdef0123456789abcdef'
    const base = {
      count: 1,
      stream: longPrefix,
      items: Array.from({ length: 100 }, (_, id) => ({ id })),
    }
    const compiled = compilePartialWireChanges(base, {
      count: 1, // unchanged -> skipped
      stream: `${longPrefix}+chunk`,
      items: [{ id: -1 }, ...base.items.slice(0, 99)],
    })
    expect(compiled).toBeDefined()
    const { nextState, changes } = compiled!
    expect(changes).toHaveLength(3)
    expect(changes[0]).toEqual({ kind: 'string', op: 'append', path: ['stream'], value: '+chunk' })
    expect(changes[1]).toEqual({ kind: 'array', op: 'splice', path: ['items'], start: 99, deleteCount: 1 })
    expect(changes[2]).toEqual({
      kind: 'array',
      op: 'splice',
      path: ['items'],
      start: 0,
      deleteCount: 0,
      items: [{ id: -1 }],
    })
    expect(applyWireChanges(base, changes)).toEqual(nextState)
  })

  test('partial and draft updates compact only exact growing prefixes of at least 32 UTF-16 code units', () => {
    const prefix = '🎉'.repeat(16)
    const long = 'a'.repeat(64 * 1024)
    const cases = [
      ['a'.repeat(31), 'a'.repeat(32), undefined],
      [prefix, `${prefix}追加`, '追加'],
      [long, `${long}🎉`, '🎉'],
      [long, `b${long}`, undefined],
      [long, `${long.slice(0, -1)}bc`, undefined],
      [long, long.slice(0, -1), undefined],
      [prefix, '🎊'.repeat(16), undefined],
    ] as const
    for (const [previous, value, suffix] of cases) {
      const base = { text: previous }
      const next = { text: value }
      const partial = compilePartialWireChanges(base, next)!
      const draft = compileWireChanges(base, next, [{ op: 'replace', path: ['text'], value }])
      const expected =
        suffix === undefined
          ? { kind: 'prop', op: 'set', path: ['text'], value }
          : { kind: 'string', op: 'append', path: ['text'], value: suffix }
      expect(partial.changes).toEqual([expected])
      expect(draft.changes).toEqual(partial.changes)
      expect(applyWireChanges(base, partial.changes)).toEqual(next)
    }
  })
})

describe('semantic WireChange compilation & application', () => {
  test('round-trips objects, arrays, Map (all SyncPrimitive keys), Set, and atomic values', () => {
    const base = {
      prop: 1 as number | undefined,
      removed: 'bye' as string | undefined,
      list: [1, 2, 3],
      map: new Map<string | number | boolean | bigint | null | undefined, number>([['a', 1]]),
      set: new Set<string | number | boolean | bigint | null | undefined>(['a']),
      date: new Date(0),
      bytes: new Uint8Array([1]),
    }

    const [next, patches] = create(
      base,
      (draft) => {
        draft.prop = 2
        delete draft.removed
        draft.list.splice(1, 1, 9, 10)
        for (const key of ['a', 'b', 1, true, 2n, null, undefined] as const) {
          draft.map.set(key, 7)
          draft.set.add(key)
        }
        draft.map.delete('a')
        draft.set.delete('a')
        draft.date = new Date(10)
        draft.bytes = new Uint8Array([2, 3])
      },
      { enablePatches: { pathAsArray: true, arrayLengthAssignment: false } },
    )

    const { changes } = compileWireChanges(base, next, patches as unknown as MutativePatchLike[])
    const applied = applyWireChanges(base, changes)

    expect(applied).toEqual(next)
    expect(applied.map.get(null)).toBe(7)
    expect(applied.map.get(undefined)).toBe(7)
    expect(applied.set.has(null)).toBe(true)
    expect(applied.set.has('a')).toBe(false)
  })

  test('compacts unshift and shift on large arrays into a single O(1) splice WireChange', () => {
    const base = {
      items: Array.from({ length: 1_000 }, (_, id) => ({ id })),
    }

    const [afterUnshift, unshiftPatches] = create(
      base,
      (draft) => {
        draft.items.unshift({ id: -1 })
      },
      { enablePatches: { pathAsArray: true, arrayLengthAssignment: false } },
    )

    const unshiftCompiled = compileWireChanges(
      base,
      afterUnshift,
      unshiftPatches as unknown as MutativePatchLike[],
    )
    expect(unshiftCompiled.changes).toHaveLength(1)
    expect(unshiftCompiled.changes[0]).toEqual({
      kind: 'array',
      op: 'splice',
      path: ['items'],
      start: 0,
      deleteCount: 0,
      items: [{ id: -1 }],
    })
    expect(applyWireChanges(base, unshiftCompiled.changes)).toEqual(afterUnshift)

    const [afterShift, shiftPatches] = create(
      base,
      (draft) => {
        draft.items.shift()
      },
      { enablePatches: { pathAsArray: true, arrayLengthAssignment: false } },
    )

    const shiftCompiled = compileWireChanges(base, afterShift, shiftPatches as unknown as MutativePatchLike[])
    expect(shiftCompiled.changes).toEqual([
      { kind: 'array', op: 'splice', path: ['items'], start: 0, deleteCount: 1 },
    ])
    expect(applyWireChanges(base, shiftCompiled.changes)).toEqual(afterShift)
  })

  test('keeps nested edit plus tail push/pop compact without resending untouched elements', () => {
    const base = {
      items: Array.from({ length: 100 }, (_, id) => ({ id, count: 0 })),
    }

    const [afterPush, pushPatches] = create(
      base,
      (draft) => {
        draft.items[0].count = 99
        draft.items.push({ id: 100, count: 1 })
      },
      { enablePatches: { pathAsArray: true, arrayLengthAssignment: false } },
    )

    const compiled = compileWireChanges(base, afterPush, pushPatches as unknown as MutativePatchLike[])
    expect(compiled.changes).toHaveLength(2)
    expect(applyWireChanges(base, compiled.changes)).toEqual(afterPush)
  })

  test('compacts equal-length sliding windows (unshift+pop, shift+push), moves, and immutable replacements into minimal splices', () => {
    const base = {
      items: Array.from({ length: 1_000 }, (_, id) => ({ id, createdAt: new Date(1_700_000_000_000 + id) })),
    }

    // 1. unshift + pop (same length = 1000)
    const [afterUnshiftPop, unshiftPopPatches] = create(
      base,
      (draft) => {
        draft.items.unshift({ id: -1, createdAt: new Date(1_700_000_999_000) })
        draft.items.pop()
      },
      { enablePatches: { pathAsArray: true, arrayLengthAssignment: false }, strict: false },
    )
    const unshiftPopCompiled = compileWireChanges(
      base,
      afterUnshiftPop,
      unshiftPopPatches as unknown as MutativePatchLike[],
    )
    expect(unshiftPopCompiled.changes).toHaveLength(2)
    expect(unshiftPopCompiled.changes).toEqual([
      { kind: 'array', op: 'splice', path: ['items'], start: 999, deleteCount: 1 },
      {
        kind: 'array',
        op: 'splice',
        path: ['items'],
        start: 0,
        deleteCount: 0,
        items: [{ id: -1, createdAt: new Date(1_700_000_999_000) }],
      },
    ])
    expect(applyWireChanges(base, unshiftPopCompiled.changes)).toEqual(afterUnshiftPop)

    // 2. shift + push (same length = 1000)
    const [afterShiftPush, shiftPushPatches] = create(
      base,
      (draft) => {
        draft.items.shift()
        draft.items.push({ id: 9999, createdAt: new Date(1_700_000_888_000) })
      },
      { enablePatches: { pathAsArray: true, arrayLengthAssignment: false }, strict: false },
    )
    const shiftPushCompiled = compileWireChanges(
      base,
      afterShiftPush,
      shiftPushPatches as unknown as MutativePatchLike[],
    )
    expect(shiftPushCompiled.changes).toHaveLength(2)
    expect(shiftPushCompiled.changes).toEqual([
      {
        kind: 'array',
        op: 'splice',
        path: ['items'],
        start: 1000,
        deleteCount: 0,
        items: [{ id: 9999, createdAt: new Date(1_700_000_888_000) }],
      },
      { kind: 'array', op: 'splice', path: ['items'], start: 0, deleteCount: 1 },
    ])
    expect(applyWireChanges(base, shiftPushCompiled.changes)).toEqual(afterShiftPush)

    // 3. Unequal-length unshift(2) + pop(1)
    const [afterUnshift2Pop1, unshift2Pop1Patches] = create(
      base,
      (draft) => {
        draft.items.unshift(
          { id: -2, createdAt: new Date(1_700_000_777_000) },
          { id: -1, createdAt: new Date(1_700_000_778_000) },
        )
        draft.items.pop()
      },
      { enablePatches: { pathAsArray: true, arrayLengthAssignment: false }, strict: false },
    )
    const unshift2Pop1Compiled = compileWireChanges(
      base,
      afterUnshift2Pop1,
      unshift2Pop1Patches as unknown as MutativePatchLike[],
    )
    expect(unshift2Pop1Compiled.changes).toHaveLength(2)
    expect(applyWireChanges(base, unshift2Pop1Compiled.changes)).toEqual(afterUnshift2Pop1)

    // 4. Drag-and-drop move (move index 500 -> index 10)
    const [afterMove, movePatches] = create(
      base,
      (draft) => {
        const [moved] = draft.items.splice(500, 1)
        if (moved) draft.items.splice(10, 0, moved)
      },
      { enablePatches: { pathAsArray: true, arrayLengthAssignment: false }, strict: false },
    )
    const moveCompiled = compileWireChanges(base, afterMove, movePatches as unknown as MutativePatchLike[])
    expect(moveCompiled.changes).toHaveLength(2)
    expect(applyWireChanges(base, moveCompiled.changes)).toEqual(afterMove)

    // 5. Whole-array immutable replacement: prepend + slice and filter
    const [afterReplacePrepend, replacePrependPatches] = create(
      base,
      (draft) => {
        draft.items = [{ id: -9, createdAt: new Date(1_700_000_666_000) }, ...base.items.slice(0, 999)]
      },
      { enablePatches: { pathAsArray: true, arrayLengthAssignment: false }, strict: false },
    )
    const replacePrependCompiled = compileWireChanges(
      base,
      afterReplacePrepend,
      replacePrependPatches as unknown as MutativePatchLike[],
    )
    expect(replacePrependCompiled.changes).toHaveLength(2)
    expect(applyWireChanges(base, replacePrependCompiled.changes)).toEqual(afterReplacePrepend)

    const [afterFilter, filterPatches] = create(
      base,
      (draft) => {
        draft.items = base.items.filter((item) => item.id !== 500)
      },
      { enablePatches: { pathAsArray: true, arrayLengthAssignment: false }, strict: false },
    )
    const filterCompiled = compileWireChanges(
      base,
      afterFilter,
      filterPatches as unknown as MutativePatchLike[],
    )
    expect(filterCompiled.changes).toEqual([
      { kind: 'array', op: 'splice', path: ['items'], start: 500, deleteCount: 1 },
    ])
    expect(applyWireChanges(base, filterCompiled.changes)).toEqual(afterFilter)

    // 6. Both-ends modified plus shift still compacts accurately
    const [afterBothEnds, bothEndsPatches] = create(
      base,
      (draft) => {
        draft.items.unshift({ id: -3, createdAt: new Date(1_700_000_555_000) })
        draft.items.pop()
        draft.items[1].id = 123456
        draft.items[999].id = 654321
      },
      { enablePatches: { pathAsArray: true, arrayLengthAssignment: false }, strict: false },
    )
    const bothEndsCompiled = compileWireChanges(
      base,
      afterBothEnds,
      bothEndsPatches as unknown as MutativePatchLike[],
    )
    expect(bothEndsCompiled.changes).toHaveLength(2)
    expect(applyWireChanges(base, bothEndsCompiled.changes)).toEqual(afterBothEnds)

    // 7. Custom property on a replaced array is still rejected
    const badReplaced = Object.assign([base.items[0], ...base.items.slice(1)], { extra: true })
    expect(() =>
      compileWireChanges(base, { items: badReplaced }, [
        { op: 'replace', path: ['items'], value: badReplaced },
      ]),
    ).toThrow(MirelError)
  })

  test('rejects malformed WireChange payloads and container mismatches', () => {
    const base = {
      list: [1, 2],
      map: new Map<string, number>([['a', 1]]),
      set: new Set<number>([1]),
      nested: { ok: true },
    }

    expect(() => assertWireChanges('not-array')).toThrow(MirelError)
    expect(() => assertWireChanges([null])).toThrow(MirelError)
    expect(() => assertWireChanges([{ kind: 'unknown', op: 'set', path: ['a'] }])).toThrow(MirelError)
    expect(() => assertWireChanges([{ kind: 'prop', op: 'set', path: [] }])).toThrow(MirelError)
    expect(() => assertWireChanges([{ kind: 'prop', op: 'set', path: [123], value: 1 }])).toThrow(MirelError)
    expect(() => assertWireChanges([{ kind: 'prop', op: 'set', path: ['nested'] }])).toThrow(MirelError)
    expect(() => assertWireChanges([{ kind: 'prop', op: 'bad', path: ['nested'] }])).toThrow(MirelError)
    expect(() => assertWireChanges([{ kind: 'array', op: 'set', path: ['list', 'foo'], value: 1 }])).toThrow(
      MirelError,
    )
    expect(() =>
      assertWireChanges([{ kind: 'array', op: 'splice', path: ['list'], start: -1, deleteCount: 0 }]),
    ).toThrow(MirelError)
    expect(() =>
      assertWireChanges([
        { kind: 'array', op: 'splice', path: ['list'], start: 0, deleteCount: 0, items: 'bad' },
      ]),
    ).toThrow(MirelError)
    expect(() => assertWireChanges([{ kind: 'map', op: 'set', path: ['map', 'a'] }])).toThrow(MirelError)
    expect(() => assertWireChanges([{ kind: 'set', op: 'add', path: ['set'], value: { bad: 1 } }])).toThrow(
      MirelError,
    )

    // Container mismatch during apply
    expect(() =>
      applyWireChanges(base, [{ kind: 'array', op: 'set', path: ['nested', 0], value: 1 }]),
    ).toThrow(MirelError)
    expect(() => applyWireChanges(base, [{ kind: 'array', op: 'set', path: ['list', 5], value: 1 }])).toThrow(
      MirelError,
    )
    expect(() =>
      applyWireChanges(base, [{ kind: 'array', op: 'splice', path: ['list'], start: 9, deleteCount: 0 }]),
    ).toThrow(MirelError)
    expect(() =>
      applyWireChanges(base, [{ kind: 'map', op: 'set', path: ['nested', 'a'], value: 1 }]),
    ).toThrow(MirelError)
    expect(() => applyWireChanges(base, [{ kind: 'set', op: 'add', path: ['nested'], value: 1 }])).toThrow(
      MirelError,
    )
    expect(() =>
      applyWireChanges(base, [{ kind: 'prop', op: 'set', path: ['list', 'foo'], value: 1 }]),
    ).toThrow(MirelError)

    // Malformed string/append payloads & target mismatches
    expect(() =>
      assertWireChanges([{ kind: 'string', op: 'replace', path: ['nested'], value: 'x' }]),
    ).toThrow(MirelError)
    expect(() => assertWireChanges([{ kind: 'string', op: 'append', path: ['nested'], value: '' }])).toThrow(
      MirelError,
    )
    expect(() => assertWireChanges([{ kind: 'string', op: 'append', path: ['nested'], value: 123 }])).toThrow(
      MirelError,
    )
    expect(() =>
      applyWireChanges(base, [{ kind: 'string', op: 'append', path: ['nested', 'ok'], value: '!' }]),
    ).toThrow(MirelError)
    expect(() =>
      applyWireChanges(base, [{ kind: 'string', op: 'append', path: ['list', 0], value: '!' }]),
    ).toThrow(MirelError)
    expect(() =>
      applyWireChanges(base, [{ kind: 'string', op: 'append', path: ['list', 9], value: '!' }]),
    ).toThrow(MirelError)
    expect(() =>
      applyWireChanges(base, [{ kind: 'string', op: 'append', path: ['map', 'a'], value: '!' }]),
    ).toThrow(MirelError)
    expect(() =>
      applyWireChanges(base, [{ kind: 'string', op: 'append', path: ['set', 'a'], value: '!' }]),
    ).toThrow(MirelError)
  })

  test('compacts growing strings into string/append deltas across objects, arrays, and Maps', () => {
    const longPrefix = '0123456789abcdef0123456789abcdef' // 32 chars
    const base = {
      shortText: 'short',
      stream: longPrefix,
      logs: [longPrefix],
      streams: new Map<string, string>([['chat-1', `${longPrefix}🚀`]]),
    }

    const [next, patches] = create(
      base,
      (draft) => {
        draft.shortText += '!'
        draft.stream += ' token-1 🎉'
        draft.logs[0] += '\nline-2'
        draft.streams.set('chat-1', `${draft.streams.get('chat-1')} done`)
      },
      { enablePatches: { pathAsArray: true, arrayLengthAssignment: false } },
    )

    const compiled = compileWireChanges(base, next, patches as unknown as MutativePatchLike[])
    expect(compiled.hasNonPrimitiveValues).toBe(false)
    expect(compiled.changes).toHaveLength(4)
    expect(compiled.changes).toEqual(
      expect.arrayContaining([
        { kind: 'prop', op: 'set', path: ['shortText'], value: 'short!' },
        { kind: 'string', op: 'append', path: ['stream'], value: ' token-1 🎉' },
        { kind: 'string', op: 'append', path: ['logs', 0], value: '\nline-2' },
        { kind: 'string', op: 'append', path: ['streams', 'chat-1'], value: ' done' },
      ]),
    )
    expect(applyWireChanges(base, compiled.changes)).toEqual(next)

    // Non-append edits on long strings fall back to full replacement.
    const [edited, editPatches] = create(
      next,
      (draft) => {
        draft.stream = `X${draft.stream.slice(1)} extra`
      },
      { enablePatches: { pathAsArray: true, arrayLengthAssignment: false } },
    )
    const editCompiled = compileWireChanges(next, edited, editPatches as unknown as MutativePatchLike[])
    expect(editCompiled.changes).toEqual([
      { kind: 'prop', op: 'set', path: ['stream'], value: edited.stream },
    ])
    expect(applyWireChanges(next, editCompiled.changes)).toEqual(edited)
  })

  test('coalesceCommitBatch prunes superseded overwrites while preserving revisions, barriers, and partial replay', () => {
    // Single-commit batch returns untouched reference.
    const single = [
      {
        baseRevision: 0,
        revision: 1,
        changes: [{ kind: 'prop', op: 'set', path: ['a'], value: 1 }] as WireChange[],
      },
    ]
    expect(coalesceCommitBatch(single)).toBe(single)

    // 1. Overwriting same path & ancestor prunes earlier writes, including earlier string/append and splice.
    const batch1 = [
      {
        baseRevision: 0,
        revision: 1,
        commandId: 'c1',
        changes: [
          { kind: 'prop', op: 'set', path: ['count'], value: 1 },
          { kind: 'prop', op: 'set', path: ['doc', 'title'], value: 'v1' },
          { kind: 'string', op: 'append', path: ['doc', 'body'], value: ' chunk' },
          { kind: 'array', op: 'splice', path: ['doc', 'tags'], start: 0, deleteCount: 0, items: ['a'] },
        ] as WireChange[],
      },
      {
        baseRevision: 1,
        revision: 2,
        commandId: 'c2',
        changes: [
          { kind: 'prop', op: 'set', path: ['count'], value: 2 },
          { kind: 'prop', op: 'set', path: ['doc'], value: { title: 'reset', body: '', tags: [] } },
        ] as WireChange[],
      },
    ]
    const coalesced1 = coalesceCommitBatch(batch1)
    expect(coalesced1).toHaveLength(2)
    expect(coalesced1[0]).toEqual({ baseRevision: 0, revision: 1, commandId: 'c1', changes: [] })
    expect(coalesced1[1]).toEqual(batch1[1])

    // 2. Child write does NOT prune parent creation, and string/append preserves its preceding set.
    const batch2 = [
      {
        baseRevision: 0,
        revision: 1,
        changes: [
          { kind: 'prop', op: 'set', path: ['text'], value: 'old' },
          { kind: 'prop', op: 'set', path: ['box'], value: { x: 1, y: 2 } },
        ] as WireChange[],
      },
      {
        baseRevision: 1,
        revision: 2,
        changes: [
          { kind: 'prop', op: 'set', path: ['text'], value: 'base' },
          { kind: 'prop', op: 'set', path: ['box', 'x'], value: 10 },
        ] as WireChange[],
      },
      {
        baseRevision: 2,
        revision: 3,
        changes: [
          { kind: 'string', op: 'append', path: ['text'], value: '+1' },
          { kind: 'prop', op: 'set', path: ['box', 'x'], value: 20 },
        ] as WireChange[],
      },
    ]
    const coalesced2 = coalesceCommitBatch(batch2)
    // Both keys can be new. Dropping the first 'text' write would put it after 'box'.
    expect(coalesced2[0].changes).toEqual(batch2[0].changes)
    expect(
      Object.keys(
        applyWireChangeGroups(
          {},
          coalesced2.map((c) => c.changes),
          true,
        ),
      ),
    ).toEqual(['text', 'box'])
    expect(coalesced2[1].changes).toEqual([{ kind: 'prop', op: 'set', path: ['text'], value: 'base' }])
    expect(coalesced2[2].changes).toEqual(batch2[2].changes)

    // 3. array/splice acts as a barrier for earlier element writes under the spliced array.
    const batch3 = [
      {
        baseRevision: 0,
        revision: 1,
        changes: [{ kind: 'array', op: 'set', path: ['arr', 0], value: 'first' }] as WireChange[],
      },
      {
        baseRevision: 1,
        revision: 2,
        changes: [
          { kind: 'array', op: 'splice', path: ['arr'], start: 0, deleteCount: 0, items: ['inserted'] },
        ] as WireChange[],
      },
      {
        baseRevision: 2,
        revision: 3,
        changes: [{ kind: 'array', op: 'set', path: ['arr', 0], value: 'replaced-inserted' }] as WireChange[],
      },
    ]
    const coalesced3 = coalesceCommitBatch(batch3)
    expect(coalesced3).toBe(batch3)
    const arrBase = { arr: ['orig'] }
    let applied = arrBase
    for (const c of coalesced3) applied = applyWireChanges(applied, c.changes, true)
    expect(applied).toEqual({ arr: ['replaced-inserted', 'first'] })

    // 4. Map & Set coalescing with collision-prone primitive keys (\0, null, undefined, bigint, NaN).
    const batch4 = [
      {
        baseRevision: 0,
        revision: 1,
        changes: [
          { kind: 'map', op: 'set', path: ['m', 'a\0b'], value: 1 },
          { kind: 'map', op: 'set', path: ['m', 'a', 'b'], value: 2 },
          { kind: 'map', op: 'set', path: ['m', null], value: 'old' },
          { kind: 'set', op: 'add', path: ['s'], value: Number.NaN },
          { kind: 'set', op: 'add', path: ['s'], value: 1n },
        ] as WireChange[],
      },
      {
        baseRevision: 1,
        revision: 2,
        changes: [
          { kind: 'map', op: 'set', path: ['m', 'a\0b'], value: 10 },
          { kind: 'map', op: 'delete', path: ['m', null] },
          { kind: 'set', op: 'delete', path: ['s'], value: Number.NaN },
        ] as WireChange[],
      },
    ]
    const coalesced4 = coalesceCommitBatch(batch4)
    expect(coalesced4[0].changes).toEqual([
      { kind: 'map', op: 'set', path: ['m', 'a', 'b'], value: 2 },
      { kind: 'set', op: 'add', path: ['s'], value: 1n },
    ])
    expect(coalesced4[1].changes).toEqual(batch4[1].changes)
  })

  test('applyWireChanges validates non-primitive payloads in a single pass without mutating base state on error', () => {
    const base = {
      nested: { ok: 1 },
      list: [{ id: 1 }],
      map: new Map<string, unknown>([['a', 1]]),
    }
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic

    const invalidBatches: WireChange[][] = [
      [{ kind: 'prop', op: 'set', path: ['nested', 'bad'], value: (() => {}) as never }],
      [{ kind: 'array', op: 'set', path: ['list', 0], value: cyclic as never }],
      [
        {
          kind: 'array',
          op: 'splice',
          path: ['list'],
          start: 0,
          deleteCount: 0,
          items: [Symbol('x') as never],
        },
      ],
      [{ kind: 'map', op: 'set', path: ['map', 'b'], value: new (class Custom {})() as never }],
    ]

    for (const changes of invalidBatches) {
      expect(() => applyWireChanges(base, changes, true)).toThrow(MirelError)
    }

    // Original base containers must remain completely untouched after failed applications.
    expect(base.nested).toEqual({ ok: 1 })
    expect(base.list).toEqual([{ id: 1 }])
    expect([...base.map.entries()]).toEqual([['a', 1]])
  })

  test('squashCommitBatch fuses string/append, string-set+append, and adjacent array/splice across disjoint paths', () => {
    // 1. Consecutive string/append with interleaved disjoint prop updates -> single Range Commit & 1 append op.
    const streamBatch = [
      {
        baseRevision: 0,
        revision: 1,
        commandId: 'cmd-1',
        changes: [
          { kind: 'string', op: 'append', path: ['stream'], value: 'Hello ' },
          { kind: 'prop', op: 'set', path: ['tokens'], value: 1 },
        ] as WireChange[],
      },
      {
        baseRevision: 1,
        revision: 2,
        commandId: 'cmd-1',
        changes: [
          { kind: 'string', op: 'append', path: ['stream'], value: 'world' },
          { kind: 'prop', op: 'set', path: ['tokens'], value: 2 },
        ] as WireChange[],
      },
      {
        baseRevision: 2,
        revision: 3,
        commandId: 'cmd-1',
        changes: [{ kind: 'string', op: 'append', path: ['stream'], value: '!' }] as WireChange[],
      },
    ]
    const squashedStream = squashCommitBatch(streamBatch)
    expect(squashedStream).toHaveLength(1)
    expect(squashedStream[0]).toEqual({
      baseRevision: 0,
      revision: 3,
      commandId: 'cmd-1',
      changes: [
        { kind: 'string', op: 'append', path: ['stream'], value: 'Hello world!' },
        { kind: 'prop', op: 'set', path: ['tokens'], value: 2 },
      ],
    })
    expect(
      applyWireChangeGroups({ stream: 'prefix: ', tokens: 0 }, [squashedStream[0].changes], true),
    ).toEqual({ stream: 'prefix: Hello world!', tokens: 2 })

    // 2. String prop/set followed by string/append fuses into a single prop/set.
    const setThenAppend = [
      {
        baseRevision: 0,
        revision: 1,
        commandId: 'cmd-a',
        changes: [{ kind: 'prop', op: 'set', path: ['text'], value: 'base:' }] as WireChange[],
      },
      {
        baseRevision: 1,
        revision: 2,
        commandId: 'cmd-b',
        changes: [{ kind: 'string', op: 'append', path: ['text'], value: 'chunk1' }] as WireChange[],
      },
      {
        baseRevision: 2,
        revision: 3,
        changes: [{ kind: 'string', op: 'append', path: ['text'], value: '+chunk2' }] as WireChange[],
      },
    ]
    const squashedSetAppend = squashCommitBatch(setThenAppend)
    expect(squashedSetAppend).toHaveLength(1)
    // Mixed commandIds omit commandId on the Range Commit.
    expect(squashedSetAppend[0]).toEqual({
      baseRevision: 0,
      revision: 3,
      changes: [{ kind: 'prop', op: 'set', path: ['text'], value: 'base:chunk1+chunk2' }],
    })

    // 3. Consecutive tail-push, head-unshift, shift, and pop splices fuse cleanly; descendant barriers prevent illegal fusion.
    const pushBatch = [
      {
        baseRevision: 0,
        revision: 1,
        changes: [
          { kind: 'array', op: 'splice', path: ['items'], start: 2, deleteCount: 0, items: ['c'] },
          { kind: 'prop', op: 'set', path: ['count'], value: 3 },
        ] as WireChange[],
      },
      {
        baseRevision: 1,
        revision: 2,
        changes: [
          { kind: 'array', op: 'splice', path: ['items'], start: 3, deleteCount: 0, items: ['d', 'e'] },
          { kind: 'prop', op: 'set', path: ['count'], value: 5 },
        ] as WireChange[],
      },
    ]
    const squashedPush = squashCommitBatch(pushBatch)
    expect(squashedPush).toEqual([
      {
        baseRevision: 0,
        revision: 2,
        changes: [
          { kind: 'array', op: 'splice', path: ['items'], start: 2, deleteCount: 0, items: ['c', 'd', 'e'] },
          { kind: 'prop', op: 'set', path: ['count'], value: 5 },
        ],
      },
    ])

    // Head-unshift fusion preserves prepend order: unshift('b'), then unshift('a') => ['a', 'b', ...].
    const unshiftBatch = [
      {
        baseRevision: 0,
        revision: 1,
        changes: [
          { kind: 'array', op: 'splice', path: ['items'], start: 0, deleteCount: 0, items: ['b'] },
        ] as WireChange[],
      },
      {
        baseRevision: 1,
        revision: 2,
        changes: [
          { kind: 'array', op: 'splice', path: ['items'], start: 0, deleteCount: 0, items: ['a'] },
        ] as WireChange[],
      },
    ]
    const squashedUnshift = squashCommitBatch(unshiftBatch)
    expect(squashedUnshift).toEqual([
      {
        baseRevision: 0,
        revision: 2,
        changes: [
          { kind: 'array', op: 'splice', path: ['items'], start: 0, deleteCount: 0, items: ['a', 'b'] },
        ],
      },
    ])
    expect(applyWireChangeGroups({ items: ['x'] }, [squashedUnshift[0].changes], true)).toEqual({
      items: ['a', 'b', 'x'],
    })

    // Intervening descendant edit on ['items', 0] acts as a barrier so splices before/after stay ordered.
    const barrierBatch = [
      {
        baseRevision: 0,
        revision: 1,
        changes: [
          { kind: 'array', op: 'splice', path: ['items'], start: 0, deleteCount: 0, items: [{ n: 1 }] },
        ] as WireChange[],
      },
      {
        baseRevision: 1,
        revision: 2,
        changes: [{ kind: 'prop', op: 'set', path: ['items', 0, 'n'], value: 99 }] as WireChange[],
      },
      {
        baseRevision: 2,
        revision: 3,
        changes: [
          { kind: 'array', op: 'splice', path: ['items'], start: 0, deleteCount: 0, items: [{ n: 2 }] },
        ] as WireChange[],
      },
    ]
    const squashedBarrier = squashCommitBatch(barrierBatch)
    expect(squashedBarrier).toHaveLength(1)
    expect(squashedBarrier[0].changes).toHaveLength(3)
    expect(applyWireChangeGroups({ items: [] }, [squashedBarrier[0].changes], true)).toEqual({
      items: [{ n: 2 }, { n: 99 }],
    })
  })

  test('applyWireChangeGroups shares CoW clones across multiple commit groups and preserves untouched subtrees', () => {
    const untouched = { keep: true }
    const base = {
      nested: { a: 0, b: 0 },
      untouched,
    }
    const groups: WireChange[][] = [
      [{ kind: 'prop', op: 'set', path: ['nested', 'a'], value: 1 }],
      [{ kind: 'prop', op: 'set', path: ['nested', 'b'], value: 2 }],
      [{ kind: 'prop', op: 'set', path: ['nested', 'a'], value: 3 }],
    ]
    const next = applyWireChangeGroups(base, groups, true)
    expect(next).toEqual({ nested: { a: 3, b: 2 }, untouched: { keep: true } })
    expect(next.untouched).toBe(untouched)
    expect(next.nested).not.toBe(base.nested)
    expect(base.nested).toEqual({ a: 0, b: 0 })
  })
})

test('squashing preserves insertion order across deletes, reinsertions and sibling writes', () => {
  const initial = {
    obj: { a: 1, b: 2 },
    map: new Map([
      ['a', 1],
      ['b', 2],
    ]),
    set: new Set(['a', 'b']),
  }
  const groups: WireChange[][] = [
    [
      { kind: 'prop', op: 'delete', path: ['obj', 'a'] },
      { kind: 'map', op: 'delete', path: ['map', 'a'] },
      { kind: 'set', op: 'delete', path: ['set'], value: 'a' },
    ],
    [
      { kind: 'prop', op: 'set', path: ['obj', 'a'], value: 3 },
      { kind: 'map', op: 'set', path: ['map', 'a'], value: 3 },
      { kind: 'set', op: 'add', path: ['set'], value: 'a' },
    ],
    [
      { kind: 'prop', op: 'set', path: ['obj', 'c'], value: 4 },
      { kind: 'map', op: 'set', path: ['map', 'c'], value: 4 },
    ],
    [
      { kind: 'prop', op: 'set', path: ['obj', 'a'], value: 5 },
      { kind: 'map', op: 'set', path: ['map', 'a'], value: 5 },
    ],
  ]
  const batch = groups.map((changes, i) => ({ baseRevision: i, revision: i + 1, changes }))
  for (const replay of [coalesceCommitBatch(batch), squashCommitBatch(batch)]) {
    const result = applyWireChangeGroups(
      initial,
      replay.map((c) => c.changes),
      true,
    )
    expect(Object.keys(result.obj)).toEqual(['b', 'a', 'c'])
    expect([...result.map]).toEqual([
      ['b', 2],
      ['a', 5],
      ['c', 4],
    ])
    expect([...result.set]).toEqual(['b', 'a'])
  }
  expect([...initial.set]).toEqual(['a', 'b'])
})

test('replays a fused splice larger than the engine argument limit without changing the input', () => {
  const groups = [0, 70000].map((offset, i) => ({
    baseRevision: i,
    revision: i + 1,
    changes: [
      {
        kind: 'array',
        op: 'splice',
        path: ['xs'],
        start: offset + 1,
        deleteCount: i === 0 ? 1 : 0,
        items: Array(70000).fill(i),
      },
    ] as WireChange[],
  }))
  const input = { xs: [-1, 42, -2] }
  const [commit] = squashCommitBatch(groups)
  expect(commit.changes).toHaveLength(1)
  for (const clone of [true, false]) {
    const { xs } = applyWireChanges(input, commit.changes, clone)
    expect(xs.length).toBe(140002)
    expect([xs[0], xs[70000], xs[70001], xs.at(-1)]).toEqual([-1, 0, 1, -2])
    expect(input.xs).toEqual([-1, 42, -2])
  }
})

test('coalesceCommitBatch and squashCommitBatch prune intermediate writes across alternating multi-field bursts', () => {
  const commits = Array.from({ length: 50 }, (_, i) => ({
    baseRevision: i,
    revision: i + 1,
    changes: [
      { kind: 'prop', op: 'set', path: ['x'], value: i + 1 },
      { kind: 'prop', op: 'set', path: ['y'], value: (i + 1) * 10 },
    ] as WireChange[],
  }))

  const coalesced = coalesceCommitBatch(commits)
  const keptChanges = coalesced.flatMap((commit) => commit.changes)
  // Keeps at most earliest order anchor + final value per key instead of O(N) writes.
  expect(keptChanges.length).toBeLessThanOrEqual(4)
  const [squashed] = squashCommitBatch(commits)
  expect(squashed.baseRevision).toBe(0)
  expect(squashed.revision).toBe(50)
  expect(squashed.changes.length).toBeLessThanOrEqual(4)

  // Exact equivalence for both fresh objects (key order) and partial-batch replay from any revision.
  for (const initial of [{}, { y: 0 }, { x: 0 }]) {
    let expected: Record<string, unknown> = initial
    const intermediates: Record<string, unknown>[] = [expected]
    for (const commit of commits) {
      expected = applyWireChanges(expected, commit.changes, true)
      intermediates.push(expected)
    }

    const fromSquashed = applyWireChanges(initial, squashed.changes, true)
    expect(fromSquashed).toEqual(expected)
    expect(Object.keys(fromSquashed)).toEqual(Object.keys(expected))

    for (let start = 0; start < commits.length; start += 1) {
      const replayed = applyWireChangeGroups(
        intermediates[start]!,
        coalesced.slice(start).map((commit) => commit.changes),
        true,
      )
      expect(replayed).toEqual(expected)
      expect(Object.keys(replayed)).toEqual(Object.keys(expected))
    }
  }
})

test('applyWireChanges fast-paths single top-level string/append without mutating base state', () => {
  const base = { text: 'a'.repeat(40), count: 1 }
  const next = applyWireChanges(base, [{ kind: 'string', op: 'append', path: ['text'], value: 'xyz' }], true)
  expect(next).toEqual({ text: `${'a'.repeat(40)}xyz`, count: 1 })
  expect(base.text).toBe('a'.repeat(40))
  expect(() =>
    applyWireChanges(
      { count: 1 } as Record<string, unknown>,
      [{ kind: 'string', op: 'append', path: ['text'], value: 'xyz' }],
      true,
    ),
  ).toThrow(MirelError)
})

test('squashCommitBatch prunes existing-key and array/set writes to 1 per path and strips heavy order-anchor payloads', () => {
  // 1. Main-compiled replacements on existing keys prune to 1 change per key (no order anchor).
  let state: Record<string, unknown> = { doc: { body: 'init' }, updatedAt: 0 }
  const existingCommits: { baseRevision: number; revision: number; changes: WireChange[] }[] = []
  for (let i = 1; i <= 20; i += 1) {
    const compiled = compilePartialWireChanges(state, {
      doc: { body: 'x'.repeat(1024) + i },
      updatedAt: i,
    })!
    existingCommits.push({ baseRevision: i - 1, revision: i, changes: compiled.changes })
    state = compiled.nextState
  }
  const [squashedExisting] = squashCommitBatch(existingCommits)
  expect(squashedExisting.changes).toHaveLength(2)
  expect(applyWireChanges({ doc: { body: 'init' }, updatedAt: 0 }, squashedExisting.changes, true)).toEqual(
    state,
  )

  // 2. Unknown/new keys keep an undefined placeholder anchor instead of retransmitting large overwritten payloads.
  const largeOld = { blob: 'z'.repeat(8192) }
  const newKeyCommits = [
    {
      baseRevision: 0,
      revision: 1,
      changes: [
        { kind: 'prop', op: 'set', path: ['doc'], value: largeOld },
        { kind: 'prop', op: 'set', path: ['other'], value: 1 },
        { kind: 'map', op: 'set', path: ['m', 'a'], value: largeOld },
        { kind: 'map', op: 'set', path: ['m', 'b'], value: 1 },
      ] as WireChange[],
    },
    {
      baseRevision: 1,
      revision: 2,
      changes: [
        { kind: 'prop', op: 'set', path: ['doc'], value: { blob: 'final' } },
        { kind: 'map', op: 'set', path: ['m', 'a'], value: { blob: 'final' } },
      ] as WireChange[],
    },
  ]
  const [squashedNew] = squashCommitBatch(newKeyCommits)
  expect(squashedNew.changes).toEqual([
    { kind: 'prop', op: 'set', path: ['doc'], value: undefined },
    { kind: 'prop', op: 'set', path: ['other'], value: 1 },
    { kind: 'map', op: 'set', path: ['m', 'a'], value: undefined },
    { kind: 'map', op: 'set', path: ['m', 'b'], value: 1 },
    { kind: 'prop', op: 'set', path: ['doc'], value: { blob: 'final' } },
    { kind: 'map', op: 'set', path: ['m', 'a'], value: { blob: 'final' } },
  ])
  const appliedNew = applyWireChanges({ m: new Map<string, unknown>() }, squashedNew.changes, true) as {
    doc: unknown
    other: number
    m: Map<string, unknown>
  }
  expect(Object.keys(appliedNew)).toEqual(['m', 'doc', 'other'])
  expect([...appliedNew.m.keys()]).toEqual(['a', 'b'])
  expect(appliedNew.doc).toEqual({ blob: 'final' })
  expect(appliedNew.m.get('a')).toEqual({ blob: 'final' })

  // 3. Alternating array element sets have no key-order semantics and prune directly to 1 per index.
  const arraySetCommits = Array.from({ length: 10 }, (_, i) => ({
    baseRevision: i,
    revision: i + 1,
    changes: [
      { kind: 'array', op: 'set', path: ['arr', 0], value: i + 1 },
      { kind: 'array', op: 'set', path: ['arr', 1], value: (i + 1) * 2 },
    ] as WireChange[],
  }))
  const [squashedArr] = squashCommitBatch(arraySetCommits)
  expect(squashedArr.changes).toEqual([
    { kind: 'array', op: 'set', path: ['arr', 0], value: 10 },
    { kind: 'array', op: 'set', path: ['arr', 1], value: 20 },
  ])
})

test('squashCommitBatch fuses repeated dual-end sliding-window array/splice bursts in both orders and wrap-around', () => {
  // 1. unshift + pop (tail delete then head insert, matching compactArraySplices order).
  const initial100 = { rows: Array.from({ length: 100 }, (_, i) => i) }
  const unshiftPopCommits = Array.from({ length: 20 }, (_, i) => ({
    baseRevision: i,
    revision: i + 1,
    changes: [
      { kind: 'array', op: 'splice', path: ['rows'], start: 99, deleteCount: 1 },
      { kind: 'array', op: 'splice', path: ['rows'], start: 0, deleteCount: 0, items: [1000 + i] },
    ] as WireChange[],
  }))
  const [squashedUnshiftPop] = squashCommitBatch(unshiftPopCommits)
  expect(squashedUnshiftPop.changes).toHaveLength(2)
  let expected1 = initial100
  for (const commit of unshiftPopCommits) expected1 = applyWireChanges(expected1, commit.changes, true)
  expect(applyWireChanges(initial100, squashedUnshiftPop.changes, true)).toEqual(expected1)

  // 2. push + shift in tail-first order (compactArraySplices) and head-first order (draft shift() then push()).
  for (const headFirst of [false, true]) {
    const pushShiftCommits = Array.from({ length: 20 }, (_, i) => ({
      baseRevision: i,
      revision: i + 1,
      changes: (headFirst
        ? [
            { kind: 'array', op: 'splice', path: ['rows'], start: 0, deleteCount: 1 },
            { kind: 'array', op: 'splice', path: ['rows'], start: 99, deleteCount: 0, items: [2000 + i] },
          ]
        : [
            { kind: 'array', op: 'splice', path: ['rows'], start: 100, deleteCount: 0, items: [2000 + i] },
            { kind: 'array', op: 'splice', path: ['rows'], start: 0, deleteCount: 1 },
          ]) as WireChange[],
    }))
    const [squashedPushShift] = squashCommitBatch(pushShiftCommits)
    expect(squashedPushShift.changes).toHaveLength(2)
    let expected = initial100
    for (const commit of pushShiftCommits) expected = applyWireChanges(expected, commit.changes, true)
    expect(applyWireChanges(initial100, squashedPushShift.changes, true)).toEqual(expected)
  }

  // 3. Full wrap-around (more shifts than initial length) stays exact without overlapping corruption.
  const tiny = { rows: [0, 1, 2] }
  const wrapCommits = Array.from({ length: 7 }, (_, i) => ({
    baseRevision: i,
    revision: i + 1,
    changes: [
      { kind: 'array', op: 'splice', path: ['rows'], start: 2, deleteCount: 1 },
      { kind: 'array', op: 'splice', path: ['rows'], start: 0, deleteCount: 0, items: [10 + i] },
    ] as WireChange[],
  }))
  const [squashedWrap] = squashCommitBatch(wrapCommits)
  let expectedWrap = tiny
  for (const commit of wrapCommits) expectedWrap = applyWireChanges(expectedWrap, commit.changes, true)
  expect(applyWireChanges(tiny, squashedWrap.changes, true)).toEqual(expectedWrap)
})

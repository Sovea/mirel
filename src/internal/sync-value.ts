import { MirelError } from './errors'

/**
 * Primitive values allowed in synchronized state, Map keys, Set members, and patch paths.
 */
export type SyncPrimitive = undefined | null | boolean | string | number | bigint

/**
 * Standard JavaScript TypedArray types supported as atomic synchronized values.
 */
export type TypedArrayValue =
  | Int8Array
  | Uint8Array
  | Uint8ClampedArray
  | Int16Array
  | Uint16Array
  | Int32Array
  | Uint32Array
  | Float32Array
  | Float64Array
  | BigInt64Array
  | BigUint64Array

/**
 * Plain object record of synchronized values.
 */
export interface SyncRecord {
  [key: string]: SyncValue
}

/**
 * Union of all runtime values accepted by Mirel's default serialization model.
 */
export type SyncValue =
  | SyncPrimitive
  | SyncRecord
  | SyncValue[]
  | Map<SyncPrimitive, SyncValue>
  | Set<SyncPrimitive>
  | Date
  | RegExp
  | ArrayBuffer
  | DataView
  | TypedArrayValue

/**
 * Path segments used when addressing synchronized state.
 */
export type SyncValuePath = readonly SyncPrimitive[]

/**
 * Compile-time constraint verifying that a type only contains supported SyncValue members.
 */
export type ValidSyncValue<Value> = Value extends
  | SyncPrimitive
  | Date
  | RegExp
  | ArrayBuffer
  | DataView
  | TypedArrayValue
  ? Value
  : Value extends SharedArrayBuffer
    ? never
    : Value extends (...args: never[]) => unknown
      ? never
      : Value extends PromiseLike<unknown>
        ? never
        : Value extends WeakMap<object, unknown> | WeakSet<object>
          ? never
          : Value extends Map<infer Key, infer MapValue>
            ? [Key] extends [SyncPrimitive]
              ? Map<Key, ValidSyncValue<MapValue>>
              : never
            : Value extends ReadonlyMap<infer Key, infer MapValue>
              ? [Key] extends [SyncPrimitive]
                ? ReadonlyMap<Key, ValidSyncValue<MapValue>>
                : never
              : Value extends Set<infer Member>
                ? [Member] extends [SyncPrimitive]
                  ? Set<Member>
                  : never
                : Value extends ReadonlySet<infer Member>
                  ? [Member] extends [SyncPrimitive]
                    ? ReadonlySet<Member>
                    : never
                  : Value extends (infer Item)[]
                    ? ValidSyncValue<Item>[]
                    : Value extends readonly (infer Item)[]
                      ? readonly ValidSyncValue<Item>[]
                      : Value extends object
                        ? { [Key in keyof Value]: Key extends string ? ValidSyncValue<Value[Key]> : never }
                        : never

/**
 * Compile-time constraint for top-level Store state objects (supports interfaces and type aliases).
 */
export type ValidSyncState<State extends object> = State extends
  | readonly unknown[]
  | ReadonlyMap<unknown, unknown>
  | ReadonlySet<unknown>
  | Date
  | RegExp
  | ArrayBuffer
  | SharedArrayBuffer
  | DataView
  | TypedArrayValue
  | ((...args: never[]) => unknown)
  | PromiseLike<unknown>
  | WeakMap<object, unknown>
  | WeakSet<object>
  ? never
  : { [Key in keyof State]: Key extends string ? ValidSyncValue<State[Key]> : never }

const dangerousKeys = new Set(['__proto__', 'prototype', 'constructor'])

type TypedArrayConstructor = new (buffer: ArrayBuffer) => TypedArrayValue

const typedArrayConstructors = new Map<string, TypedArrayConstructor>([
  ['Int8Array', Int8Array],
  ['Uint8Array', Uint8Array],
  ['Uint8ClampedArray', Uint8ClampedArray],
  ['Int16Array', Int16Array],
  ['Uint16Array', Uint16Array],
  ['Int32Array', Int32Array],
  ['Uint32Array', Uint32Array],
  ['Float32Array', Float32Array],
  ['Float64Array', Float64Array],
  ['BigInt64Array', BigInt64Array],
  ['BigUint64Array', BigUint64Array],
])

const Float16ArrayCtor = (globalThis as unknown as { readonly Float16Array?: TypedArrayConstructor })
  .Float16Array
if (typeof Float16ArrayCtor === 'function') {
  typedArrayConstructors.set('Float16Array', Float16ArrayCtor)
}

export interface SyncValueValidationOptions {
  readonly label?: string
  readonly maxDepth?: number
}

const EMPTY_KEY_SET = new Set<PropertyKey>()
const REGEXP_ALLOWED_KEYS = new Set<PropertyKey>(['lastIndex'])

const FAST_FAIL = Symbol('mirel.fast-fail')

function isDangerousKey(key: string): boolean {
  return key === '__proto__' || key === 'prototype' || key === 'constructor'
}

function stackHas(stack: readonly object[], target: object): boolean {
  for (let index = 0; index < stack.length; index += 1) {
    if (stack[index] === target) return true
  }
  return false
}

function readDataFieldFast(object: object, key: PropertyKey): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(object, key)
  if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) {
    throw FAST_FAIL
  }
  return descriptor.value
}

function assertAtomicOwnPropertiesMaybe(
  object: object,
  path: (string | number)[] | undefined,
  allowedKeys = EMPTY_KEY_SET,
): void {
  const keys = Reflect.ownKeys(object)
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index]!
    if (!allowedKeys.has(key)) {
      if (path) fail([...path, String(key)], 'custom properties on atomic values are not supported')
      throw FAST_FAIL
    }
  }
}

function assertArrayBufferViewMaybe(object: ArrayBufferView, path: (string | number)[] | undefined): void {
  if (path) {
    assertArrayBufferView(object, path)
    return
  }
  if (isSharedArrayBuffer(object.buffer)) throw FAST_FAIL
  if (isNodeBuffer(object)) {
    if (Object.getOwnPropertySymbols(object).length > 0) throw FAST_FAIL
    return
  }
  if (object instanceof DataView) {
    if (Object.getPrototypeOf(object) !== DataView.prototype) throw FAST_FAIL
    assertAtomicOwnPropertiesMaybe(object, undefined)
    return
  }
  const Ctor = typedArrayConstructors.get(object.constructor.name)
  if (!Ctor || Object.getPrototypeOf(object) !== Ctor.prototype) throw FAST_FAIL
  if (Object.getOwnPropertySymbols(object).length > 0) throw FAST_FAIL
}

/**
 * Validates that a value conforms to the SyncValue model without cloning it.
 * Rejects cycles, unsupported types, sparse arrays, accessors, and unsafe keys.
 */
export function assertSyncValue(
  value: unknown,
  options: SyncValueValidationOptions = {},
): asserts value is SyncValue {
  if (isSyncPrimitive(value)) return
  const maxDepth = options.maxDepth ?? 1_000
  try {
    validateSyncTree(value, maxDepth, undefined)
  } catch (error) {
    if (error === FAST_FAIL) {
      validateSyncTree(value, maxDepth, [options.label ?? 'value'])
      return
    }
    throw error
  }
}

function validateSyncTree(value: unknown, maxDepth: number, path: (string | number)[] | undefined): void {
  const stack: object[] = []
  let ancestorSet: Set<object> | undefined

  visit(value, 0)

  function reject(reason: string): never {
    if (path) fail(path, reason)
    throw FAST_FAIL
  }

  function enter(object: object): void {
    if (ancestorSet !== undefined) {
      if (ancestorSet.has(object)) reject('contains a circular reference')
      ancestorSet.add(object)
      return
    }
    if (stackHas(stack, object)) reject('contains a circular reference')
    stack.push(object)
    if (stack.length > 16) ancestorSet = new Set(stack)
  }

  function leave(object: object): void {
    if (ancestorSet !== undefined) ancestorSet.delete(object)
    else stack.pop()
  }

  function visit(current: unknown, depth: number): void {
    if (isSyncPrimitive(current)) return
    if (typeof current !== 'object' || current === null) reject(`unsupported ${typeof current}`)
    if (depth > maxDepth) reject(`exceeds maximum depth ${maxDepth}`)

    const object = current as object
    if (Array.isArray(object)) {
      enter(object)
      const length = object.length
      const ownKeys = Reflect.ownKeys(object)
      if (isDensePlainArrayKeys(ownKeys, length)) {
        for (let index = 0; index < length; index += 1) {
          if (path) {
            path.push(index)
            const item = readDataField(object, index, path)
            if (!isSyncPrimitive(item)) visit(item, depth + 1)
            path.pop()
          } else {
            const item = readDataFieldFast(object, index)
            if (!isSyncPrimitive(item)) visit(item, depth + 1)
          }
        }
        leave(object)
        return
      }
      if (!path) throw FAST_FAIL
      assertArrayOwnKeys(object, path, ownKeys)
      for (let index = 0; index < length; index += 1) {
        if (!(index in object)) {
          path.push(index)
          fail(path, 'array holes are not supported')
        }
        path.push(index)
        visit(object[index], depth + 1)
        path.pop()
      }
      leave(object)
      return
    }

    const proto = Object.getPrototypeOf(object)
    if ((proto === Object.prototype || proto === null) && !ArrayBuffer.isView(object)) {
      enter(object)
      const ownKeys = Reflect.ownKeys(object)
      for (let index = 0; index < ownKeys.length; index += 1) {
        const key = ownKeys[index]!
        if (typeof key !== 'string') {
          if (path) {
            path.push(String(key))
            fail(path, 'symbol keys are not supported')
          }
          throw FAST_FAIL
        }
        if (path) {
          path.push(key)
          assertSafePathSegment(key, path)
          const field = readDataField(object, key, path)
          if (!isSyncPrimitive(field)) visit(field, depth + 1)
          path.pop()
        } else {
          if (isDangerousKey(key)) throw FAST_FAIL
          const field = readDataFieldFast(object, key)
          if (!isSyncPrimitive(field)) visit(field, depth + 1)
        }
      }
      leave(object)
      return
    }

    if (object instanceof Date) {
      if (!Number.isFinite(object.getTime())) reject('Date must be valid')
      assertAtomicOwnPropertiesMaybe(object, path)
      return
    }
    if (object instanceof RegExp) {
      if (object.lastIndex !== 0) reject('RegExp.lastIndex must be 0')
      assertAtomicOwnPropertiesMaybe(object, path, REGEXP_ALLOWED_KEYS)
      return
    }
    if (object instanceof ArrayBuffer) {
      assertAtomicOwnPropertiesMaybe(object, path)
      return
    }
    if (ArrayBuffer.isView(object)) {
      assertArrayBufferViewMaybe(object, path)
      return
    }
    if (object instanceof Map) {
      enter(object)
      assertAtomicOwnPropertiesMaybe(object, path)
      let index = 0
      for (const [key, mapValue] of object) {
        if (!isSyncPrimitive(key)) {
          if (path) {
            path.push(`map-key:${index}`)
            fail(path, 'Map keys must be primitive')
          }
          throw FAST_FAIL
        }
        if (!isSyncPrimitive(mapValue)) {
          if (path) {
            path.push(`map:${String(key)}`)
            visit(mapValue, depth + 1)
            path.pop()
          } else {
            visit(mapValue, depth + 1)
          }
        }
        index += 1
      }
      leave(object)
      return
    }
    if (object instanceof Set) {
      enter(object)
      assertAtomicOwnPropertiesMaybe(object, path)
      let index = 0
      for (const member of object) {
        if (!isSyncPrimitive(member)) {
          if (path) {
            path.push(`set:${index}`)
            fail(path, 'Set members must be primitive')
          }
          throw FAST_FAIL
        }
        index += 1
      }
      leave(object)
      return
    }
    if (isSharedArrayBuffer(object)) reject('SharedArrayBuffer is not supported')
    if (object instanceof WeakMap || object instanceof WeakSet) reject('weak collections are not supported')
    if (object instanceof Promise) reject('Promise is not supported')
    reject('class instances and non-standard prototypes are not supported')
  }
}

/**
 * Validates and deep-clones a SyncValue into an independent tree in a single traversal.
 * Rejects circular references while splitting non-cyclic shared references (DAGs) into
 * independent copies so shared immutable constants remain ergonomic without aliasing state.
 * Normalizes null-prototype objects into plain objects and Node.js Buffers into tightly sliced Uint8Arrays.
 */
export function cloneSyncTree<T>(value: T, options: SyncValueValidationOptions | string = {}): T {
  if (isSyncPrimitive(value)) return value
  const resolved = typeof options === 'string' ? { label: options } : options
  const maxDepth = resolved.maxDepth ?? 1_000
  try {
    return cloneSyncValue(value, maxDepth, undefined) as T
  } catch (error) {
    if (error === FAST_FAIL) {
      return cloneSyncValue(value, maxDepth, [resolved.label ?? 'value']) as T
    }
    throw error
  }
}

function cloneSyncValue(value: unknown, maxDepth: number, path: (string | number)[] | undefined): unknown {
  const stack: object[] = []
  let ancestorSet: Set<object> | undefined

  return clone(value, 0)

  function reject(reason: string): never {
    if (path) fail(path, reason)
    throw FAST_FAIL
  }

  function enter(object: object): void {
    if (ancestorSet !== undefined) {
      if (ancestorSet.has(object)) reject('contains a circular reference')
      ancestorSet.add(object)
      return
    }
    if (stackHas(stack, object)) reject('contains a circular reference')
    stack.push(object)
    if (stack.length > 16) ancestorSet = new Set(stack)
  }

  function leave(object: object): void {
    if (ancestorSet !== undefined) ancestorSet.delete(object)
    else stack.pop()
  }

  function clone(current: unknown, depth: number): unknown {
    if (isSyncPrimitive(current)) return current
    if (typeof current !== 'object' || current === null) reject(`unsupported ${typeof current}`)
    if (depth > maxDepth) reject(`exceeds maximum depth ${maxDepth}`)

    const object = current as object
    if (Array.isArray(object)) {
      enter(object)
      const length = object.length
      const ownKeys = Reflect.ownKeys(object)
      const copy = new Array<unknown>(length)
      if (isDensePlainArrayKeys(ownKeys, length)) {
        for (let index = 0; index < length; index += 1) {
          if (path) {
            path.push(index)
            const item = readDataField(object, index, path)
            copy[index] = isSyncPrimitive(item) ? item : clone(item, depth + 1)
            path.pop()
          } else {
            const item = readDataFieldFast(object, index)
            copy[index] = isSyncPrimitive(item) ? item : clone(item, depth + 1)
          }
        }
        leave(object)
        return copy
      }
      if (!path) throw FAST_FAIL
      assertArrayOwnKeys(object, path, ownKeys)
      for (let index = 0; index < length; index += 1) {
        if (!(index in object)) {
          path.push(index)
          fail(path, 'array holes are not supported')
        }
        path.push(index)
        copy[index] = clone(object[index], depth + 1)
        path.pop()
      }
      leave(object)
      return copy
    }

    const proto = Object.getPrototypeOf(object)
    if ((proto === Object.prototype || proto === null) && !ArrayBuffer.isView(object)) {
      enter(object)
      const ownKeys = Reflect.ownKeys(object)
      const copy: Record<string, unknown> = {}
      for (let index = 0; index < ownKeys.length; index += 1) {
        const key = ownKeys[index]!
        if (typeof key !== 'string') {
          if (path) {
            path.push(String(key))
            fail(path, 'symbol keys are not supported')
          }
          throw FAST_FAIL
        }
        if (path) {
          path.push(key)
          assertSafePathSegment(key, path)
          const field = readDataField(object, key, path)
          copy[key] = isSyncPrimitive(field) ? field : clone(field, depth + 1)
          path.pop()
        } else {
          if (isDangerousKey(key)) throw FAST_FAIL
          const field = readDataFieldFast(object, key)
          copy[key] = isSyncPrimitive(field) ? field : clone(field, depth + 1)
        }
      }
      leave(object)
      return copy
    }

    if (object instanceof Date) {
      const time = object.getTime()
      if (!Number.isFinite(time)) reject('Date must be valid')
      assertAtomicOwnPropertiesMaybe(object, path)
      return new Date(time)
    }
    if (object instanceof RegExp) {
      if (object.lastIndex !== 0) reject('RegExp.lastIndex must be 0')
      assertAtomicOwnPropertiesMaybe(object, path, REGEXP_ALLOWED_KEYS)
      return new RegExp(object.source, object.flags)
    }
    if (object instanceof ArrayBuffer) {
      assertAtomicOwnPropertiesMaybe(object, path)
      return object.slice(0)
    }
    if (ArrayBuffer.isView(object)) {
      assertArrayBufferViewMaybe(object, path)
      const sliced = (object.buffer as ArrayBuffer).slice(
        object.byteOffset,
        object.byteOffset + object.byteLength,
      )
      if (object instanceof DataView) return new DataView(sliced)
      if (isNodeBuffer(object)) return new Uint8Array(sliced)
      const Ctor = typedArrayConstructors.get(object.constructor.name)
      if (!Ctor) reject(`unsupported ArrayBuffer view ${object.constructor.name}`)
      return new Ctor(sliced)
    }
    if (object instanceof Map) {
      enter(object)
      assertAtomicOwnPropertiesMaybe(object, path)
      const copy = new Map<SyncPrimitive, unknown>()
      let index = 0
      for (const [key, mapValue] of object) {
        if (!isSyncPrimitive(key)) {
          if (path) {
            path.push(`map-key:${index}`)
            fail(path, 'Map keys must be primitive')
          }
          throw FAST_FAIL
        }
        if (isSyncPrimitive(mapValue)) {
          copy.set(key, mapValue)
        } else if (path) {
          path.push(`map:${String(key)}`)
          copy.set(key, clone(mapValue, depth + 1))
          path.pop()
        } else {
          copy.set(key, clone(mapValue, depth + 1))
        }
        index += 1
      }
      leave(object)
      return copy
    }
    if (object instanceof Set) {
      enter(object)
      assertAtomicOwnPropertiesMaybe(object, path)
      const copy = new Set<SyncPrimitive>()
      let index = 0
      for (const member of object) {
        if (!isSyncPrimitive(member)) {
          if (path) {
            path.push(`set:${index}`)
            fail(path, 'Set members must be primitive')
          }
          throw FAST_FAIL
        }
        copy.add(member)
        index += 1
      }
      leave(object)
      return copy
    }
    if (isSharedArrayBuffer(object)) reject('SharedArrayBuffer is not supported')
    if (object instanceof WeakMap || object instanceof WeakSet) reject('weak collections are not supported')
    if (object instanceof Promise) reject('Promise is not supported')
    reject('class instances and non-standard prototypes are not supported')
  }
}

export function assertSafePathSegment(segment: unknown, path: readonly (string | number)[] = []): void {
  if (!isSyncPrimitive(segment)) {
    fail(path, 'patch paths may only contain primitive segments')
  }
  if (typeof segment === 'string' && dangerousKeys.has(segment)) {
    fail(path, `unsafe path segment "${segment}"`)
  }
}

export function isSyncPrimitive(value: unknown): value is SyncPrimitive {
  return (
    value === null ||
    value === undefined ||
    typeof value === 'boolean' ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'bigint'
  )
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function assertArrayBufferView(object: ArrayBufferView, path: readonly (string | number)[]): void {
  if (isSharedArrayBuffer(object.buffer)) fail(path, 'views backed by SharedArrayBuffer are not supported')
  if (isNodeBuffer(object)) {
    const symbols = Object.getOwnPropertySymbols(object)
    if (symbols.length > 0) {
      fail([...path, String(symbols[0])], 'custom properties on atomic values are not supported')
    }
    return
  }
  if (object instanceof DataView) {
    if (Object.getPrototypeOf(object) !== DataView.prototype) {
      fail(path, 'subclassed DataView instances are not supported')
    }
    assertAtomicOwnProperties(object, path)
    return
  }
  const Ctor = typedArrayConstructors.get(object.constructor.name)
  if (!Ctor || Object.getPrototypeOf(object) !== Ctor.prototype) {
    fail(path, `unsupported ArrayBuffer view ${object.constructor.name}`)
  }
  // Avoid Reflect.ownKeys() on TypedArrays, which materializes O(length) index key strings in V8.
  // Cloning always constructs a fresh standard TypedArray view over a tightly sliced ArrayBuffer.
  const symbols = Object.getOwnPropertySymbols(object)
  if (symbols.length > 0) {
    fail([...path, String(symbols[0])], 'custom properties on atomic values are not supported')
  }
}

function isNodeBuffer(value: ArrayBufferView): boolean {
  const BufferCtor = (
    globalThis as {
      readonly Buffer?: {
        readonly isBuffer?: (candidate: unknown) => boolean
        readonly prototype?: object
      }
    }
  ).Buffer
  if (!BufferCtor || typeof BufferCtor.isBuffer !== 'function' || !BufferCtor.isBuffer(value)) {
    return false
  }
  // Accept genuine Node.js Buffer instances only; reject custom subclasses.
  return Object.getPrototypeOf(value) === BufferCtor.prototype
}

export function assertArrayShape(object: readonly unknown[], label: string): void {
  const ownKeys = Reflect.ownKeys(object)
  if (isDensePlainArrayKeys(ownKeys, object.length)) {
    try {
      for (let index = 0; index < object.length; index += 1) {
        readDataFieldFast(object, index)
      }
      return
    } catch (error) {
      if (error !== FAST_FAIL) throw error
      const path: (string | number)[] = [label]
      for (let index = 0; index < object.length; index += 1) {
        path.push(index)
        readDataField(object, index, path)
        path.pop()
      }
      return
    }
  }
  const path: (string | number)[] = [label]
  assertArrayOwnKeys(object, path, ownKeys)
  for (let index = 0; index < object.length; index += 1) {
    if (!(index in object)) {
      path.push(index)
      fail(path, 'array holes are not supported')
    }
  }
}

// Per OrdinaryOwnPropertyKeys, dense arrays without custom or symbol keys have exact keys [0..length-1, 'length'].
function isDensePlainArrayKeys(ownKeys: readonly PropertyKey[], length: number): boolean {
  return ownKeys.length === length + 1 && ownKeys[length] === 'length'
}

function assertArrayOwnKeys(
  object: readonly unknown[],
  path: (string | number)[],
  ownKeys: readonly PropertyKey[] = Reflect.ownKeys(object),
): void {
  for (const key of ownKeys) {
    if (key === 'length') continue
    if (typeof key === 'symbol' || !isArrayIndex(key, object.length)) {
      path.push(String(key))
      fail(path, 'custom array properties are not supported')
    }
    path.push(Number(key))
    readDataField(object, key, path)
    path.pop()
  }
}

function readDataField(object: object, key: PropertyKey, path: readonly (string | number)[]): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(object, key)
  if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) {
    fail(path, 'accessors and non-enumerable fields are not supported')
  }
  return descriptor.value
}

function assertAtomicOwnProperties(
  object: object,
  path: readonly (string | number)[],
  allowedKeys = EMPTY_KEY_SET,
): void {
  for (const key of Reflect.ownKeys(object)) {
    if (allowedKeys.has(key)) continue
    fail([...path, String(key)], 'custom properties on atomic values are not supported')
  }
}

function isArrayIndex(key: PropertyKey, length: number): key is string {
  if (typeof key !== 'string' || key.length === 0) return false
  const first = key.charCodeAt(0)
  if (first === 48) return key.length === 1 && length > 0
  if (first < 49 || first > 57) return false
  for (let index = 1; index < key.length; index += 1) {
    const code = key.charCodeAt(index)
    if (code < 48 || code > 57) return false
  }
  const parsed = Number(key)
  return Number.isSafeInteger(parsed) && parsed < length
}

function isSharedArrayBuffer(value: unknown): boolean {
  return typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer
}

function fail(path: readonly (string | number)[], reason: string): never {
  throw new MirelError('INVALID_SYNC_VALUE', `${formatPath(path)} ${reason}.`)
}

function formatPath(path: readonly (string | number)[]): string {
  return path.reduce<string>((result, segment, index) => {
    if (typeof segment === 'number') return `${result}[${segment}]`
    return index === 0 ? segment : `${result}.${segment}`
  }, '')
}

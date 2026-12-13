import { MirelError } from './errors'
import {
  type SyncPrimitive,
  assertArrayShape,
  assertSafePathSegment,
  assertSyncValue,
  cloneSyncTree,
  isPlainObject,
  isSyncPrimitive,
} from './sync-value'

export type WirePathSegment = SyncPrimitive

/**
 * Engine-independent semantic change representation transmitted in versioned Commits.
 * Kept package-private so wire evolution never leaks internal capture engine types.
 */
export type WireChange =
  | {
      readonly kind: 'prop'
      readonly op: 'set'
      readonly path: readonly WirePathSegment[]
      readonly value: unknown
    }
  | { readonly kind: 'prop'; readonly op: 'delete'; readonly path: readonly WirePathSegment[] }
  | {
      readonly kind: 'array'
      readonly op: 'set'
      readonly path: readonly WirePathSegment[]
      readonly value: unknown
    }
  | {
      readonly kind: 'array'
      readonly op: 'splice'
      readonly path: readonly WirePathSegment[]
      readonly start: number
      readonly deleteCount: number
      readonly items?: readonly unknown[]
    }
  | {
      readonly kind: 'map'
      readonly op: 'set'
      readonly path: readonly WirePathSegment[]
      readonly value: unknown
    }
  | { readonly kind: 'map'; readonly op: 'delete'; readonly path: readonly WirePathSegment[] }
  | {
      readonly kind: 'set'
      readonly op: 'add'
      readonly path: readonly WirePathSegment[]
      readonly value: SyncPrimitive
    }
  | {
      readonly kind: 'set'
      readonly op: 'delete'
      readonly path: readonly WirePathSegment[]
      readonly value: SyncPrimitive
    }
  | {
      readonly kind: 'string'
      readonly op: 'append'
      readonly path: readonly WirePathSegment[]
      readonly value: string
    }

const STRING_APPEND_MIN_PREFIX = 32
// Tracks Main-compiled writes to keys already present in the prior state so batch
// coalescing can prune overwritten replacements without preserving an insertion-order anchor.
const existingKeyWrites = new WeakSet<WireChange>()

export interface MutativePatchLike {
  readonly op: 'add' | 'replace' | 'remove'
  readonly path: readonly WirePathSegment[]
  readonly value?: unknown
}

export interface CompiledWireChanges {
  readonly changes: WireChange[]
  readonly hasNonPrimitiveValues: boolean
}

/**
 * Translates Mutative patches into semantic, validated, tree-cloned WireChanges.
 * Compacts array length-changing operations (push/pop/shift/unshift/splice) into
 * minimal splice changes so prepends/removals never retransmit an entire array.
 */
export function compileWireChanges(
  previousState: object,
  nextState: object,
  patches: readonly MutativePatchLike[],
): CompiledWireChanges {
  // A root scalar replacement needs neither array grouping nor container resolution.
  const first = patches[0]
  if (
    patches.length === 1 &&
    first.op === 'replace' &&
    Array.isArray(first.path) &&
    first.path.length === 1 &&
    typeof first.path[0] === 'string' &&
    Object.hasOwn(first, 'value') &&
    isSyncPrimitive(first.value)
  ) {
    const key = first.path[0]
    assertSafePathSegment(key, ['patches[0].path', 0])
    const append =
      typeof first.value === 'string'
        ? tryCompactStringAppend(previousState, first.path, first.value)
        : undefined
    if (append) {
      return { changes: [append], hasNonPrimitiveValues: false }
    }
    const change: WireChange = { kind: 'prop', op: 'set', path: [key], value: first.value }
    if (Object.prototype.hasOwnProperty.call(previousState, key)) {
      existingKeyWrites.add(change)
    }
    return {
      changes: [change],
      hasNonPrimitiveValues: false,
    }
  }

  const changes: WireChange[] = []
  let hasNonPrimitiveValues = false

  // Group direct array mutations by parent path so shift/unshift/splice compact cleanly.
  const arrayBuckets = new Map<
    string,
    {
      readonly arrPath: readonly WirePathSegment[]
      readonly directPatches: { readonly patch: MutativePatchLike; readonly index: number }[]
    }
  >()

  const compactedArrayKeys = new Set<string>()
  const pendingEntries: Array<
    | { readonly kind: 'direct'; readonly patch: MutativePatchLike; readonly patchIndex: number }
    | { readonly kind: 'array-bucket'; readonly key: string }
  > = []

  for (const [patchIndex, patch] of patches.entries()) {
    assertWirePath(patch.path, `patches[${patchIndex}].path`)
    const parentPath = patch.path.slice(0, -1)
    const prevParent = resolveContainer(previousState, parentPath)
    const nextParent = resolveContainer(nextState, parentPath)
    const container = nextParent ?? prevParent

    if (Array.isArray(container)) {
      const key = pathKey(parentPath)
      let bucket = arrayBuckets.get(key)
      if (!bucket) {
        bucket = { arrPath: parentPath, directPatches: [] }
        arrayBuckets.set(key, bucket)
        pendingEntries.push({ kind: 'array-bucket', key })
      }
      bucket.directPatches.push({ patch, index: patchIndex })
      continue
    }

    pendingEntries.push({ kind: 'direct', patch, patchIndex })
  }

  // Determine which arrays benefit from prefix/suffix + shifted-run splice compaction.
  const fullSpliceArrays = new Map<
    string,
    { readonly arrPath: readonly WirePathSegment[]; readonly changes: readonly WireChange[] }
  >()
  for (const [key, bucket] of arrayBuckets) {
    const prevArr = resolveContainer(previousState, bucket.arrPath)
    const nextArr = resolveContainer(nextState, bucket.arrPath)
    if (!Array.isArray(prevArr) || !Array.isArray(nextArr)) continue

    const allIntegerTargets = bucket.directPatches.every((entry) =>
      isNonNegativeInteger(entry.patch.path[entry.patch.path.length - 1]),
    )
    if (!allIntegerTargets) continue

    if (prevArr.length !== nextArr.length) {
      const hasReplace = bucket.directPatches.some((entry) => entry.patch.op === 'replace')
      if (!hasReplace) {
        const allTailAdd = bucket.directPatches.every(
          (entry, idx) =>
            entry.patch.op === 'add' &&
            entry.patch.path[entry.patch.path.length - 1] === prevArr.length + idx,
        )
        if (allTailAdd) continue

        const allTailRemove = bucket.directPatches.every(
          (entry, idx) =>
            entry.patch.op === 'remove' &&
            entry.patch.path[entry.patch.path.length - 1] === prevArr.length - 1 - idx,
        )
        if (allTailRemove) continue
      }

      const compacted = compactArraySplices(bucket.arrPath, prevArr, nextArr)
      if (compacted) {
        fullSpliceArrays.set(key, { arrPath: bucket.arrPath, changes: compacted.changes })
        compactedArrayKeys.add(key)
        if (compacted.hasNonPrimitive) hasNonPrimitiveValues = true
      }
    } else if (bucket.directPatches.length >= 3) {
      const compacted = compactArraySplices(bucket.arrPath, prevArr, nextArr, bucket.directPatches.length)
      if (compacted) {
        fullSpliceArrays.set(key, { arrPath: bucket.arrPath, changes: compacted.changes })
        compactedArrayKeys.add(key)
        if (compacted.hasNonPrimitive) hasNonPrimitiveValues = true
      }
    }
  }

  for (const entry of pendingEntries) {
    if (entry.kind === 'array-bucket') {
      const fullSplice = fullSpliceArrays.get(entry.key)
      if (fullSplice) {
        changes.push(...fullSplice.changes)
        continue
      }

      const bucket = arrayBuckets.get(entry.key)
      if (!bucket) continue
      if (isCoveredByCompactedArray(bucket.arrPath, compactedArrayKeys)) continue

      const prevArr = resolveContainer(previousState, bucket.arrPath)
      const nextArr = resolveContainer(nextState, bucket.arrPath)
      if (Array.isArray(prevArr) && Array.isArray(nextArr) && prevArr.length !== nextArr.length) {
        if (nextArr.length > prevArr.length) {
          const added = nextArr.slice(prevArr.length).map((item, idx) => {
            if (!isSyncPrimitive(item)) hasNonPrimitiveValues = true
            return cloneSyncTree(item, `patches[${entry.key}].push[${idx}]`)
          })
          changes.push({
            kind: 'array',
            op: 'splice',
            path: [...bucket.arrPath],
            start: prevArr.length,
            deleteCount: 0,
            items: added,
          })
        } else {
          changes.push({
            kind: 'array',
            op: 'splice',
            path: [...bucket.arrPath],
            start: nextArr.length,
            deleteCount: prevArr.length - nextArr.length,
          })
        }
        continue
      }

      for (const { patch, index } of bucket.directPatches) {
        if (patch.op !== 'replace' && patch.op !== 'add') {
          throw new MirelError('SYNC_FAILED', `Unexpected array patch op "${patch.op}".`)
        }
        if (!Object.prototype.hasOwnProperty.call(patch, 'value')) {
          throw new MirelError('SYNC_FAILED', `${patch.op} change is missing a value.`)
        }
        if (patch.op === 'replace' && typeof patch.value === 'string') {
          const appended = tryCompactStringAppend(previousState, patch.path, patch.value)
          if (appended) {
            changes.push(appended)
            continue
          }
        }
        if (!isSyncPrimitive(patch.value)) hasNonPrimitiveValues = true
        changes.push({
          kind: 'array',
          op: 'set',
          path: [...patch.path],
          value: cloneSyncTree(patch.value, `patches[${index}].value`),
        })
      }
      continue
    }

    const { patch, patchIndex } = entry
    if (isCoveredByCompactedArray(patch.path.slice(0, -1), compactedArrayKeys)) continue

    const parentPath = patch.path.slice(0, -1)
    const prevParent = resolveContainer(previousState, parentPath)
    const nextParent = resolveContainer(nextState, parentPath)
    const container = nextParent ?? prevParent

    if (container instanceof Set) {
      if (!Object.prototype.hasOwnProperty.call(patch, 'value') || !isSyncPrimitive(patch.value)) {
        throw new MirelError(
          'INVALID_SYNC_VALUE',
          `patches[${patchIndex}].value Set members must be primitive.`,
        )
      }
      if (patch.op === 'add') {
        changes.push({ kind: 'set', op: 'add', path: parentPath, value: patch.value })
      } else if (patch.op === 'remove') {
        changes.push({ kind: 'set', op: 'delete', path: parentPath, value: patch.value })
      } else {
        throw new MirelError('SYNC_FAILED', `Unsupported Set patch op "${patch.op}".`)
      }
      continue
    }

    if (container instanceof Map) {
      if (patch.op === 'remove') {
        changes.push({ kind: 'map', op: 'delete', path: [...patch.path] })
      } else if (patch.op === 'add' || patch.op === 'replace') {
        if (!Object.prototype.hasOwnProperty.call(patch, 'value')) {
          throw new MirelError('SYNC_FAILED', `${patch.op} change is missing a value.`)
        }
        if (patch.op === 'replace' && typeof patch.value === 'string') {
          const appended = tryCompactStringAppend(previousState, patch.path, patch.value)
          if (appended) {
            changes.push(appended)
            continue
          }
        }
        if (patch.op === 'replace' && Array.isArray(patch.value)) {
          const prevVal = resolveContainer(previousState, patch.path)
          const nextVal = resolveContainer(nextState, patch.path)
          if (Array.isArray(prevVal) && Array.isArray(nextVal) && prevVal.length > 0 && nextVal.length > 0) {
            assertArrayShape(nextVal, `patches[${patchIndex}].value`)
            const compacted = compactArraySplices(patch.path, prevVal, nextVal, nextVal.length)
            if (compacted) {
              changes.push(...compacted.changes)
              compactedArrayKeys.add(pathKey(patch.path))
              if (compacted.hasNonPrimitive) hasNonPrimitiveValues = true
              continue
            }
          }
        }
        if (!isSyncPrimitive(patch.value)) hasNonPrimitiveValues = true
        const mapChange: WireChange = {
          kind: 'map',
          op: 'set',
          path: [...patch.path],
          value: cloneSyncTree(patch.value, `patches[${patchIndex}].value`),
        }
        if (
          patch.op === 'replace' &&
          prevParent instanceof Map &&
          prevParent.has(patch.path[patch.path.length - 1])
        ) {
          existingKeyWrites.add(mapChange)
        }
        changes.push(mapChange)
      } else {
        throw new MirelError('SYNC_FAILED', `Unsupported Map patch op "${String(patch.op)}".`)
      }
      continue
    }

    if (patch.op === 'remove') {
      changes.push({ kind: 'prop', op: 'delete', path: [...patch.path] })
    } else if (patch.op === 'add' || patch.op === 'replace') {
      if (!Object.prototype.hasOwnProperty.call(patch, 'value')) {
        throw new MirelError('SYNC_FAILED', `${patch.op} change is missing a value.`)
      }
      if (patch.op === 'replace' && typeof patch.value === 'string') {
        const appended = tryCompactStringAppend(previousState, patch.path, patch.value)
        if (appended) {
          changes.push(appended)
          continue
        }
      }
      if (patch.op === 'replace' && Array.isArray(patch.value)) {
        const prevVal = resolveContainer(previousState, patch.path)
        const nextVal = resolveContainer(nextState, patch.path)
        if (Array.isArray(prevVal) && Array.isArray(nextVal) && prevVal.length > 0 && nextVal.length > 0) {
          assertArrayShape(nextVal, `patches[${patchIndex}].value`)
          const compacted = compactArraySplices(patch.path, prevVal, nextVal, nextVal.length)
          if (compacted) {
            changes.push(...compacted.changes)
            compactedArrayKeys.add(pathKey(patch.path))
            if (compacted.hasNonPrimitive) hasNonPrimitiveValues = true
            continue
          }
        }
      }
      if (!isSyncPrimitive(patch.value)) hasNonPrimitiveValues = true
      const propChange: WireChange = {
        kind: 'prop',
        op: 'set',
        path: [...patch.path],
        value: cloneSyncTree(patch.value, `patches[${patchIndex}].value`),
      }
      const propKey = patch.path[patch.path.length - 1]
      if (
        patch.op === 'replace' &&
        typeof propKey === 'string' &&
        isPlainObject(prevParent) &&
        Object.prototype.hasOwnProperty.call(prevParent, propKey)
      ) {
        existingKeyWrites.add(propChange)
      }
      changes.push(propChange)
    } else {
      throw new MirelError('SYNC_FAILED', `Unsupported patch operation "${String(patch.op)}".`)
    }
  }

  return { changes, hasNonPrimitiveValues }
}

/**
 * Fast-path compiler for shallow partial updates (`set({ a: 1, b: 2 })`).
 * Bypasses Mutative Proxy creation while emitting exact semantic WireChanges,
 * including `string/append` suffix compaction and shifted `array/splice` compaction.
 */
export function compilePartialWireChanges<State extends object>(
  previousState: State,
  partial: Record<string, unknown>,
): { readonly changes: WireChange[]; readonly nextState: State } | undefined {
  if (!isPlainObject(partial)) {
    throw new MirelError(
      'INVALID_RECIPE',
      'set() requires a plain partial state object or a synchronous draft recipe function.',
    )
  }

  if (Object.getOwnPropertySymbols(partial).length > 0) {
    throw new MirelError('INVALID_SYNC_VALUE', 'set() partial object must not contain symbol keys.')
  }

  const keys = Object.keys(partial)
  if (keys.length === 0) return undefined

  const changes: WireChange[] = []
  let nextRecord: Record<string, unknown> | undefined
  const prevRecord = previousState as Record<string, unknown>

  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!
    assertSafePathSegment(key, ['set', 'partial'])
    const descriptor = Object.getOwnPropertyDescriptor(partial, key)
    if (descriptor && (descriptor.get || descriptor.set)) {
      throw new MirelError('INVALID_SYNC_VALUE', `set.${key} must not be an accessor property.`)
    }

    const nextValue = partial[key]
    const hadKey = Object.prototype.hasOwnProperty.call(prevRecord, key)
    const prevValue = prevRecord[key]
    if (hadKey && Object.is(prevValue, nextValue)) continue

    if (!nextRecord) {
      nextRecord = { ...prevRecord }
    }

    const suffix = hadKey && typeof nextValue === 'string' ? appendedSuffix(prevValue, nextValue) : undefined
    if (suffix !== undefined) {
      changes.push({ kind: 'string', op: 'append', path: [key], value: suffix })
      nextRecord[key] = nextValue
      continue
    }

    if (
      hadKey &&
      Array.isArray(prevValue) &&
      Array.isArray(nextValue) &&
      prevValue.length > 0 &&
      nextValue.length > 0
    ) {
      assertArrayShape(nextValue, `set.${key}`)
      const compacted = compactArraySplices([key], prevValue, nextValue, nextValue.length)
      if (compacted) {
        changes.push(...compacted.changes)
        const nextArr = prevValue.slice()
        for (const change of compacted.changes) {
          if (change.kind === 'array' && change.op === 'splice') {
            if (change.items && change.items.length > 0) {
              spliceItems(nextArr, change.start, change.deleteCount, change.items)
            } else {
              nextArr.splice(change.start, change.deleteCount)
            }
          }
        }
        nextRecord[key] = nextArr
        continue
      }
    }

    const cloned = isSyncPrimitive(nextValue) ? nextValue : cloneSyncTree(nextValue, `set.${key}`)
    const propChange: WireChange = { kind: 'prop', op: 'set', path: [key], value: cloned }
    if (hadKey) existingKeyWrites.add(propChange)
    changes.push(propChange)
    nextRecord[key] = cloned
  }

  if (changes.length === 0 || !nextRecord) return undefined
  return { changes, nextState: nextRecord as State }
}

/**
 * Validates WireChanges received over IPC without traversing untouched state.
 */
export function assertWireChanges(changes: unknown): asserts changes is WireChange[] {
  assertWireChangesInternal(changes, true)
}

function assertWireChangesInternal(
  changes: unknown,
  validateValues: boolean,
): asserts changes is WireChange[] {
  if (!Array.isArray(changes)) throw new MirelError('INVALID_MESSAGE', 'changes must be an array.')
  for (let index = 0; index < changes.length; index += 1) {
    const value = changes[index]
    if (!isRecord(value)) throw new MirelError('INVALID_MESSAGE', `changes[${index}] must be an object.`)
    assertWirePath(value.path, `changes[${index}].path`)

    switch (value.kind) {
      case 'prop': {
        const lastSegment = value.path[value.path.length - 1]
        if (typeof lastSegment !== 'string') {
          throw new MirelError('INVALID_MESSAGE', `changes[${index}].path property key must be a string.`)
        }
        if (value.op === 'set') {
          if (!Object.prototype.hasOwnProperty.call(value, 'value')) {
            throw new MirelError('INVALID_MESSAGE', `changes[${index}] is missing value.`)
          }
          if (validateValues) assertSyncValue(value.value, { label: `changes[${index}].value` })
        } else if (value.op !== 'delete') {
          throw new MirelError('INVALID_MESSAGE', `changes[${index}].op is invalid.`)
        }
        break
      }
      case 'array': {
        if (value.op === 'set') {
          const lastSegment = value.path[value.path.length - 1]
          if (!isNonNegativeInteger(lastSegment)) {
            throw new MirelError(
              'INVALID_MESSAGE',
              `changes[${index}].path array index must be a non-negative integer.`,
            )
          }
          if (!Object.prototype.hasOwnProperty.call(value, 'value')) {
            throw new MirelError('INVALID_MESSAGE', `changes[${index}] is missing value.`)
          }
          if (validateValues) assertSyncValue(value.value, { label: `changes[${index}].value` })
        } else if (value.op === 'splice') {
          if (!isNonNegativeInteger(value.start) || !isNonNegativeInteger(value.deleteCount)) {
            throw new MirelError('INVALID_MESSAGE', `changes[${index}] splice bounds are invalid.`)
          }
          if (value.items !== undefined) {
            if (!Array.isArray(value.items)) {
              throw new MirelError('INVALID_MESSAGE', `changes[${index}].items must be an array.`)
            }
            for (let itemIndex = 0; itemIndex < value.items.length; itemIndex += 1) {
              if (!(itemIndex in value.items)) {
                throw new MirelError(
                  'INVALID_SYNC_VALUE',
                  `changes[${index}].items[${itemIndex}] array holes are not supported.`,
                )
              }
              if (validateValues) {
                assertSyncValue(value.items[itemIndex], { label: `changes[${index}].items[${itemIndex}]` })
              }
            }
          }
        } else {
          throw new MirelError('INVALID_MESSAGE', `changes[${index}].op is invalid.`)
        }
        break
      }
      case 'map': {
        if (value.op === 'set') {
          if (!Object.prototype.hasOwnProperty.call(value, 'value')) {
            throw new MirelError('INVALID_MESSAGE', `changes[${index}] is missing value.`)
          }
          if (validateValues) assertSyncValue(value.value, { label: `changes[${index}].value` })
        } else if (value.op !== 'delete') {
          throw new MirelError('INVALID_MESSAGE', `changes[${index}].op is invalid.`)
        }
        break
      }
      case 'set': {
        if (value.op !== 'add' && value.op !== 'delete') {
          throw new MirelError('INVALID_MESSAGE', `changes[${index}].op is invalid.`)
        }
        if (!Object.prototype.hasOwnProperty.call(value, 'value') || !isSyncPrimitive(value.value)) {
          throw new MirelError('INVALID_SYNC_VALUE', `changes[${index}].value Set members must be primitive.`)
        }
        break
      }
      case 'string': {
        if (value.op !== 'append') {
          throw new MirelError('INVALID_MESSAGE', `changes[${index}].op is invalid.`)
        }
        if (typeof value.value !== 'string' || value.value.length === 0) {
          throw new MirelError(
            'INVALID_MESSAGE',
            `changes[${index}].value must be a non-empty string suffix.`,
          )
        }
        break
      }
      default:
        throw new MirelError('INVALID_MESSAGE', `changes[${index}].kind is invalid.`)
    }
  }
}

interface DeadPathNode {
  dead: boolean
  children?: Map<WirePathSegment, DeadPathNode>
  deleted?: boolean
  nextWrite?: DeadPathNode
  orderAnchor?: { readonly commitIdx: number; readonly changeIdx: number }
}

/**
 * Prunes unconditionally superseded WireChanges across a contiguous Commit batch while
 * preserving every Commit's exact revision, order, and metadata.
 *
 * Only state-independent overwrites/deletes mark a path dead so partial-batch replay
 * (starting from any intermediate revision) always produces the exact same final state.
 */
export function coalesceCommitBatch<CommitLike extends { readonly changes: readonly WireChange[] }>(
  commits: readonly CommitLike[],
): readonly CommitLike[] {
  return coalesceCommitBatchInternal(commits, false)
}

function coalesceCommitBatchInternal<CommitLike extends { readonly changes: readonly WireChange[] }>(
  commits: readonly CommitLike[],
  stripAnchorValues: boolean,
): readonly CommitLike[] {
  if (commits.length <= 1) return commits

  const root: DeadPathNode = { dead: false }
  let dropped: (Set<number> | undefined)[] | undefined
  let anchors: (Set<number> | undefined)[] | undefined
  const markDropped = (commitIdx: number, changeIdx: number): void => {
    dropped ??= new Array<Set<number> | undefined>(commits.length)
    let set = dropped[commitIdx]
    if (!set) {
      set = new Set()
      dropped[commitIdx] = set
    }
    set.add(changeIdx)
  }
  const markAnchor = (commitIdx: number, changeIdx: number): void => {
    anchors ??= new Array<Set<number> | undefined>(commits.length)
    let set = anchors[commitIdx]
    if (!set) {
      set = new Set()
      anchors[commitIdx] = set
    }
    set.add(changeIdx)
  }

  for (let commitIdx = commits.length - 1; commitIdx >= 0; commitIdx -= 1) {
    const changes = commits[commitIdx].changes
    if (changes.length === 0) continue

    for (let changeIdx = changes.length - 1; changeIdx >= 0; changeIdx -= 1) {
      const keep = evaluateChangeLiveness(
        root,
        changes[changeIdx],
        commitIdx,
        changeIdx,
        markDropped,
        stripAnchorValues ? markAnchor : undefined,
      )
      if (!keep) markDropped(commitIdx, changeIdx)
    }
  }

  if (!dropped && !anchors) return commits
  const nextCommits = new Array<CommitLike>(commits.length)
  for (let commitIdx = 0; commitIdx < commits.length; commitIdx += 1) {
    const commit = commits[commitIdx]
    const droppedIndices = dropped?.[commitIdx]
    const anchorIndices = anchors?.[commitIdx]
    if (!droppedIndices && !anchorIndices) {
      nextCommits[commitIdx] = commit
      continue
    }
    const kept: WireChange[] = []
    for (let changeIdx = 0; changeIdx < commit.changes.length; changeIdx += 1) {
      if (droppedIndices?.has(changeIdx)) continue
      const change = commit.changes[changeIdx]
      if (
        anchorIndices?.has(changeIdx) &&
        (change.kind === 'prop' || change.kind === 'map') &&
        change.op === 'set' &&
        change.value !== undefined
      ) {
        kept.push({ kind: change.kind, op: 'set', path: change.path, value: undefined })
      } else {
        kept.push(change)
      }
    }
    nextCommits[commitIdx] = { ...commit, changes: kept }
  }
  return nextCommits
}

interface FuseNode {
  activeIndex?: number
  partnerIndex?: number
  children?: Map<WirePathSegment, FuseNode>
}

interface SpliceFusionBuffer {
  start: number
  deleteCount: number
  insertedCount: number
  readonly headReversed: unknown[]
  readonly tail: unknown[]
  readonly path: readonly WirePathSegment[]
}

/**
 * Squashes a contiguous batch of Commits into a single Range Commit when possible:
 * 1. Prunes unconditionally superseded writes via {@link coalesceCommitBatch}.
 * 2. Fuses consecutive compatible `string/append`, string-set + `string/append`,
 *    and adjacent or dual-end sliding-window `array/splice` (push, unshift, shift, pop)
 *    operations on the same path across disjoint intervening changes using a path Trie.
 */
export function squashCommitBatch<
  CommitLike extends {
    readonly baseRevision: number
    readonly revision: number
    readonly commandId?: string
    readonly changes: readonly WireChange[]
  },
>(commits: readonly CommitLike[]): readonly CommitLike[] {
  if (commits.length <= 1) return commits

  for (let i = 0; i < commits.length; i += 1) {
    const commit = commits[i]
    if (commit.revision <= commit.baseRevision) return coalesceCommitBatch(commits)
    if (i > 0 && commit.baseRevision !== commits[i - 1].revision) return coalesceCommitBatch(commits)
  }

  const pruned = coalesceCommitBatchInternal(commits, true)
  const merged: WireChange[] = []
  const spliceBuffers = new Map<number, SpliceFusionBuffer>()
  const fuseRoot: FuseNode = {}

  for (let commitIdx = 0; commitIdx < pruned.length; commitIdx += 1) {
    const changes = pruned[commitIdx].changes
    for (let changeIdx = 0; changeIdx < changes.length; changeIdx += 1) {
      const change = changes[changeIdx]
      const node = acquireFuseNode(fuseRoot, change.path)
      const prevIdx = node.activeIndex

      if (prevIdx !== undefined && tryFuseChange(merged, spliceBuffers, prevIdx, change)) {
        continue
      }

      if (
        change.kind === 'array' &&
        change.op === 'splice' &&
        prevIdx !== undefined &&
        node.partnerIndex !== undefined &&
        tryFusePartnerSplice(merged, spliceBuffers, node.partnerIndex, prevIdx, change)
      ) {
        continue
      }

      const nextIdx = merged.length
      merged.push(change)
      if (
        change.kind === 'array' &&
        change.op === 'splice' &&
        prevIdx !== undefined &&
        merged[prevIdx].kind === 'array' &&
        merged[prevIdx].op === 'splice'
      ) {
        node.partnerIndex = prevIdx
      } else {
        node.partnerIndex = undefined
      }
      node.activeIndex = isFusibleChange(change) ? nextIdx : undefined
    }
  }

  for (const [idx, buf] of spliceBuffers) {
    const totalItems = buf.headReversed.length + buf.tail.length
    if (totalItems === 0) {
      merged[idx] = {
        kind: 'array',
        op: 'splice',
        path: buf.path,
        start: buf.start,
        deleteCount: buf.deleteCount,
      }
    } else {
      const items = buf.headReversed.length > 0 ? [...buf.headReversed.reverse(), ...buf.tail] : buf.tail
      merged[idx] = {
        kind: 'array',
        op: 'splice',
        path: buf.path,
        start: buf.start,
        deleteCount: buf.deleteCount,
        items,
      }
    }
  }

  const first = commits[0]
  const last = commits[commits.length - 1]
  let sharedCommandId: string | undefined = first.commandId
  if (sharedCommandId !== undefined) {
    for (let i = 1; i < commits.length; i += 1) {
      if (commits[i].commandId !== sharedCommandId) {
        sharedCommandId = undefined
        break
      }
    }
  }

  const squashed = (sharedCommandId === undefined
    ? { baseRevision: first.baseRevision, revision: last.revision, changes: merged }
    : {
        baseRevision: first.baseRevision,
        revision: last.revision,
        commandId: sharedCommandId,
        changes: merged,
      }) as unknown as CommitLike

  return [squashed]
}

function acquireFuseNode(root: FuseNode, path: readonly WirePathSegment[]): FuseNode {
  let node = root
  for (let i = 0; i < path.length; i += 1) {
    // Modifying any descendant invalidates fusion of any active ancestor operation (e.g. array splice).
    node.activeIndex = undefined
    node.partnerIndex = undefined
    const segment = path[i]
    let children = node.children
    if (!children) {
      children = new Map()
      node.children = children
    }
    let next = children.get(segment)
    if (!next) {
      next = {}
      children.set(segment, next)
    }
    node = next
  }
  // Modifying this path invalidates fusion of any active strict descendant operation.
  node.children = undefined
  return node
}

function isFusibleChange(change: WireChange): boolean {
  if (change.kind === 'string') return true
  if (change.kind === 'array' && change.op === 'splice') return true
  if (
    (change.kind === 'prop' || change.kind === 'array' || change.kind === 'map') &&
    change.op === 'set' &&
    typeof change.value === 'string'
  ) {
    return true
  }
  return false
}

function tryFuseChange(
  merged: WireChange[],
  spliceBuffers: Map<number, SpliceFusionBuffer>,
  prevIdx: number,
  next: WireChange,
): boolean {
  const prev = merged[prevIdx]
  if (next.kind === 'string') {
    if (prev.kind === 'string') {
      merged[prevIdx] = {
        kind: 'string',
        op: 'append',
        path: prev.path,
        value: prev.value + next.value,
      }
      return true
    }
    if (
      (prev.kind === 'prop' || prev.kind === 'array' || prev.kind === 'map') &&
      prev.op === 'set' &&
      typeof prev.value === 'string'
    ) {
      merged[prevIdx] = {
        ...prev,
        value: prev.value + next.value,
      }
      return true
    }
    return false
  }

  if (next.kind === 'array' && next.op === 'splice' && prev.kind === 'array' && prev.op === 'splice') {
    let buf = spliceBuffers.get(prevIdx)
    const curStart = buf ? buf.start : prev.start
    const curDelete = buf ? buf.deleteCount : prev.deleteCount
    const curIns = buf ? buf.insertedCount : (prev.items?.length ?? 0)
    const nextItems = next.items
    const nextIns = nextItems?.length ?? 0

    // Case A: adjacent forward splice (consecutive push, shift, or contiguous replacement).
    if (next.start === curStart + curIns) {
      if (!buf) {
        buf = {
          start: curStart,
          deleteCount: curDelete,
          insertedCount: curIns,
          headReversed: [],
          tail: prev.items ? [...prev.items] : [],
          path: prev.path,
        }
        spliceBuffers.set(prevIdx, buf)
      }
      buf.deleteCount += next.deleteCount
      if (nextItems && nextIns > 0) {
        for (let i = 0; i < nextIns; i += 1) buf.tail.push(nextItems[i])
        buf.insertedCount += nextIns
      }
      return true
    }

    // Case B: adjacent head insertion (consecutive unshift at same cursor without deletes).
    if (next.start === curStart && next.deleteCount === 0) {
      if (nextIns === 0) return true
      if (!buf) {
        buf = {
          start: curStart,
          deleteCount: curDelete,
          insertedCount: curIns,
          headReversed: [],
          tail: prev.items ? [...prev.items] : [],
          path: prev.path,
        }
        spliceBuffers.set(prevIdx, buf)
      }
      if (nextItems) {
        for (let i = nextIns - 1; i >= 0; i -= 1) buf.headReversed.push(nextItems[i])
        buf.insertedCount += nextIns
      }
      return true
    }

    // Case C: adjacent backward delete (consecutive pop at tail).
    if (curIns === 0 && next.start + next.deleteCount === curStart) {
      if (!buf) {
        buf = {
          start: curStart,
          deleteCount: curDelete,
          insertedCount: 0,
          headReversed: [],
          tail: [],
          path: prev.path,
        }
        spliceBuffers.set(prevIdx, buf)
      }
      buf.start = next.start
      buf.deleteCount += next.deleteCount
      if (nextItems && nextIns > 0) {
        for (let i = 0; i < nextIns; i += 1) buf.tail.push(nextItems[i])
        buf.insertedCount = nextIns
      }
      return true
    }
  }

  return false
}

function getSpliceBounds(
  merged: readonly WireChange[],
  spliceBuffers: ReadonlyMap<number, SpliceFusionBuffer>,
  idx: number,
): { readonly start: number; readonly deleteCount: number; readonly insertedCount: number } {
  const buf = spliceBuffers.get(idx)
  if (buf) return buf
  const op = merged[idx] as Extract<WireChange, { kind: 'array'; op: 'splice' }>
  return { start: op.start, deleteCount: op.deleteCount, insertedCount: op.items?.length ?? 0 }
}

function ensureSpliceBuffer(
  merged: readonly WireChange[],
  spliceBuffers: Map<number, SpliceFusionBuffer>,
  idx: number,
): SpliceFusionBuffer {
  let buf = spliceBuffers.get(idx)
  if (buf) return buf
  const op = merged[idx] as Extract<WireChange, { kind: 'array'; op: 'splice' }>
  buf = {
    start: op.start,
    deleteCount: op.deleteCount,
    insertedCount: op.items?.length ?? 0,
    headReversed: [],
    tail: op.items ? [...op.items] : [],
    path: op.path,
  }
  spliceBuffers.set(idx, buf)
  return buf
}

/**
 * Commutes a strictly non-overlapping `array/splice` past the most recent splice on the same
 * array when it fuses directly with the partner end (supporting sliding-window `unshift+pop`
 * and `push+shift` bursts in either order).
 */
function tryFusePartnerSplice(
  merged: WireChange[],
  spliceBuffers: Map<number, SpliceFusionBuffer>,
  partnerIdx: number,
  activeIdx: number,
  next: Extract<WireChange, { kind: 'array'; op: 'splice' }>,
): boolean {
  const activeOp = merged[activeIdx]
  const partnerOp = merged[partnerIdx]
  if (
    activeOp.kind !== 'array' ||
    activeOp.op !== 'splice' ||
    partnerOp.kind !== 'array' ||
    partnerOp.op !== 'splice'
  ) {
    return false
  }
  const active = getSpliceBounds(merged, spliceBuffers, activeIdx)
  const activeEndPost = active.start + active.insertedCount
  const activeDelta = active.insertedCount - active.deleteCount

  // Case 1: `next` lies strictly to the right of `active`; translate back to pre-`active` coordinates.
  if (next.start >= activeEndPost) {
    const shifted: Extract<WireChange, { kind: 'array'; op: 'splice' }> = {
      ...next,
      start: next.start - activeDelta,
    }
    return tryFuseChange(merged, spliceBuffers, partnerIdx, shifted)
  }

  // Case 2: `next` lies strictly to the left of `active`; fuse with `partner` and shift `active.start`.
  if (next.start + next.deleteCount <= active.start) {
    if (!tryFuseChange(merged, spliceBuffers, partnerIdx, next)) return false
    const nextDelta = (next.items?.length ?? 0) - next.deleteCount
    if (nextDelta !== 0) {
      ensureSpliceBuffer(merged, spliceBuffers, activeIdx).start += nextDelta
    }
    return true
  }

  return false
}

function evaluateChangeLiveness(
  root: DeadPathNode,
  change: WireChange,
  commitIdx: number,
  changeIdx: number,
  markDropped: (commitIdx: number, changeIdx: number) => void,
  markAnchor?: (commitIdx: number, changeIdx: number) => void,
): boolean {
  if (change.kind === 'string') return !isDeadPath(root, change.path)
  if (change.kind === 'array' && change.op === 'splice') {
    if (isDeadPath(root, change.path)) return false
    clearStrictDescendants(root, change.path)
    return true
  }

  // A Set member has the same insertion-order semantics as a Map key.
  const path = change.kind === 'set' ? [...change.path, change.value] : change.path
  let node = root
  let parent = root
  for (const segment of path) {
    if (node.dead) return false
    parent = node
    parent.children ??= new Map()
    const children = parent.children
    let child = children.get(segment)
    if (!child) {
      child = { dead: false }
      children.set(segment, child)
    }
    node = child
  }

  // A delete before a re-insertion moves a key to the end. Existing-key replacements
  // and array element sets cannot change key order and prune immediately; unknown new
  // keys keep at most one order anchor (whose value is stripped in Range Commits).
  const deleting = change.op === 'delete'
  if (node.dead) {
    const orderInsensitive = change.kind === 'array' || existingKeyWrites.has(change)
    if (node.deleted || (!deleting && (orderInsensitive || parent.nextWrite === node))) return false
    if (!deleting) {
      if (node.orderAnchor !== undefined) {
        markDropped(node.orderAnchor.commitIdx, node.orderAnchor.changeIdx)
      }
      node.orderAnchor = { commitIdx, changeIdx }
      markAnchor?.(commitIdx, changeIdx)
      node.children = undefined
      node.nextWrite = undefined
      parent.nextWrite = node
      return true
    }
    node.deleted = true
    node.orderAnchor = undefined
    node.children = undefined
    node.nextWrite = undefined
    return true
  }
  node.dead = true
  node.deleted = deleting
  node.orderAnchor = undefined
  node.children = undefined
  node.nextWrite = undefined
  if (!deleting) parent.nextWrite = node
  return true
}

function isDeadPath(root: DeadPathNode, path: readonly WirePathSegment[]): boolean {
  let node: DeadPathNode | undefined = root
  for (const segment of path) {
    node = node.children?.get(segment)
    if (!node) return false
    if (node.dead) return true
  }
  return false
}

function clearStrictDescendants(root: DeadPathNode, path: readonly WirePathSegment[]): void {
  let node: DeadPathNode | undefined = root
  for (const segment of path) {
    node = node.children?.get(segment)
    if (!node) return
  }
  node.children = undefined
  node.nextWrite = undefined
}

function appendedSuffix(prevValue: unknown, nextValue: string): string | undefined {
  if (
    typeof prevValue !== 'string' ||
    prevValue.length < STRING_APPEND_MIN_PREFIX ||
    nextValue.length <= prevValue.length
  ) {
    return undefined
  }
  // Slice equality keeps the exact prefix check fast for long, growing strings on V8.
  if (nextValue.slice(0, prevValue.length) !== prevValue) return undefined
  return nextValue.slice(prevValue.length)
}

function tryCompactStringAppend(
  previousState: object,
  path: readonly WirePathSegment[],
  nextValue: string,
): WireChange | undefined {
  const suffix = appendedSuffix(resolveContainer(previousState, path), nextValue)
  if (suffix === undefined) return undefined
  return { kind: 'string', op: 'append', path: [...path], value: suffix }
}

/**
 * Applies semantic WireChanges to an immutable state while preserving structural sharing.
 * Validates change envelopes upfront and validates/clones non-primitive values in a single pass,
 * shallow-cloning only containers along modified paths in O(path.length) without Proxy overhead.
 */
export function applyWireChanges<State extends object>(
  state: State,
  changes: readonly WireChange[],
  validate = true,
): State {
  if (validate) assertWireChangesInternal(changes, false)
  if (changes.length === 0) return state
  if (!isPlainObject(state)) {
    throw new MirelError('SYNC_FAILED', 'Applied state must remain a plain object.')
  }

  try {
    // A single top-level scalar write or string append only needs the root copy.
    const first = changes[0]
    if (changes.length === 1 && first.path.length === 1 && typeof first.path[0] === 'string') {
      const key = first.path[0]
      if (first.kind === 'prop' && first.op === 'set' && isSyncPrimitive(first.value)) {
        return { ...state, [key]: first.value }
      }
      if (
        first.kind === 'string' &&
        first.op === 'append' &&
        Object.prototype.hasOwnProperty.call(state, key) &&
        typeof (state as Record<string, unknown>)[key] === 'string'
      ) {
        return { ...state, [key]: (state as Record<string, string>)[key] + first.value }
      }
    }
    const cloned = new WeakSet<object>()
    const nextRoot = ensureClonedContainer(state, cloned)
    for (let index = 0; index < changes.length; index += 1) {
      applySingleChange(nextRoot, changes[index], index, validate, cloned)
    }
    if (!isPlainObject(nextRoot)) {
      throw new MirelError('SYNC_FAILED', 'Applied state must remain a plain object.')
    }
    return nextRoot as State
  } catch (error) {
    if (error instanceof MirelError) throw error
    throw new MirelError('SYNC_FAILED', 'Failed to apply changes.', undefined, { cause: error })
  }
}

/**
 * Applies multiple WireChange arrays in sequence using a single shared Copy-on-Write `WeakSet`,
 * ensuring each modified container along the batch is shallow-cloned at most once.
 */
export function applyWireChangeGroups<State extends object>(
  state: State,
  groups: readonly (readonly WireChange[])[],
  validate = true,
): State {
  if (groups.length === 1) return applyWireChanges(state, groups[0], validate)
  let hasChanges = false
  for (let g = 0; g < groups.length; g += 1) {
    const group = groups[g]
    if (validate) assertWireChangesInternal(group, false)
    if (group.length > 0) hasChanges = true
  }
  if (!hasChanges) return state
  if (!isPlainObject(state)) {
    throw new MirelError('SYNC_FAILED', 'Applied state must remain a plain object.')
  }

  try {
    const cloned = new WeakSet<object>()
    const nextRoot = ensureClonedContainer(state, cloned)
    for (let g = 0; g < groups.length; g += 1) {
      const changes = groups[g]
      for (let index = 0; index < changes.length; index += 1) {
        applySingleChange(nextRoot, changes[index], index, validate, cloned)
      }
    }
    if (!isPlainObject(nextRoot)) {
      throw new MirelError('SYNC_FAILED', 'Applied state must remain a plain object.')
    }
    return nextRoot as State
  } catch (error) {
    if (error instanceof MirelError) throw error
    throw new MirelError('SYNC_FAILED', 'Failed to apply changes.', undefined, { cause: error })
  }
}

// Fused batches can exceed the engine's function argument limit.
function spliceItems(target: unknown[], start: number, deleteCount: number, items: readonly unknown[]): void {
  if (items.length <= 8192) {
    target.splice(start, deleteCount, ...items)
    return
  }
  const oldLength = target.length
  const tail = Math.min(start + deleteCount, oldLength)
  const length = start + items.length + oldLength - tail
  if (length > oldLength) target.length = length
  target.copyWithin(start + items.length, tail, oldLength)
  target.length = length
  for (let i = 0; i < items.length; i++) target[start + i] = items[i]
}

function applySingleChange(
  root: object,
  change: WireChange,
  index: number,
  cloneValues: boolean,
  cloned: WeakSet<object>,
): void {
  const cloneIfNeeded = <T>(value: T, label: string): T =>
    cloneValues && !isSyncPrimitive(value) ? cloneSyncTree(value, label) : value

  const path = change.path
  const parentDepth = path.length - 1

  switch (change.kind) {
    case 'prop': {
      const parent = resolveMutableContainer(root, path, parentDepth, cloned)
      if (!isPlainObject(parent)) {
        throw new MirelError('SYNC_FAILED', `changes[${index}] target is not a plain object.`)
      }
      const key = path[parentDepth]
      if (typeof key !== 'string') {
        throw new MirelError('INVALID_MESSAGE', `changes[${index}].path property key must be a string.`)
      }
      if (change.op === 'set') {
        parent[key] = cloneIfNeeded(change.value, `changes[${index}].value`)
      } else {
        delete parent[key]
      }
      return
    }
    case 'array': {
      if (change.op === 'set') {
        const parent = resolveMutableContainer(root, path, parentDepth, cloned)
        if (!Array.isArray(parent)) {
          throw new MirelError('SYNC_FAILED', `changes[${index}] target is not an array.`)
        }
        const idx = path[parentDepth]
        if (!isNonNegativeInteger(idx) || idx > parent.length) {
          throw new MirelError(
            'SYNC_FAILED',
            `changes[${index}] array index ${String(idx)} is out of bounds.`,
          )
        }
        parent[idx] = cloneIfNeeded(change.value, `changes[${index}].value`)
        return
      }
      const target = resolveMutableContainer(root, path, path.length, cloned)
      if (!Array.isArray(target)) {
        throw new MirelError('SYNC_FAILED', `changes[${index}] splice target is not an array.`)
      }
      if (change.start > target.length) {
        throw new MirelError(
          'SYNC_FAILED',
          `changes[${index}] splice start ${change.start} is out of bounds.`,
        )
      }
      if (!change.items || change.items.length === 0) {
        target.splice(change.start, change.deleteCount)
        return
      }
      if (!cloneValues) {
        spliceItems(target, change.start, change.deleteCount, change.items)
        return
      }
      const items = new Array<unknown>(change.items.length)
      for (let itemIdx = 0; itemIdx < change.items.length; itemIdx += 1) {
        const item = change.items[itemIdx]
        items[itemIdx] = isSyncPrimitive(item)
          ? item
          : cloneSyncTree(item, `changes[${index}].items[${itemIdx}]`)
      }
      spliceItems(target, change.start, change.deleteCount, items)
      return
    }
    case 'map': {
      const parent = resolveMutableContainer(root, path, parentDepth, cloned)
      if (!(parent instanceof Map)) {
        throw new MirelError('SYNC_FAILED', `changes[${index}] target is not a Map.`)
      }
      const key = path[parentDepth]
      if (change.op === 'set') {
        parent.set(key, cloneIfNeeded(change.value, `changes[${index}].value`))
      } else {
        parent.delete(key)
      }
      return
    }
    case 'set': {
      const target = resolveMutableContainer(root, path, path.length, cloned)
      if (!(target instanceof Set)) {
        throw new MirelError('SYNC_FAILED', `changes[${index}] target is not a Set.`)
      }
      if (change.op === 'add') target.add(change.value)
      else target.delete(change.value)
      return
    }
    case 'string': {
      const parent = resolveMutableContainer(root, path, parentDepth, cloned)
      const key = path[parentDepth]
      if (parent instanceof Map) {
        const current = parent.get(key)
        if (typeof current !== 'string') {
          throw new MirelError('SYNC_FAILED', `changes[${index}] string append target is not a string.`)
        }
        parent.set(key, current + change.value)
        return
      }
      if (Array.isArray(parent)) {
        if (!isNonNegativeInteger(key) || key >= parent.length) {
          throw new MirelError(
            'SYNC_FAILED',
            `changes[${index}] array index ${String(key)} is out of bounds.`,
          )
        }
        const current = parent[key]
        if (typeof current !== 'string') {
          throw new MirelError('SYNC_FAILED', `changes[${index}] string append target is not a string.`)
        }
        parent[key] = current + change.value
        return
      }
      if (isPlainObject(parent)) {
        if (typeof key !== 'string') {
          throw new MirelError('INVALID_MESSAGE', `changes[${index}].path property key must be a string.`)
        }
        if (!Object.prototype.hasOwnProperty.call(parent, key) || typeof parent[key] !== 'string') {
          throw new MirelError('SYNC_FAILED', `changes[${index}] string append target is not a string.`)
        }
        parent[key] = parent[key] + change.value
        return
      }
      throw new MirelError('SYNC_FAILED', `changes[${index}] string append parent container is invalid.`)
    }
  }
}

function ensureClonedContainer(container: object, cloned: WeakSet<object>): object {
  if (cloned.has(container)) return container
  if (Array.isArray(container)) {
    const copy = container.slice()
    cloned.add(copy)
    return copy
  }
  if (container instanceof Map) {
    const copy = new Map(container)
    cloned.add(copy)
    return copy
  }
  if (container instanceof Set) {
    const copy = new Set(container)
    cloned.add(copy)
    return copy
  }
  if (isPlainObject(container)) {
    const copy = { ...container }
    cloned.add(copy)
    return copy
  }
  return container
}

function resolveMutableContainer(
  root: object,
  path: readonly WirePathSegment[],
  depth: number,
  cloned: WeakSet<object>,
): unknown {
  let current: unknown = root
  for (let i = 0; i < depth; i += 1) {
    const segment = path[i]
    if (current === null || typeof current !== 'object') return undefined
    let child: unknown
    if (current instanceof Map) {
      child = current.get(segment)
      if (child === null || typeof child !== 'object') return undefined
      const mutableChild = ensureClonedContainer(child, cloned)
      if (mutableChild !== child) current.set(segment, mutableChild)
      current = mutableChild
    } else if (Array.isArray(current)) {
      if (typeof segment !== 'number') return undefined
      child = current[segment]
      if (child === null || typeof child !== 'object') return undefined
      const mutableChild = ensureClonedContainer(child, cloned)
      if (mutableChild !== child) current[segment] = mutableChild
      current = mutableChild
    } else if (isPlainObject(current)) {
      if (typeof segment !== 'string') return undefined
      child = current[segment]
      if (child === null || typeof child !== 'object') return undefined
      const mutableChild = ensureClonedContainer(child, cloned)
      if (mutableChild !== child) current[segment] = mutableChild
      current = mutableChild
    } else {
      return undefined
    }
  }
  return current
}

interface ShiftedRun {
  readonly p0: number
  readonly n0: number
  readonly length: number
}

function compactArraySplices(
  arrPath: readonly WirePathSegment[],
  prevArr: readonly unknown[],
  nextArr: readonly unknown[],
  maxInsertedExclusive?: number,
): { readonly changes: WireChange[]; readonly hasNonPrimitive: boolean } | undefined {
  let start = 0
  const minLength = Math.min(prevArr.length, nextArr.length)
  while (start < minLength && Object.is(prevArr[start], nextArr[start])) {
    start += 1
  }

  let prevEnd = prevArr.length
  let nextEnd = nextArr.length
  while (prevEnd > start && nextEnd > start && Object.is(prevArr[prevEnd - 1], nextArr[nextEnd - 1])) {
    prevEnd -= 1
    nextEnd -= 1
  }

  const deleteCount = prevEnd - start
  const insertedCount = nextEnd - start
  if (deleteCount === 0 && insertedCount === 0) return undefined

  const run = findBestShiftedRun(prevArr, nextArr, start, prevEnd, nextEnd)
  if (run && run.length >= 2) {
    const p0 = run.p0
    const p1 = p0 + run.length
    const n0 = run.n0
    const n1 = n0 + run.length
    const headInsertCount = n0 - start
    const tailInsertCount = nextEnd - n1
    const totalInserted = headInsertCount + tailInsertCount

    if (maxInsertedExclusive !== undefined && totalInserted >= maxInsertedExclusive) {
      return undefined
    }

    const changes: WireChange[] = []
    let hasNonPrimitive = false

    const tailDeleteCount = prevEnd - p1
    if (tailDeleteCount > 0 || tailInsertCount > 0) {
      const tailSplice = buildSpliceChange(arrPath, p1, tailDeleteCount, nextArr, n1, nextEnd)
      changes.push(tailSplice.change)
      if (tailSplice.hasNonPrimitive) hasNonPrimitive = true
    }

    const headDeleteCount = p0 - start
    if (headDeleteCount > 0 || headInsertCount > 0) {
      const headSplice = buildSpliceChange(arrPath, start, headDeleteCount, nextArr, start, n0)
      changes.push(headSplice.change)
      if (headSplice.hasNonPrimitive) hasNonPrimitive = true
    }

    return changes.length > 0 ? { changes, hasNonPrimitive } : undefined
  }

  if (maxInsertedExclusive !== undefined && insertedCount >= maxInsertedExclusive) {
    return undefined
  }

  const single = buildSpliceChange(arrPath, start, deleteCount, nextArr, start, nextEnd)
  return { changes: [single.change], hasNonPrimitive: single.hasNonPrimitive }
}

function buildSpliceChange(
  arrPath: readonly WirePathSegment[],
  start: number,
  deleteCount: number,
  nextArr: readonly unknown[],
  insertStart: number,
  insertEnd: number,
): { readonly change: WireChange; readonly hasNonPrimitive: boolean } {
  const insertedCount = insertEnd - insertStart
  let hasNonPrimitive = false
  if (insertedCount === 0) {
    return {
      change: {
        kind: 'array',
        op: 'splice',
        path: [...arrPath],
        start,
        deleteCount,
      },
      hasNonPrimitive,
    }
  }

  const items = new Array<unknown>(insertedCount)
  for (let index = 0; index < insertedCount; index += 1) {
    const item = nextArr[insertStart + index]
    if (!isSyncPrimitive(item)) hasNonPrimitive = true
    items[index] = cloneSyncTree(item, `splice[${insertStart + index}]`)
  }

  return {
    change: {
      kind: 'array',
      op: 'splice',
      path: [...arrPath],
      start,
      deleteCount,
      items,
    },
    hasNonPrimitive,
  }
}

function findBestShiftedRun(
  prevArr: readonly unknown[],
  nextArr: readonly unknown[],
  start: number,
  prevEnd: number,
  nextEnd: number,
): ShiftedRun | undefined {
  const prevMidLen = prevEnd - start
  const nextMidLen = nextEnd - start
  const minMidLen = Math.min(prevMidLen, nextMidLen)
  if (minMidLen < 2) return undefined

  const goodEnough = Math.floor(minMidLen / 2) + 1
  const maxMatchesPerAnchor = 4
  let best: ShiftedRun | undefined

  const tryAnchor = (pIdx: number, nIdx: number): boolean => {
    const candidate = measureRun(prevArr, nextArr, pIdx, nIdx, start, prevEnd, nextEnd)
    if (!best || candidate.length > best.length) {
      best = candidate
    }
    return best.length >= goodEnough
  }

  // 1. Right-shift / unshift+pop / move-to-front: anchor prevArr[start] in nextArr[start + 1 .. nextEnd)
  const prevFirst = prevArr[start]
  for (let nIdx = start + 1, hits = 0; nIdx < nextEnd && hits < maxMatchesPerAnchor; nIdx += 1) {
    if (Object.is(prevFirst, nextArr[nIdx])) {
      hits += 1
      if (tryAnchor(start, nIdx)) return best
    }
  }

  // 2. Left-shift / shift+push / move-to-back: anchor nextArr[start] in prevArr[start + 1 .. prevEnd)
  const nextFirst = nextArr[start]
  for (let pIdx = start + 1, hits = 0; pIdx < prevEnd && hits < maxMatchesPerAnchor; pIdx += 1) {
    if (Object.is(prevArr[pIdx], nextFirst)) {
      hits += 1
      if (tryAnchor(pIdx, start)) return best
    }
  }

  // 3. Head-modified + right-shift: anchor prevArr[prevEnd - 1] backward in nextArr[start .. nextEnd - 1)
  const prevLast = prevArr[prevEnd - 1]
  for (let nIdx = nextEnd - 2, hits = 0; nIdx >= start && hits < maxMatchesPerAnchor; nIdx -= 1) {
    if (Object.is(prevLast, nextArr[nIdx])) {
      hits += 1
      if (tryAnchor(prevEnd - 1, nIdx)) return best
    }
  }

  // 4. Head-modified + left-shift: anchor nextArr[nextEnd - 1] backward in prevArr[start .. prevEnd - 1)
  const nextLast = nextArr[nextEnd - 1]
  for (let pIdx = prevEnd - 2, hits = 0; pIdx >= start && hits < maxMatchesPerAnchor; pIdx -= 1) {
    if (Object.is(prevArr[pIdx], nextLast)) {
      hits += 1
      if (tryAnchor(pIdx, nextEnd - 1)) return best
    }
  }

  // 5. Both-ends-modified + shift: anchor midpoint of prevMid in nextMid
  const pMid = start + (prevMidLen >> 1)
  const prevMidVal = prevArr[pMid]
  for (let nIdx = start, hits = 0; nIdx < nextEnd && hits < maxMatchesPerAnchor; nIdx += 1) {
    if (Object.is(prevMidVal, nextArr[nIdx])) {
      hits += 1
      if (tryAnchor(pMid, nIdx)) return best
    }
  }

  return best
}

function measureRun(
  prevArr: readonly unknown[],
  nextArr: readonly unknown[],
  pIdx: number,
  nIdx: number,
  start: number,
  prevEnd: number,
  nextEnd: number,
): ShiftedRun {
  let p0 = pIdx
  let n0 = nIdx
  while (p0 > start && n0 > start && Object.is(prevArr[p0 - 1], nextArr[n0 - 1])) {
    p0 -= 1
    n0 -= 1
  }
  let p1 = pIdx + 1
  let n1 = nIdx + 1
  while (p1 < prevEnd && n1 < nextEnd && Object.is(prevArr[p1], nextArr[n1])) {
    p1 += 1
    n1 += 1
  }
  return { p0, n0, length: p1 - p0 }
}

function resolveContainer(root: unknown, path: readonly WirePathSegment[]): unknown {
  let current: unknown = root
  for (const segment of path) {
    if (current === null || typeof current !== 'object') return undefined
    if (current instanceof Map) {
      current = current.get(segment)
    } else if (Array.isArray(current)) {
      if (typeof segment !== 'number') return undefined
      current = current[segment]
    } else if (isPlainObject(current)) {
      if (typeof segment !== 'string') return undefined
      current = current[segment]
    } else {
      return undefined
    }
  }
  return current
}

function pathKey(path: readonly WirePathSegment[]): string {
  return path.map((segment) => `${typeof segment}:${String(segment)}`).join('\0')
}

function isCoveredByCompactedArray(
  path: readonly WirePathSegment[],
  compactedKeys: ReadonlySet<string>,
): boolean {
  if (compactedKeys.size === 0) return false
  for (let len = 1; len <= path.length; len += 1) {
    if (compactedKeys.has(pathKey(path.slice(0, len)))) return true
  }
  return false
}

function assertWirePath(path: unknown, label: string): asserts path is readonly WirePathSegment[] {
  if (!Array.isArray(path) || path.length === 0) {
    throw new MirelError('INVALID_MESSAGE', `${label} must be a non-empty array.`)
  }
  path.forEach((segment, index) => assertSafePathSegment(segment, [label, index]))
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
  return typeof value === 'object' && value !== null
}

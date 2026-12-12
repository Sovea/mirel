import fc from 'fast-check'
import { expect, test } from 'vitest'
import type { SyncPrimitive } from '../src'
import {
  applyWireChangeGroups,
  applyWireChanges,
  coalesceCommitBatch,
  squashCommitBatch,
} from '../src/internal/changes'
import type { Commit } from '../src/internal/protocol'
import { cloneSyncTree } from '../src/internal/sync-value'
import { createStore, subscribeHostCommits } from '../src/main/store'

const primitiveKey = fc.oneof(
  fc.string({ maxLength: 6 }).filter((s) => s !== '__proto__' && s !== 'prototype' && s !== 'constructor'),
  fc.integer({ min: -50, max: 50 }),
  fc.boolean(),
  fc.constant(null),
  fc.constant(undefined),
  fc.bigInt({ min: -50n, max: 50n }),
) as fc.Arbitrary<SyncPrimitive>

type Operation =
  | { type: 'push'; value: number }
  | { type: 'pop' }
  | { type: 'unshift'; value: number }
  | { type: 'shift' }
  | { type: 'replaceAt'; index: number; value: number }
  | { type: 'editNested'; index: number; delta: number }
  | { type: 'splice'; index: number; deleteCount: number; values: number[] }
  | { type: 'mapSet'; key: SyncPrimitive; value: number }
  | { type: 'mapDelete'; key: SyncPrimitive }
  | { type: 'setAdd'; value: SyncPrimitive }
  | { type: 'setDelete'; value: SyncPrimitive }
  | { type: 'setDate'; ms: number }
  | { type: 'setBytes'; byte: number }
  | { type: 'stringAppend'; chunk: string }
  | { type: 'stringReplace'; text: string }
  | { type: 'partialStreamAppend'; chunk: string }
  | { type: 'partialPrepend'; value: number }

const operation = fc.oneof(
  fc.record({ type: fc.constant('push'), value: fc.integer({ min: -100, max: 100 }) }),
  fc.record({ type: fc.constant('pop') }),
  fc.record({ type: fc.constant('unshift'), value: fc.integer({ min: -100, max: 100 }) }),
  fc.record({ type: fc.constant('shift') }),
  fc.record({
    type: fc.constant('replaceAt'),
    index: fc.nat(20),
    value: fc.integer({ min: -100, max: 100 }),
  }),
  fc.record({ type: fc.constant('editNested'), index: fc.nat(20), delta: fc.integer({ min: -10, max: 10 }) }),
  fc.record({
    type: fc.constant('splice'),
    index: fc.nat(20),
    deleteCount: fc.nat(5),
    values: fc.array(fc.integer({ min: -100, max: 100 }), { maxLength: 4 }),
  }),
  fc.record({ type: fc.constant('mapSet'), key: primitiveKey, value: fc.integer({ min: -100, max: 100 }) }),
  fc.record({ type: fc.constant('mapDelete'), key: primitiveKey }),
  fc.record({ type: fc.constant('setAdd'), value: primitiveKey }),
  fc.record({ type: fc.constant('setDelete'), value: primitiveKey }),
  fc.record({ type: fc.constant('setDate'), ms: fc.integer({ min: 0, max: 1_000_000 }) }),
  fc.record({ type: fc.constant('setBytes'), byte: fc.integer({ min: 0, max: 255 }) }),
  fc.record({ type: fc.constant('stringAppend'), chunk: fc.string({ minLength: 1, maxLength: 24 }) }),
  fc.record({ type: fc.constant('stringReplace'), text: fc.string({ maxLength: 48 }) }),
  fc.record({ type: fc.constant('partialStreamAppend'), chunk: fc.string({ minLength: 1, maxLength: 24 }) }),
  fc.record({ type: fc.constant('partialPrepend'), value: fc.integer({ min: -100, max: 100 }) }),
) as fc.Arbitrary<Operation>

test('property: applying every emitted commit (draft + partial) and squashed batch reconstructs authoritative state', () => {
  fc.assert(
    fc.property(fc.array(operation, { maxLength: 80 }), fc.nat(80), (operations, splitSeed) => {
      const initialState = {
        items: [] as { id: number; nested: { score: number } }[],
        map: new Map<SyncPrimitive, { value: number }>(),
        set: new Set<SyncPrimitive>(),
        updatedAt: new Date(0),
        bytes: new Uint8Array([0]),
        stream: 'initial-stream-prefix-over-thirty-two-chars:',
      }
      const store = createStore('property', {
        autoRegister: false,
        state: initialState,
      })
      const initialMirror = cloneSyncTree(initialState)
      let mirror = initialMirror
      const commits: Commit[] = []
      const snapshotsByRevision = new Map<number, typeof initialMirror>([[0, initialMirror]])

      subscribeHostCommits(store, (commit) => {
        commits.push(commit)
        mirror = applyWireChanges(mirror, commit.changes)
        snapshotsByRevision.set(commit.revision, mirror)
      })

      for (const op of operations) {
        if (op.type === 'partialStreamAppend') {
          store.set({ stream: `${store.getState().stream}${op.chunk}` })
          continue
        }
        if (op.type === 'partialPrepend') {
          store.set({
            items: [{ id: op.value, nested: { score: op.value } }, ...store.getState().items.slice(0, 19)],
          })
          continue
        }
        store.set((draft) => {
          switch (op.type) {
            case 'push':
              draft.items.push({ id: op.value, nested: { score: op.value } })
              break
            case 'pop':
              draft.items.pop()
              break
            case 'unshift':
              draft.items.unshift({ id: op.value, nested: { score: op.value } })
              break
            case 'shift':
              draft.items.shift()
              break
            case 'replaceAt':
              if (draft.items.length > 0) {
                const idx = op.index % draft.items.length
                draft.items[idx] = { id: op.value, nested: { score: op.value } }
              }
              break
            case 'editNested':
              if (draft.items.length > 0) {
                const idx = op.index % draft.items.length
                draft.items[idx].nested.score += op.delta
              }
              break
            case 'splice':
              draft.items.splice(
                Math.min(op.index, draft.items.length),
                op.deleteCount,
                ...op.values.map((v) => ({ id: v, nested: { score: v } })),
              )
              break
            case 'mapSet':
              draft.map.set(op.key, { value: op.value })
              break
            case 'mapDelete':
              draft.map.delete(op.key)
              break
            case 'setAdd':
              draft.set.add(op.value)
              break
            case 'setDelete':
              draft.set.delete(op.value)
              break
            case 'setDate':
              draft.updatedAt = new Date(op.ms)
              break
            case 'setBytes':
              draft.bytes = new Uint8Array([op.byte])
              break
            case 'stringAppend':
              draft.stream += op.chunk
              break
            case 'stringReplace':
              draft.stream = op.text
              break
          }
        })
      }

      const expected = store.getState()
      expect(mirror).toEqual(expected)

      const coalesced = coalesceCommitBatch(commits)
      expect(coalesced).toHaveLength(commits.length)
      let coalescedMirror = initialMirror
      for (let idx = 0; idx < coalesced.length; idx += 1) {
        expect(coalesced[idx].baseRevision).toBe(commits[idx].baseRevision)
        expect(coalesced[idx].revision).toBe(commits[idx].revision)
        coalescedMirror = applyWireChanges(coalescedMirror, coalesced[idx].changes, true)
      }
      expect(coalescedMirror).toEqual(expected)
      expect([...coalescedMirror.map]).toEqual([...expected.map])
      expect([...coalescedMirror.set]).toEqual([...expected.set])

      const squashed = squashCommitBatch(commits)
      if (commits.length === 0) {
        expect(squashed).toHaveLength(0)
      } else {
        expect(squashed).toHaveLength(1)
        expect(squashed[0].baseRevision).toBe(commits[0].baseRevision)
        expect(squashed[0].revision).toBe(commits[commits.length - 1].revision)
        const squashedMirror = applyWireChangeGroups(
          initialMirror,
          squashed.map((commit) => commit.changes),
          true,
        )
        expect(squashedMirror).toEqual(expected)
        expect([...squashedMirror.map]).toEqual([...expected.map])
        expect([...squashedMirror.set]).toEqual([...expected.set])
      }

      if (commits.length > 0) {
        const startRev = splitSeed % (commits.length + 1)
        let partialMirror = snapshotsByRevision.get(startRev)!
        for (const commit of coalesced) {
          if (commit.revision <= startRev) continue
          partialMirror = applyWireChanges(partialMirror, commit.changes, true)
        }
        expect(partialMirror).toEqual(expected)
        expect([...partialMirror.map]).toEqual([...expected.map])
        expect([...partialMirror.set]).toEqual([...expected.set])

        const suffix = commits.filter((commit) => commit.revision > startRev)
        const squashedSuffix = squashCommitBatch(suffix)
        const partialSquashedMirror = applyWireChangeGroups(
          snapshotsByRevision.get(startRev)!,
          squashedSuffix.map((commit) => commit.changes),
          true,
        )
        expect(partialSquashedMirror).toEqual(expected)
        expect([...partialSquashedMirror.map]).toEqual([...expected.map])
        expect([...partialSquashedMirror.set]).toEqual([...expected.set])
      }
    }),
    { numRuns: 100 },
  )
})

/**
 * API v2 producer contract tests for pi-agy-native.
 *
 * Covers the shared fixture self-check, snapshot construction rules,
 * immutable `segment`/`afterContentIndex` anchors, `decodeHistory` branches,
 * synchronous discovery, connection lifecycle and strict claim-ownership
 * isolation (A/B double connection competition).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  NativeUiBridge,
  decodeToolsEntry,
  normalizeRequestSnapshot,
  UI_DISCOVER_CHANNEL,
  UI_READY_CHANNEL,
} from '../src/ui-bridge.ts'
const here = dirname(fileURLToPath(import.meta.url))
const fixtureDir = join(here, 'fixtures', 'ui-api-v2')

const SESSION = 'sess-synth-01'

function loadFixtures() {
  const files = readdirSync(fixtureDir)
    .filter((f) => f.endsWith('.json'))
    .sort()
  const fixtures = files.map((f) =>
    JSON.parse(readFileSync(join(fixtureDir, f), 'utf8')),
  )
  assert.equal(files.length, 6, 'expected exactly six shared fixtures')
  return fixtures
}

function newBridge(hooks) {
  const bridge = new NativeUiBridge({
    generation: 'gen-synth-test',
    hooks: {
      onClaimAcquired: hooks?.onClaimAcquired ?? (() => {}),
      onClaimReleased: hooks?.onClaimReleased ?? (() => {}),
    },
  })
  bridge.setSession(SESSION)
  bridge.refreshScope()
  return bridge
}

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

test('shared fixtures: six synthetic contract fixtures exist and are well formed', () => {
  const fixtures = loadFixtures()
  const names = fixtures.map((f) => f.name).sort()
  assert.deepEqual(names, [
    'late-update',
    'legacy-history',
    'parallel-error',
    'success',
    'truncated-output',
    'waiting-cancel',
  ])
  for (const fixture of fixtures) {
    assert.equal(fixture.fixtureVersion, 2)
    assert.equal(fixture.initial.apiVersion, 2)
    assert.ok(fixture.initial.sessionKey.startsWith('sess-synth'))
    assert.ok(fixture.initial.scopeKey.startsWith('scope-'))
    for (const event of fixture.events) {
      assert.equal(event.apiVersion, 2)
      assert.ok(event.request.requestId.startsWith('req-synth'))
      assert.ok(event.sequence > 0)
      assert.ok(event.request.revision >= 1)
    }
    // Synthetic-only guard: no absolute host paths or credential-looking text.
    const serialized = JSON.stringify(fixture)
    assert.ok(!serialized.includes('/Users/'), 'fixture must not contain host paths')
    assert.ok(!serialized.includes('/home/'), 'fixture must not contain host paths')
    assert.ok(!/sk-[A-Za-z0-9]{16,}/.test(serialized), 'fixture must not contain keys')
  }
})

test('shared fixtures: replaying events reproduces expectedRequests', () => {
  for (const fixture of loadFixtures()) {
    const merged = []
    for (const event of fixture.events) {
      const index = merged.findIndex(
        (r) => r.requestId === event.request.requestId,
      )
      if (index === -1) {
        merged.push(event.request)
      } else if (event.request.revision > merged[index].revision) {
        merged[index] = event.request
      }
    }
    merged.sort((a, b) => a.requestId.localeCompare(b.requestId))
    assert.deepEqual(
      merged,
      fixture.expectedRequests,
      `fixture ${fixture.name} expectedRequests mismatch`,
    )
  }
})

test('shared fixtures: decodeHistory reproduces expectedHistory', () => {
  const bridge = newBridge()
  for (const fixture of loadFixtures()) {
    const decoded = fixture.history.map((entry) =>
      bridge.api().decodeHistory(entry),
    )
    assert.deepEqual(
      decoded,
      fixture.expectedHistory,
      `fixture ${fixture.name} expectedHistory mismatch`,
    )
  }
})

test('shared fixtures: every event sequence is strictly increasing', () => {
  for (const fixture of loadFixtures()) {
    let previous = fixture.initial.sequence
    for (const event of fixture.events) {
      assert.ok(
        event.sequence > previous,
        `fixture ${fixture.name} sequence must increase`,
      )
      previous = event.sequence
    }
  }
})

test('shared fixtures: success fixture ends in a completed idle request', () => {
  const fixture = loadFixtures().find((f) => f.name === 'success')
  const request = fixture.expectedRequests[0]
  assert.equal(request.outcome, 'completed')
  assert.equal(request.phase, 'idle')
  assert.equal(request.tools.length, 1)
  assert.equal(request.tools[0].toolName, 'bash')
  assert.equal(request.tools[0].status, 'completed')
  assert.equal(request.tools[0].order, 0)
  assert.equal(request.tools[0].segment, 0)
  assert.equal(request.tools[0].afterContentIndex, -1)
})

test('shared fixtures: parallel-error keeps stable order and failed exit code', () => {
  const fixture = loadFixtures().find((f) => f.name === 'parallel-error')
  const request = fixture.expectedRequests[0]
  assert.deepEqual(
    request.tools.map((t) => [t.toolCallId, t.order]),
    [
      ['call-synth-p1', 0],
      ['call-synth-p2', 1],
    ],
  )
  const failed = request.tools.find((t) => t.toolCallId === 'call-synth-p2')
  assert.equal(failed.exitCode, 2)
  // A non-zero exit code is a failure even though the provider reported
  // the tool call as "completed".
  assert.equal(failed.status, 'failed')
  const ok = request.tools.find((t) => t.toolCallId === 'call-synth-p1')
  assert.equal(ok.status, 'completed')
  // Tool failure does not automatically fail the whole request.
  assert.equal(request.outcome, 'completed')
})

test('shared fixtures: waiting-cancel marks pending tools cancelled', () => {
  const fixture = loadFixtures().find((f) => f.name === 'waiting-cancel')
  const request = fixture.expectedRequests[0]
  assert.equal(request.outcome, 'cancelled')
  assert.equal(request.phase, 'idle')
  assert.equal(request.tools[0].status, 'cancelled')
})

test('shared fixtures: late-update keeps terminal outcome with growing revision', () => {
  const fixture = loadFixtures().find((f) => f.name === 'late-update')
  const request = fixture.expectedRequests[0]
  assert.equal(request.outcome, 'completed')
  assert.equal(request.phase, 'idle')
  assert.equal(request.tools[0].outputText, 'match-1')
  const revisions = fixture.events
    .filter((e) => e.request.requestId === request.requestId)
    .map((e) => e.request.revision)
  for (let i = 1; i < revisions.length; i++) {
    assert.ok(revisions[i] > revisions[i - 1], 'revision must increase')
  }
})

test('shared fixtures: legacy-history decodes to unknown outcome without ui', () => {
  const fixture = loadFixtures().find((f) => f.name === 'legacy-history')
  const result = fixture.expectedHistory[0]
  assert.equal(result.kind, 'supported')
  if (result.kind !== 'supported') return
  assert.equal(result.legacy, true)
  assert.equal(result.request.requestId, 'legacy:entry-synth-legacy-01')
  assert.equal(result.request.outcome, 'unknown')
  assert.equal(result.request.phase, 'idle')
  assert.equal(result.request.boundaryEntryId, null)
  assert.equal(result.request.revision, 1)
  assert.deepEqual(
    result.request.tools.map((t) => [t.toolName, t.segment, t.afterContentIndex]),
    [
      ['bash', 0, -1],
      ['read', 0, -1],
    ],
  )
  assert.equal(result.request.tools[0].outputTruncated, undefined)
})

test('shared fixtures: truncated-output preserves the three-state truncation flag', () => {
  const fixture = loadFixtures().find((f) => f.name === 'truncated-output')
  const tools = fixture.expectedRequests[0].tools
  const byId = new Map(tools.map((t) => [t.toolCallId, t]))
  assert.equal(byId.get('call-synth-t1').outputTruncated, false)
  assert.equal(byId.get('call-synth-t2').outputTruncated, true)
  assert.equal(byId.get('call-synth-t3').outputTruncated, undefined)
})

// ---------------------------------------------------------------------------
// decodeHistory branches
// ---------------------------------------------------------------------------

test('decodeHistory: unsupported custom type', () => {
  const result = decodeToolsEntry({
    id: 'x',
    customType: 'other-type',
    data: {},
  })
  assert.deepEqual(result, { kind: 'unsupported', reason: 'type' })
})

test('decodeHistory: v1 and unknown ui apiVersion yield version rejection', () => {
  for (const apiVersion of [1, 3, 99]) {
    const result = decodeToolsEntry({
      id: 'x',
      customType: 'pi-agy-native-tools',
      data: { ui: { apiVersion, request: {} } },
    })
    assert.deepEqual(result, { kind: 'unsupported', reason: 'version' })
  }
})

test('decodeHistory: malformed v2 payload yields malformed rejection', () => {
  const result = decodeToolsEntry({
    id: 'x',
    customType: 'pi-agy-native-tools',
    data: {
      ui: {
        apiVersion: 2,
        request: { requestId: 'r', revision: 0, outcome: 'completed', phase: 'idle', tools: [] },
      },
    },
  })
  assert.deepEqual(result, { kind: 'unsupported', reason: 'malformed' })
})

test('decodeHistory: rejects missing segment or invalid afterContentIndex', () => {
  const baseRequest = {
    requestId: 'req-bad-anchor',
    boundaryEntryId: null,
    revision: 1,
    outcome: 'completed',
    phase: 'idle',
  }
  const badTools = [
    { toolCallId: 'c1', order: 0, afterContentIndex: 0, toolName: 'bash', args: {}, status: 'completed' },
    { toolCallId: 'c1', order: 0, segment: -1, afterContentIndex: 0, toolName: 'bash', args: {}, status: 'completed' },
    { toolCallId: 'c1', order: 0, segment: 0.5, afterContentIndex: 0, toolName: 'bash', args: {}, status: 'completed' },
    { toolCallId: 'c1', order: 0, segment: 0, toolName: 'bash', args: {}, status: 'completed' },
    { toolCallId: 'c1', order: 0, segment: 0, afterContentIndex: -2, toolName: 'bash', args: {}, status: 'completed' },
    { toolCallId: 'c1', order: 0, segment: 0, afterContentIndex: 1.5, toolName: 'bash', args: {}, status: 'completed' },
    { toolCallId: 'c1', order: 0, segment: 0, afterContentIndex: Number.MAX_SAFE_INTEGER + 1, toolName: 'bash', args: {}, status: 'completed' },
    { toolCallId: 'c1', order: 0, segment: '0', afterContentIndex: 0, toolName: 'bash', args: {}, status: 'completed' },
  ]
  for (const tool of badTools) {
    assert.deepEqual(
      decodeToolsEntry({
        id: 'e-bad',
        customType: 'pi-agy-native-tools',
        data: { ui: { apiVersion: 2, request: { ...baseRequest, tools: [tool] } } },
      }),
      { kind: 'unsupported', reason: 'malformed' },
    )
  }
})

test('decodeHistory: non-object ui yields malformed rejection', () => {
  const result = decodeToolsEntry({
    id: 'x',
    customType: 'pi-agy-native-tools',
    data: { ui: 'bad', toolCalls: [] },
  })
  assert.deepEqual(result, { kind: 'unsupported', reason: 'malformed' })
})

test('decodeHistory: legacy record without toolCalls yields malformed rejection', () => {
  const result = decodeToolsEntry({
    id: 'x',
    customType: 'pi-agy-native-tools',
    data: { modelId: 'm', mode: 'default' },
  })
  assert.deepEqual(result, { kind: 'unsupported', reason: 'malformed' })
})

test('decodeHistory: supported v2 payload round-trips with anchors', () => {
  const request = {
    requestId: 'req-1',
    boundaryEntryId: 'entry-1',
    revision: 3,
    outcome: 'completed',
    phase: 'idle',
    startedAt: 1,
    endedAt: 2,
    tools: [
      {
        toolCallId: 'c1',
        order: 0,
        segment: 0,
        afterContentIndex: 1,
        toolName: 'bash',
        args: { command: 'ls' },
        status: 'completed',
        outputText: 'ok',
        outputTruncated: false,
        exitCode: 0,
      },
      {
        toolCallId: 'c2',
        order: 1,
        segment: 1,
        afterContentIndex: 3,
        toolName: 'read',
        args: { path: 'a.txt' },
        status: 'completed',
      },
    ],
  }
  const result = decodeToolsEntry({
    id: 'e1',
    customType: 'pi-agy-native-tools',
    data: { ui: { apiVersion: 2, request } },
  })
  assert.equal(result.kind, 'supported')
  if (result.kind !== 'supported') return
  assert.equal(result.legacy, false)
  assert.deepEqual(result.request, request)
})

test('normalizeRequestSnapshot: rejects non-2 explicit apiVersion, non-JSON args, and bad status', () => {
  assert.equal(
    normalizeRequestSnapshot({
      apiVersion: 1,
      requestId: 'r',
      revision: 1,
      outcome: 'completed',
      phase: 'idle',
      tools: [],
    }),
    undefined,
  )
  assert.equal(
    normalizeRequestSnapshot({
      requestId: 'r',
      revision: 1,
      outcome: 'completed',
      phase: 'idle',
      tools: [
        { toolCallId: 'c', order: 0, segment: 0, afterContentIndex: -1, toolName: 'bash', args: {}, status: 'weird' },
      ],
    }),
    undefined,
  )
  assert.equal(
    normalizeRequestSnapshot({
      requestId: 'r',
      revision: 1,
      outcome: 'completed',
      phase: 'idle',
      tools: [
        {
          toolCallId: 'c',
          order: 0,
          segment: 0,
          afterContentIndex: -1,
          toolName: 'bash',
          args: { fn: () => 1 },
          status: 'completed',
        },
      ],
    }),
    undefined,
  )
})

// ---------------------------------------------------------------------------
// Discovery and connection lifecycle
// ---------------------------------------------------------------------------

test('discovery: accept() is called synchronously and yields the API reference', () => {
  const bridge = newBridge()
  let received
  const returned = bridge.handleDiscover({
    apiVersion: 2,
    accept(api) {
      received = api
    },
  })
  assert.equal(returned, true)
  assert.ok(received)
  assert.equal(received.apiVersion, 2)
  assert.equal(received.generation, bridge.generation)
})

test('discovery: v1 and unknown apiVersion are ignored', () => {
  for (const apiVersion of [1, 3, 99]) {
    const bridge = newBridge()
    let called = false
    const returned = bridge.handleDiscover({
      apiVersion,
      accept() {
        called = true
      },
    })
    assert.equal(returned, false)
    assert.equal(called, false)
  }
})

test('connect: session mismatch returns undefined', () => {
  const bridge = newBridge()
  const connection = bridge.connect({
    sessionKey: 'other-session',
    onRequest: () => {},
    onClose: () => {},
  })
  assert.equal(connection, undefined)
})

test('connect: snapshot is captured at the current watermark and callbacks stay silent', () => {
  const bridge = newBridge()
  let requests = 0
  let closes = 0
  const connection = bridge.connect({
    sessionKey: SESSION,
    onRequest: () => {
      requests++
    },
    onClose: () => {
      closes++
    },
  })
  assert.equal(requests, 0)
  assert.equal(closes, 0)
  const before = connection.snapshot.sequence
  bridge.beginRequest({ requestId: 'req-a', boundaryEntryId: null })
  assert.ok(connection.snapshot.sequence === before)
  assert.equal(requests, 1)
})

test('snapshots and events are immutable at runtime, including nested args', () => {
  const bridge = newBridge()
  const events = []
  const connection = bridge.connect({
    sessionKey: SESSION,
    onRequest: (event) => events.push(event),
    onClose: () => {},
  })
  bridge.beginRequest({ requestId: 'req-immutable', boundaryEntryId: null })
  bridge.updateTool('req-immutable', {
    toolCallId: 'call-immutable',
    toolName: 'bash',
    args: { command: 'ls', nested: { safe: true } },
    status: 'in_progress',
  })
  const event = events.at(-1)
  assert.equal(Object.isFrozen(event), true)
  assert.equal(Object.isFrozen(event.request), true)
  assert.equal(Object.isFrozen(event.request.tools), true)
  assert.equal(Object.isFrozen(event.request.tools[0]), true)
  assert.equal(Object.isFrozen(event.request.tools[0].args), true)
  assert.equal(Object.isFrozen(event.request.tools[0].args.nested), true)
  assert.throws(() => {
    event.request.tools[0].args.nested.safe = false
  }, TypeError)
  assert.equal(
    bridge.getRequest('req-immutable').tools[0].args.nested.safe,
    true,
    'consumer mutations must not affect Native state',
  )
  assert.equal(Object.isFrozen(connection.snapshot), true)
})

test('connect: later events carry a strictly greater sequence than the snapshot', () => {
  const bridge = newBridge()
  const events = []
  const connection = bridge.connect({
    sessionKey: SESSION,
    onRequest: (event) => events.push(event),
    onClose: () => {},
  })
  bridge.beginRequest({ requestId: 'req-a', boundaryEntryId: null })
  assert.ok(events.length > 0)
  for (const event of events) {
    assert.ok(event.sequence > connection.snapshot.sequence)
  }
})

test('claim: repeated claim on the same connection is idempotent', () => {
  const bridge = newBridge()
  const connection = bridge.connect({
    sessionKey: SESSION,
    onRequest: () => {},
    onClose: () => {},
  })
  assert.equal(connection.claim(), true)
  assert.equal(connection.claim(), true)
  assert.equal(bridge.claimed, true)
})

test('claim: close is idempotent and releases ownership', () => {
  let releases = 0
  const bridge = newBridge({ onClaimReleased: () => releases++ })
  const connection = bridge.connect({
    sessionKey: SESSION,
    onRequest: () => {},
    onClose: () => {},
  })
  assert.equal(connection.claim(), true)
  connection.close()
  connection.close()
  assert.equal(releases, 1)
  assert.equal(bridge.claimed, false)
})

test('claim: A/B double connection competition isolates ownership', () => {
  let acquired = 0
  let released = 0
  const bridge = newBridge({
    onClaimAcquired: () => acquired++,
    onClaimReleased: () => released++,
  })
  const a = bridge.connect({
    sessionKey: SESSION,
    onRequest: () => {},
    onClose: () => {},
  })
  const b = bridge.connect({
    sessionKey: SESSION,
    onRequest: () => {},
    onClose: () => {},
  })
  assert.equal(a.claim(), true)
  assert.equal(b.claim(), false)
  assert.equal(acquired, 1)
  // B closes: must not release A's ownership and must not restore base state.
  b.close()
  assert.equal(bridge.claimed, true)
  assert.equal(released, 0)
  assert.equal(a.claim(), true)
  // Only A releasing restores the base state.
  a.close()
  assert.equal(bridge.claimed, false)
  assert.equal(released, 1)
})

test('claim: a consumer callback error closes only the failing connection', () => {
  let released = 0
  const bridge = newBridge({ onClaimReleased: () => released++ })
  const a = bridge.connect({
    sessionKey: SESSION,
    onRequest: () => {},
    onClose: () => {},
  })
  assert.equal(a.claim(), true)
  const b = bridge.connect({
    sessionKey: SESSION,
    onRequest: () => {
      throw new Error('consumer boom')
    },
    onClose: () => {},
  })
  bridge.beginRequest({ requestId: 'req-a', boundaryEntryId: null })
  // The failing consumer must not have taken ownership nor released A.
  assert.equal(bridge.claimed, true)
  assert.equal(released, 0)
  assert.equal(a.claim(), true)
})

test('scope: refreshing the scope closes old connections with scope_changed', () => {
  const reasons = []
  const bridge = newBridge()
  const connection = bridge.connect({
    sessionKey: SESSION,
    onRequest: () => {},
    onClose: (reason) => reasons.push(reason),
  })
  assert.equal(connection.claim(), true)
  bridge.refreshScope()
  assert.deepEqual(reasons, ['scope_changed'])
  assert.equal(bridge.claimed, false)
})

test('scope: a stale-scope connection closing later does not affect the new scope', () => {
  let released = 0
  const bridge = newBridge({ onClaimReleased: () => released++ })
  const stale = bridge.connect({
    sessionKey: SESSION,
    onRequest: () => {},
    onClose: () => {},
  })
  assert.equal(stale.claim(), true)
  bridge.refreshScope()
  // The stale holder was already invalidated; the release happened once.
  assert.equal(released, 1)
  const fresh = bridge.connect({
    sessionKey: SESSION,
    onRequest: () => {},
    onClose: () => {},
  })
  assert.equal(fresh.claim(), true)
  // Late close of the stale connection must not release the fresh owner.
  stale.close()
  assert.equal(bridge.claimed, true)
  assert.equal(released, 1)
  assert.equal(fresh.claim(), true)
})

test('snapshot: requests are scoped to the active scope key', () => {
  const bridge = newBridge()
  bridge.beginRequest({ requestId: 'req-a', boundaryEntryId: null })
  assert.equal(bridge.buildLiveSnapshot().requests.length, 1)
  bridge.refreshScope()
  assert.equal(bridge.buildLiveSnapshot().requests.length, 0)
})

test('updateTool: locks segment and afterContentIndex on first creation', () => {
  const bridge = newBridge()
  bridge.beginRequest({ requestId: 'req-lock', boundaryEntryId: null })
  bridge.updateTool('req-lock', {
    toolCallId: 'call-1',
    toolName: 'bash',
    args: { command: 'ls' },
    status: 'in_progress',
    segment: 0,
    afterContentIndex: 1,
  })
  bridge.updateTool('req-lock', {
    toolCallId: 'call-1',
    toolName: 'bash',
    args: { command: 'ls' },
    status: 'completed',
    segment: 9,
    afterContentIndex: 99,
  })
  const tool = bridge.getRequest('req-lock').tools[0]
  assert.equal(tool.segment, 0)
  assert.equal(tool.afterContentIndex, 1)
  assert.equal(tool.status, 'completed')
  assert.throws(() => {
    bridge.updateTool('req-lock', {
      toolCallId: 'call-bad-seg',
      toolName: 'bash',
      args: {},
      status: 'in_progress',
      segment: -1,
      afterContentIndex: 0,
    })
  }, RangeError)
  assert.throws(() => {
    bridge.updateTool('req-lock', {
      toolCallId: 'call-bad-idx',
      toolName: 'bash',
      args: {},
      status: 'in_progress',
      segment: 0,
      afterContentIndex: -2,
    })
  }, RangeError)
})

test('channels: discovery and ready channel names match the contract', () => {
  assert.equal(UI_DISCOVER_CHANNEL, 'pi-agy-native:ui-discover:v2')
  assert.equal(UI_READY_CHANNEL, 'pi-agy-native:ui-ready:v2')
})

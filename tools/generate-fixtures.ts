/**
 * Generator for the six shared API v1 contract fixtures.
 *
 * Each fixture is produced by driving the real `NativeUiBridge` state machine
 * so the JSON files cannot drift from the implementation. All identifiers and
 * contents are synthetic.
 *
 * Run: node --experimental-strip-types tools/generate-fixtures.ts
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NativeUiBridge } from '../src/ui-bridge.ts'
import type {
  ContractFixture,
  HistoryEnvelope,
  RequestEvent,
  RequestSnapshot,
} from '../src/types.ts'

const here = dirname(fileURLToPath(import.meta.url))
const outDir = join(here, '..', 'tests', 'fixtures', 'ui-api-v1')

const SESSION = 'sess-synth-01'
const SCOPE = 'scope-synth-01'
const GENERATION = 'gen-synth-01'

function newBridge(): NativeUiBridge {
  const bridge = new NativeUiBridge({ generation: GENERATION })
  bridge.setSession(SESSION)
  bridge.refreshScope()
  return bridge
}

function snapshotOf(bridge: NativeUiBridge): ContractFixture['initial'] {
  return bridge.buildLiveSnapshot()
}

/** Merge helper mirroring the documented consumer merge rules. */
function merge(
  base: readonly RequestSnapshot[],
  incoming: RequestSnapshot,
): RequestSnapshot[] {
  const index = base.findIndex((r) => r.requestId === incoming.requestId)
  if (index === -1) return [...base, incoming].sort((a, b) => a.requestId.localeCompare(b.requestId))
  const merged = [...base]
  if (incoming.revision > merged[index].revision) merged[index] = incoming
  return merged.sort((a, b) => a.requestId.localeCompare(b.requestId))
}

function finalize(
  fixture: Omit<ContractFixture, 'fixtureVersion' | 'name'>,
): ContractFixture {
  return { fixtureVersion: 1, ...fixture }
}

function write(fixture: ContractFixture): void {
  mkdirSync(outDir, { recursive: true })
  const path = join(outDir, `${fixture.name}.json`)
  writeFileSync(path, `${JSON.stringify(fixture, null, 2)}\n`, 'utf8')
  console.log(`wrote ${path}`)
}

// ---------------------------------------------------------------------------
// success.json
// ---------------------------------------------------------------------------
{
  const bridge = newBridge()
  const events: RequestEvent[] = []
  const collect = (event: RequestEvent) => {
    events.push(event)
  }
  const connection = bridge.connect({
    sessionKey: SESSION,
    onRequest: collect,
    onClose: () => {},
  })!
  const initial = snapshotOf(bridge)

  bridge.beginRequest({
    requestId: 'req-synth-success',
    boundaryEntryId: 'entry-synth-user-01',
    startedAt: 1_700_000_000_000,
  })
  bridge.setPhase('req-synth-success', 'executing')
  bridge.updateTool('req-synth-success', {
    toolCallId: 'call-synth-1',
    toolName: 'bash',
    rawName: 'run_command',
    args: { command: 'ls -la' },
    status: 'in_progress',
    observedStartAt: 1_700_000_001_000,
  })
  bridge.updateTool('req-synth-success', {
    toolCallId: 'call-synth-1',
    toolName: 'bash',
    rawName: 'run_command',
    args: { command: 'ls -la' },
    status: 'completed',
    outputText: 'total 0\ndrwxr-xr-x 2 root root 4096 .',
    exitCode: 0,
    observedStartAt: 1_700_000_001_000,
    endedAt: 1_700_000_002_000,
    durationMs: 1000,
  })
  bridge.finalizeRequest('req-synth-success', 'completed', {
    endedAt: 1_700_000_003_000,
  })

  const expectedRequests: RequestSnapshot[] = []
  for (const event of events) {
    const next = merge(expectedRequests, event.request)
    expectedRequests.splice(0, expectedRequests.length, ...next)
  }

  const history: HistoryEnvelope[] = [
    {
      id: 'entry-synth-tools-01',
      customType: 'pi-agy-native-tools',
      data: {
        modelId: 'synth-model',
        mode: 'default',
        toolCalls: [],
        durationMs: 1000,
        ui: {
          apiVersion: 1,
          request: expectedRequests[0],
        },
      },
    },
  ]

  write(
    finalize({
      name: 'success',
      initial,
      events,
      history,
      expectedRequests,
      expectedHistory: history.map((entry) => bridge.api().decodeHistory(entry)),
    }),
  )
  connection.close()
}

// ---------------------------------------------------------------------------
// parallel-error.json
// ---------------------------------------------------------------------------
{
  const bridge = newBridge()
  const events: RequestEvent[] = []
  bridge.connect({
    sessionKey: SESSION,
    onRequest: (event) => {
      events.push(event)
    },
    onClose: () => {},
  })
  const initial = snapshotOf(bridge)

  bridge.beginRequest({
    requestId: 'req-synth-parallel',
    boundaryEntryId: 'entry-synth-user-02',
    startedAt: 1_700_000_100_000,
  })
  bridge.setPhase('req-synth-parallel', 'executing')
  bridge.updateTool('req-synth-parallel', {
    toolCallId: 'call-synth-p1',
    toolName: 'read',
    rawName: 'read_file',
    args: { path: 'a.txt' },
    status: 'in_progress',
    observedStartAt: 1_700_000_101_000,
  })
  bridge.updateTool('req-synth-parallel', {
    toolCallId: 'call-synth-p2',
    toolName: 'bash',
    rawName: 'run_command',
    args: { command: 'false' },
    status: 'in_progress',
    observedStartAt: 1_700_000_101_500,
  })
  bridge.updateTool('req-synth-parallel', {
    toolCallId: 'call-synth-p1',
    toolName: 'read',
    rawName: 'read_file',
    args: { path: 'a.txt' },
    status: 'completed',
    outputText: 'alpha',
    exitCode: 0,
    observedStartAt: 1_700_000_101_000,
    endedAt: 1_700_000_102_000,
    durationMs: 1000,
  })
  // Non-zero exit code must be reported as failed even though the raw status
  // says "completed".
  bridge.updateTool('req-synth-parallel', {
    toolCallId: 'call-synth-p2',
    toolName: 'bash',
    rawName: 'run_command',
    args: { command: 'false' },
    status: 'completed',
    outputText: 'command failed',
    exitCode: 2,
    observedStartAt: 1_700_000_101_500,
    endedAt: 1_700_000_102_500,
    durationMs: 1000,
  })
  bridge.finalizeRequest('req-synth-parallel', 'completed', {
    endedAt: 1_700_000_103_000,
  })

  const expectedRequests: RequestSnapshot[] = []
  for (const event of events) {
    expectedRequests.splice(0, expectedRequests.length, ...merge(expectedRequests, event.request))
  }

  const history: HistoryEnvelope[] = []
  write(
    finalize({
      name: 'parallel-error',
      initial,
      events,
      history,
      expectedRequests,
      expectedHistory: [],
    }),
  )
}

// ---------------------------------------------------------------------------
// waiting-cancel.json
// ---------------------------------------------------------------------------
{
  const bridge = newBridge()
  const events: RequestEvent[] = []
  bridge.connect({
    sessionKey: SESSION,
    onRequest: (event) => {
      events.push(event)
    },
    onClose: () => {},
  })
  const initial = snapshotOf(bridge)

  bridge.beginRequest({
    requestId: 'req-synth-wait',
    boundaryEntryId: 'entry-synth-user-03',
    startedAt: 1_700_000_200_000,
  })
  bridge.setPhase('req-synth-wait', 'executing')
  bridge.updateTool('req-synth-wait', {
    toolCallId: 'call-synth-w1',
    toolName: 'bash',
    rawName: 'run_command',
    args: { command: 'sleep 10' },
    status: 'in_progress',
    observedStartAt: 1_700_000_201_000,
  })
  bridge.setPhase('req-synth-wait', 'waiting_permission', 'run_command')
  bridge.setPhase('req-synth-wait', 'cancelling')
  bridge.finalizeRequest('req-synth-wait', 'cancelled', {
    endedAt: 1_700_000_202_000,
  })

  const expectedRequests: RequestSnapshot[] = []
  for (const event of events) {
    expectedRequests.splice(0, expectedRequests.length, ...merge(expectedRequests, event.request))
  }

  const history: HistoryEnvelope[] = []
  write(
    finalize({
      name: 'waiting-cancel',
      initial,
      events,
      history,
      expectedRequests,
      expectedHistory: [],
    }),
  )
}

// ---------------------------------------------------------------------------
// late-update.json
// ---------------------------------------------------------------------------
{
  const bridge = newBridge()
  const events: RequestEvent[] = []
  bridge.connect({
    sessionKey: SESSION,
    onRequest: (event) => {
      events.push(event)
    },
    onClose: () => {},
  })
  const initial = snapshotOf(bridge)

  bridge.beginRequest({
    requestId: 'req-synth-late',
    boundaryEntryId: 'entry-synth-user-04',
    startedAt: 1_700_000_300_000,
  })
  bridge.setPhase('req-synth-late', 'executing')
  bridge.updateTool('req-synth-late', {
    toolCallId: 'call-synth-l1',
    toolName: 'grep',
    rawName: 'grep_search',
    args: { pattern: 'needle' },
    status: 'completed',
    exitCode: 0,
    observedStartAt: 1_700_000_301_000,
    endedAt: 1_700_000_301_800,
    durationMs: 800,
  })
  bridge.finalizeRequest('req-synth-late', 'completed', {
    endedAt: 1_700_000_302_000,
  })
  // Terminal request may still be completed with a higher revision; it must
  // not resurrect the request into a running state.
  bridge.updateTool('req-synth-late', {
    toolCallId: 'call-synth-l1',
    toolName: 'grep',
    rawName: 'grep_search',
    args: { pattern: 'needle' },
    status: 'completed',
    outputText: 'match-1',
    exitCode: 0,
    observedStartAt: 1_700_000_301_000,
    endedAt: 1_700_000_303_000,
    durationMs: 2000,
  })

  const expectedRequests: RequestSnapshot[] = []
  for (const event of events) {
    expectedRequests.splice(0, expectedRequests.length, ...merge(expectedRequests, event.request))
  }

  const history: HistoryEnvelope[] = []
  write(
    finalize({
      name: 'late-update',
      initial,
      events,
      history,
      expectedRequests,
      expectedHistory: [],
    }),
  )
}

// ---------------------------------------------------------------------------
// legacy-history.json
// ---------------------------------------------------------------------------
{
  const bridge = newBridge()
  const initial = snapshotOf(bridge)
  const events: RequestEvent[] = []
  const history: HistoryEnvelope[] = [
    {
      id: 'entry-synth-legacy-01',
      customType: 'pi-agy-native-tools',
      data: {
        modelId: 'synth-model',
        mode: 'default',
        durationMs: 4200,
        toolCalls: [
          {
            id: 'call-synth-legacy-1',
            name: 'run_command',
            title: 'run_command',
            status: 'completed',
            argsSummary: 'ls -la',
            rawArgs: { CommandLine: 'ls -la' },
            outputText: 'total 0',
            exitCode: 0,
            durationMs: 900,
          },
          {
            id: 'call-synth-legacy-2',
            name: 'read_file',
            title: 'read_file',
            status: 'failed',
            argsSummary: 'a.txt',
            rawArgs: { Path: 'a.txt' },
            outputText: 'missing',
            exitCode: 1,
            durationMs: 300,
          },
        ],
      },
    },
  ]
  const expectedHistory = history.map((entry) => bridge.api().decodeHistory(entry))
  write(
    finalize({
      name: 'legacy-history',
      initial,
      events,
      history,
      expectedRequests: [],
      expectedHistory,
    }),
  )
}

// ---------------------------------------------------------------------------
// truncated-output.json
// ---------------------------------------------------------------------------
{
  const bridge = newBridge()
  const events: RequestEvent[] = []
  bridge.connect({
    sessionKey: SESSION,
    onRequest: (event) => {
      events.push(event)
    },
    onClose: () => {},
  })
  const initial = snapshotOf(bridge)

  bridge.beginRequest({
    requestId: 'req-synth-trunc',
    boundaryEntryId: 'entry-synth-user-06',
    startedAt: 1_700_000_400_000,
  })
  bridge.setPhase('req-synth-trunc', 'executing')
  bridge.updateTool('req-synth-trunc', {
    toolCallId: 'call-synth-t1',
    toolName: 'bash',
    rawName: 'run_command',
    args: { command: 'cat big.txt' },
    status: 'in_progress',
    observedStartAt: 1_700_000_401_000,
  })
  bridge.updateTool('req-synth-trunc', {
    toolCallId: 'call-synth-t1',
    toolName: 'bash',
    rawName: 'run_command',
    args: { command: 'cat big.txt' },
    status: 'completed',
    outputText: 'short output',
    outputTruncated: false,
    exitCode: 0,
    observedStartAt: 1_700_000_401_000,
    endedAt: 1_700_000_402_000,
    durationMs: 1000,
  })
  bridge.updateTool('req-synth-trunc', {
    toolCallId: 'call-synth-t2',
    toolName: 'read',
    rawName: 'read_file',
    args: { path: 'big.txt' },
    status: 'completed',
    outputText: 'head',
    outputTruncated: true,
    exitCode: 0,
    observedStartAt: 1_700_000_401_500,
    endedAt: 1_700_000_402_500,
    durationMs: 1000,
  })
  bridge.updateTool('req-synth-trunc', {
    toolCallId: 'call-synth-t3',
    toolName: 'write',
    rawName: 'write_file',
    args: { path: 'c.txt' },
    status: 'completed',
    outputText: 'written',
    exitCode: 0,
    observedStartAt: 1_700_000_401_800,
    endedAt: 1_700_000_402_800,
    durationMs: 1000,
  })
  bridge.finalizeRequest('req-synth-trunc', 'completed', {
    endedAt: 1_700_000_403_000,
  })

  const expectedRequests: RequestSnapshot[] = []
  for (const event of events) {
    expectedRequests.splice(0, expectedRequests.length, ...merge(expectedRequests, event.request))
  }

  const history: HistoryEnvelope[] = []
  write(
    finalize({
      name: 'truncated-output',
      initial,
      events,
      history,
      expectedRequests,
      expectedHistory: [],
    }),
  )
}

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai'
import { AcpClient } from '../src/acp-client.ts'
import { ModelCatalog } from '../src/catalog.ts'
import {
  mapRpivResultToContent,
  parseElicitationFields,
  promptElicitation,
} from '../src/elicitation.ts'
import { JsonRpcPeer, JsonRpcRemoteError } from '../src/jsonrpc.ts'
import {
  promptPermission,
  summarizePermissionToolCall,
} from '../src/permission.ts'
import { formatWorkingToolMessage } from '../src/render.ts'

function createWirePair() {
  const clientToServer = new PassThrough()
  const serverToClient = new PassThrough()
  return { clientToServer, serverToClient }
}

function readJsonLines(stream, onFrame) {
  let buf = ''
  stream.setEncoding('utf8')
  stream.on('data', (chunk) => {
    buf += chunk
    while (true) {
      const idx = buf.indexOf('\n')
      if (idx === -1) break
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      onFrame(JSON.parse(line))
    }
  })
}

test('JsonRpcPeer handles string and numeric request IDs and async handlers', async () => {
  const { clientToServer, serverToClient } = createWirePair()
  const client = new JsonRpcPeer(serverToClient, clientToServer, {
    onRequest: async (method, params) => {
      await new Promise((resolve) => setTimeout(resolve, 10))
      if (method === 'ping') return { pong: params.value }
      throw new Error(`unexpected ${method}`)
    },
    onNotification: () => {},
  })

  const frames = []
  readJsonLines(clientToServer, (frame) => frames.push(frame))

  serverToClient.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 'str-1',
      method: 'ping',
      params: { value: 42 },
    })}\n`,
  )
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(frames.length, 1)
  assert.deepEqual(frames[0], {
    jsonrpc: '2.0',
    id: 'str-1',
    result: { pong: 42 },
  })

  // Outbound numeric request + remote error propagation
  const reqPromise = client.request('broken', { a: 1 })
  await new Promise((resolve) => setTimeout(resolve, 10))
  const sent = frames[1]
  assert.equal(typeof sent.id, 'number')
  serverToClient.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: sent.id,
      error: { code: -32603, message: 'boom' },
    })}\n`,
  )
  await assert.rejects(reqPromise, (err) => {
    assert.ok(err instanceof JsonRpcRemoteError)
    assert.equal(err.rpc.code, -32603)
    return true
  })

  client.close(new Error('done'))
})

test('AcpClient negotiates elicitation capability and handles permission + elicitation + updates', async () => {
  const { clientToServer, serverToClient } = createWirePair()
  let resolveExit
  const exited = new Promise((resolve) => {
    resolveExit = resolve
  })

  let initParams
  let newSessionParams
  const serverFrames = []
  readJsonLines(clientToServer, (frame) => {
    serverFrames.push(frame)
    if (frame.method === 'initialize') {
      initParams = frame.params
      serverToClient.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: frame.id,
          result: { protocolVersion: 1 },
        })}\n`,
      )
    } else if (frame.method === 'session/new') {
      newSessionParams = frame.params
      serverToClient.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: frame.id,
          result: { sessionId: 'sess-1', configOptions: [] },
        })}\n`,
      )
    } else if (frame.method === 'session/prompt') {
      serverToClient.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-1',
            update: {
              sessionUpdate: 'agent_thought_chunk',
              content: { type: 'text', text: 'checking...' },
            },
          },
        })}\n`,
      )
      serverToClient.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 'perm-1',
          method: 'session/request_permission',
          params: {
            sessionId: 'sess-1',
            toolCall: { name: 'run_command', rawInput: { CommandLine: 'ls -la' } },
            options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
          },
        })}\n`,
      )
      setTimeout(() => {
        serverToClient.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: '1',
            method: 'elicitation/create',
            params: {
              sessionId: 'sess-1',
              mode: 'form',
              message: 'Pick one',
              requestedSchema: {
                type: 'object',
                properties: {
                  q1: {
                    type: 'string',
                    title: 'Choice',
                    oneOf: [
                      { const: '1', title: 'Alpha' },
                      { const: '2', title: 'Beta' },
                    ],
                  },
                },
                required: ['q1'],
              },
            },
          })}\n`,
        )
      }, 15)
      setTimeout(() => {
        serverToClient.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: frame.id,
            result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } },
          })}\n`,
        )
      }, 35)
    }
  })

  const client = new AcpClient({
    argv: ['/usr/local/bin/agy', 'acp', '--disable-telemetry'],
    cwd: '/tmp/project',
    spawn: () => ({
      stdin: clientToServer,
      stdout: serverToClient,
      exited,
      terminate: () => resolveExit({ code: 0, signal: null }),
      stderrTail: () => '',
    }),
  })

  await client.start()
  assert.deepEqual(initParams.clientCapabilities, {
    elicitation: { form: {}, url: {} },
  })

  const updates = []
  const session = await client.newSession('/tmp/project', {
    onUpdate: (u) => updates.push(u),
    onPermission: async (req) => {
      assert.equal(req.toolCall?.name, 'run_command')
      return { outcome: 'selected', optionId: 'allow_once' }
    },
    onElicitation: async () => ({
      action: 'accept',
      content: { q1: '2' },
    }),
  })

  assert.equal(session.sessionId, 'sess-1')
  assert.deepEqual(newSessionParams, { cwd: '/tmp/project', mcpServers: [] })

  const promptResult = await client.prompt('sess-1', [{ type: 'text', text: 'hi' }])
  assert.equal(promptResult.stopReason, 'end_turn')
  assert.equal(updates.length, 1)
  assert.equal(updates[0].sessionUpdate, 'agent_thought_chunk')

  const permReply = serverFrames.find((f) => f.id === 'perm-1')
  assert.deepEqual(permReply.result, {
    outcome: { outcome: 'selected', optionId: 'allow_once' },
  })
  const elicitReply = serverFrames.find((f) => f.id === '1')
  assert.deepEqual(elicitReply.result, {
    action: 'accept',
    content: { q1: '2' },
  })

  await client.cancel('sess-1')
  const cancelFrame = serverFrames.find((f) => f.method === 'session/cancel')
  assert.deepEqual(cancelFrame.params, { sessionId: 'sess-1' })

  client.stop()
})

test('parseElicitationFields, mapRpivResultToContent, and promptElicitation fallback', async () => {
  const req = {
    sessionId: 'sess-1',
    mode: 'form',
    message: 'Pick database',
    requestedSchema: {
      type: 'object',
      properties: {
        q1: {
          type: 'string',
          title: 'Which DB?',
          oneOf: [
            { const: '1', title: 'SQLite' },
            { const: '2', title: 'Postgres' },
          ],
        },
        q1_other: {
          type: 'string',
          title: 'Other',
        },
      },
      required: ['q1'],
    },
  }

  const fields = parseElicitationFields(req)
  assert.equal(fields.length, 1)
  assert.equal(fields[0].key, 'q1')
  assert.equal(fields[0].otherKey, 'q1_other')

  const mappedOption = mapRpivResultToContent(
    fields,
    [new Map([['Postgres', '2']])],
    {
      answers: [
        {
          questionIndex: 0,
          question: 'Which DB?',
          kind: 'option',
          answer: 'Postgres',
        },
      ],
      cancelled: false,
    },
  )
  assert.deepEqual(mappedOption, { q1: '2' })

  const mappedCustom = mapRpivResultToContent(
    fields,
    [new Map([['Postgres', '2']])],
    {
      answers: [
        {
          questionIndex: 0,
          question: 'Which DB?',
          kind: 'custom',
          answer: 'DuckDB',
        },
      ],
      cancelled: false,
    },
  )
  assert.deepEqual(mappedCustom, { q1_other: 'DuckDB' })

  // Test fallback prompt when custom UI is omitted
  const resSelectOther = await promptElicitation(
    {
      select: async (_title, items) => items[2], // Other
      input: async () => 'DuckDB',
    },
    req,
  )
  assert.deepEqual(resSelectOther, {
    action: 'accept',
    content: { q1_other: 'DuckDB' },
  })
})

test('promptPermission summarizes rawInput and handles cancel', async () => {
  assert.equal(
    summarizePermissionToolCall({
      name: 'run_command',
      rawInput: { CommandLine: 'git status' },
    }),
    'run_command: git status',
  )

  const selected = await promptPermission(
    { select: async (_title, opts) => opts[0] },
    {
      sessionId: 's',
      toolCall: { name: 'write_to_file', rawInput: { TargetFile: '/a/b.ts' } },
      options: [{ optionId: 'allow_always', name: 'Always allow' }],
    },
  )
  assert.deepEqual(selected, { outcome: 'selected', optionId: 'allow_always' })

  const cancelled = await promptPermission(
    { select: async () => undefined },
    {
      sessionId: 's',
      options: [{ optionId: 'allow_once', name: 'Allow once' }],
    },
  )
  assert.deepEqual(cancelled, { outcome: 'cancelled' })
})

test('AcpClient captures agentVersion/canLoadSession and ignores historical replay during session/load', async () => {
  const { clientToServer, serverToClient } = createWirePair()
  let resolveExit
  const exited = new Promise((resolve) => {
    resolveExit = resolve
  })

  const requests = []
  readJsonLines(clientToServer, (frame) => {
    requests.push(frame)
    if (frame.method === 'initialize') {
      serverToClient.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: frame.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'Antigravity ACP Server', version: '1.5.9' },
            agentCapabilities: { loadSession: true },
          },
        })}\n`,
      )
    } else if (frame.method === 'session/load') {
      // Replay history BEFORE resolving session/load (real agy acp behavior)
      serverToClient.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: frame.params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'historical message' },
            },
          },
        })}\n`,
      )
      setTimeout(() => {
        serverToClient.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: frame.id,
            result: { configOptions: [] },
          })}\n`,
        )
      }, 15)
    } else if (frame.method === 'session/prompt') {
      serverToClient.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: frame.params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'live reply' },
            },
          },
        })}\n`,
      )
      serverToClient.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: frame.id,
          result: { stopReason: 'end_turn' },
        })}\n`,
      )
    }
  })

  const client = new AcpClient({
    argv: ['/usr/local/bin/agy', 'acp', '--disable-telemetry'],
    cwd: '/tmp/project',
    spawn: () => ({
      stdin: clientToServer,
      stdout: serverToClient,
      exited,
      terminate: () => resolveExit({ code: 0, signal: null }),
      stderrTail: () => '',
    }),
  })

  await client.start()
  assert.equal(client.agentVersion, '1.5.9')
  assert.equal(client.canLoadSession, true)

  const liveUpdates = []
  const loaded = await client.loadSession('old-sess-42', '/tmp/project', {
    onUpdate: (u) => liveUpdates.push(u),
  })
  assert.equal(loaded.sessionId, 'old-sess-42')
  // Historical message must NOT appear in liveUpdates
  assert.equal(liveUpdates.length, 0)

  const loadReq = requests.find((r) => r.method === 'session/load')
  assert.deepEqual(loadReq.params, {
    sessionId: 'old-sess-42',
    cwd: '/tmp/project',
    mcpServers: [],
  })

  await client.prompt('old-sess-42', [{ type: 'text', text: 'follow up' }])
  assert.equal(liveUpdates.length, 1)
  assert.equal(liveUpdates[0].content.text, 'live reply')

  client.stop()
})

test('AcpClient.start stops spawned process if initialize fails', async () => {
  const { clientToServer, serverToClient } = createWirePair()
  let resolveExit
  const exited = new Promise((resolve) => {
    resolveExit = resolve
  })
  let terminated = false

  readJsonLines(clientToServer, (frame) => {
    if (frame.method === 'initialize') {
      serverToClient.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: frame.id,
          error: { code: -32000, message: 'init failed' },
        })}\n`,
      )
    }
  })

  const client = new AcpClient({
    argv: ['/usr/local/bin/agy', 'acp'],
    cwd: '/tmp/project',
    spawn: () => ({
      stdin: clientToServer,
      stdout: serverToClient,
      exited,
      terminate: () => {
        terminated = true
        resolveExit({ code: 1, signal: null })
      },
      stderrTail: () => '',
    }),
  })

  await assert.rejects(client.start(), /init failed/)
  assert.equal(terminated, true)
  assert.equal(client.alive, false)
})

test('ModelCatalog loads disk cache lazily and exposes xhigh via thinkingLevelMap', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-agy-catalog-'))
  try {
    const cacheFile = join(dir, 'catalog.json')
    writeFileSync(
      cacheFile,
      JSON.stringify({
        updatedAt: Date.now(),
        models: [{ id: 'stale-model', name: 'Stale' }],
      }),
    )

    // Constructor must NOT read cacheFile eagerly
    const catalog = new ModelCatalog(cacheFile)
    writeFileSync(
      cacheFile,
      JSON.stringify({
        models: [
          { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
          { id: 'claude-4-5-sonnet', name: 'Claude 4.5 Sonnet' },
        ],
        efforts: ['low', 'medium', 'high', 'xhigh'],
        byModel: {
          'gemini-4-hydrogen': ['low', 'medium', 'high', 'xhigh'],
          'claude-4-5-sonnet': ['low', 'medium', 'high'],
        },
      }),
    )

    const loaded = catalog.list()
    assert.deepEqual(
      loaded.map((m) => m.id),
      ['gemini-4-hydrogen', 'claude-4-5-sonnet'],
    )

    const providerModels = catalog.toProviderModels()
    const hydrogen = providerModels.find((m) => m.id === 'gemini-4-hydrogen')
    const sonnet = providerModels.find((m) => m.id === 'claude-4-5-sonnet')
    assert.deepEqual(getSupportedThinkingLevels(hydrogen), [
      'low',
      'medium',
      'high',
      'xhigh',
    ])
    assert.deepEqual(getSupportedThinkingLevels(sonnet), [
      'low',
      'medium',
      'high',
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('promptPermission, promptElicitation abort on AbortSignal, and working counts format cleanly', async () => {
  const permAbort = new AbortController()
  const permPromise = promptPermission(
    {
      select: (_title, _labels, opts) =>
        new Promise((resolve) => {
          opts?.signal?.addEventListener('abort', () => resolve(undefined), {
            once: true,
          })
        }),
    },
    {
      sessionId: 'sess-1',
      toolCall: { toolCallId: 'tc-1', name: 'bash', rawInput: { command: 'ls' } },
      options: [{ optionId: 'allow_once', name: 'Allow once' }],
    },
    permAbort.signal,
  )
  permAbort.abort()
  assert.deepEqual(await permPromise, { outcome: 'cancelled' })

  const elicitReq = {
    sessionId: 'sess-1',
    mode: 'form',
    message: 'Pick DB',
    requestedSchema: {
      type: 'object',
      properties: {
        q1: {
          type: 'string',
          title: 'Which DB?',
          oneOf: [{ const: '1', title: 'SQLite' }],
        },
      },
      required: ['q1'],
    },
  }

  const customAbort = new AbortController()
  customAbort.abort()
  const customPromise = promptElicitation(
    {
      select: async () => undefined,
      input: async () => undefined,
      confirm: async () => false,
      custom: async () => ({ cancelled: false, answers: [] }),
    },
    elicitReq,
    { signal: customAbort.signal },
  )
  assert.deepEqual(await customPromise, { action: 'decline' })

  const fallbackAbort = new AbortController()
  const fallbackPromise = promptElicitation(
    {
      select: (_title, _items, opts) =>
        new Promise((resolve) => {
          opts?.signal?.addEventListener('abort', () => resolve(undefined), {
            once: true,
          })
        }),
      input: async () => undefined,
    },
    elicitReq,
    { rpivRoot: '/nonexistent-rpiv-root', signal: fallbackAbort.signal },
  )
  fallbackAbort.abort()
  assert.deepEqual(await fallbackPromise, { action: 'decline' })

  const workingMsg = formatWorkingToolMessage(
    { id: 'tc-2', title: 'read_file', status: 'in_progress' },
    { done: 1, total: 3 },
  )
  assert.match(workingMsg, /^\(1\/3\) read_file/)
  assert.doesNotMatch(workingMsg, /[⏳✓✗◐]/)

  const failedWorkingMsg = formatWorkingToolMessage(
    { id: 'tc-3', title: 'run_command', status: 'failed' },
    { done: 2, total: 3 },
  )
  assert.equal(failedWorkingMsg, '(2/3) run_command · failed')
})

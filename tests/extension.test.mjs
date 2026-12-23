import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionSelectorComponent, initTheme } from '@earendil-works/pi-coding-agent'
import registerAgyNativeExtension, {
  PROVIDER_ID,
  SESSION_STATE_ENTRY,
  TOOLS_ENTRY,
} from '../index.ts'
import { AgyFooterComponent, renderToolsEntry } from '../src/render.ts'
import { installUnifiedSessionListColors } from '../src/session-list-patch.ts'
import {
  PI_VISOR_EXTERNAL_TOOL_CHANNEL,
  mapAcpToolName,
  normalizeAcpToolArgs,
} from '../src/tool-bridge.ts'

initTheme('dark', false)

// Minimal 1x1 PNG bytes for collectInputImages test
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

function createHarness(fakeClient, extraDeps = {}) {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-agy-native-test-'))
  const cacheDir = join(tempRoot, 'cache')
  const userHome = join(tempRoot, 'home')
  const cwd = join(tempRoot, 'repo')
  mkdirSync(cacheDir, { recursive: true })
  mkdirSync(userHome, { recursive: true })
  mkdirSync(cwd, { recursive: true })

  const providers = new Map()
  const commands = new Map()
  const events = new Map()
  const renderers = new Map()
  const entries = []
  const notifications = []
  const statuses = new Map()
  const workingMessages = []

  let footerFactory
  let sessionName
  let branchEntries = []
  const piModels = [
    { provider: 'anthropic', id: 'claude-sonnet-4-5', name: 'Claude Sonnet' },
  ]
  let activeModel = piModels[0]
  let activeThinking = 'medium'

  const allModels = () => {
    const out = [...piModels]
    for (const [provider, cfg] of providers.entries()) {
      for (const m of cfg.models ?? []) {
        out.push({ ...m, provider })
      }
    }
    return out
  }

  const ctx = {
    cwd,
    hasUI: true,
    get model() {
      return activeModel
    },
    get thinkingLevel() {
      return activeThinking
    },
    sessionManager: {
      getSessionName() {
        return sessionName
      },
      getSessionId() {
        return 'sess-synth-test'
      },
      getBranch() {
        return branchEntries
      },
    },
    getContextUsage() {
      return { tokens: 0, contextWindow: 1_048_576, percent: 0 }
    },
    modelRegistry: {
      find(provider, id) {
        return allModels().find((m) => m.provider === provider && m.id === id)
      },
      getAll() {
        return allModels()
      },
      getAvailable() {
        return allModels()
      },
    },
    ui: {
      theme: {
        fg: (_token, text) => text,
        bg: (_token, text) => text,
        bold: (text) => text,
        italic: (text) => text,
      },
      notify(text, level) {
        notifications.push({ text, level })
      },
      setStatus(key, text) {
        statuses.set(key, text)
      },
      setFooter(factory) {
        footerFactory = factory
      },
      setWorkingMessage(message) {
        workingMessages.push(message)
      },
      async select(_title, options) {
        return options[0]
      },
      async input() {
        return 'custom'
      },
      async confirm() {
        return true
      },
    },
  }

  const eventBusListeners = new Map()
  const pi = {
    events: {
      emit(channel, data) {
        for (const fn of eventBusListeners.get(channel) ?? []) fn(data)
      },
      on(channel, fn) {
        if (!eventBusListeners.has(channel)) eventBusListeners.set(channel, [])
        eventBusListeners.get(channel).push(fn)
        return () => {}
      },
    },
    registerProvider(id, cfg) {
      providers.set(id, cfg)
    },
    unregisterProvider(id) {
      providers.delete(id)
    },
    async setModel(model) {
      activeModel = model
      const handlers = events.get('model_select') ?? []
      for (const h of handlers) await h({ model }, ctx)
    },
    setThinkingLevel(level) {
      activeThinking = level
    },
    registerCommand(name, spec) {
      commands.set(name, spec)
    },
    registerEntryRenderer(type, fn) {
      renderers.set(type, fn)
    },
    on(event, fn) {
      if (!events.has(event)) events.set(event, [])
      events.get(event).push(fn)
    },
    appendEntry(type, data) {
      entries.push({ type, data })
    },
    setSessionName(name) {
      sessionName = name
      const handlers = events.get('session_info_changed') ?? []
      for (const h of handlers) h({ type: 'session_info_changed', name }, ctx)
    },
    getSessionName() {
      return sessionName
    },
    getSettings() {
      return {
        defaultProvider: 'anthropic',
        defaultModel: 'claude-sonnet-4-5',
        hideThinkingBlock: true,
      }
    },
  }

  const quotaJson = JSON.stringify({
    command: {
      data: {
        groups: [
          {
            name: 'Gemini',
            description: 'Gemini 4 Hydrogen, Gemini 4 Argon',
            buckets: [
              {
                id: '5h',
                name: '5h',
                window: '5h',
                remaining_fraction: 0.9,
                reset_time: '2026-11-15T00:00:00Z',
              },
              {
                id: 'weekly',
                name: 'Weekly',
                window: 'weekly',
                remaining_fraction: 0.75,
                reset_time: '2026-11-20T00:00:00Z',
              },
            ],
          },
        ],
      },
    },
  })

  registerAgyNativeExtension(pi, {
    cacheDir,
    userHome,
    resolveBinary: () => '/usr/local/bin/agy',
    readVersion: async () => '2.0.0',
    runCommand: async (argv) => {
      if (argv.includes('/usage')) {
        return { code: 0, stdout: quotaJson, stderr: '' }
      }
      if (argv[1] === 'models') return synthArgonModelOutput
      return { code: 0, stdout: '', stderr: '' }
    },
    createClient: () => fakeClient,
    ...extraDeps,
  })

  return {
    tempRoot,
    cwd,
    userHome,
    ctx,
    pi,
    providers,
    commands,
    events,
    renderers,
    entries,
    notifications,
    statuses,
    workingMessages,
    setRawActiveModel(m) {
      activeModel = m
    },
    setBranch(nextBranch) {
      branchEntries = nextBranch
    },
    setInitialSessionName(name) {
      sessionName = name
    },
    getSessionName() {
      return sessionName
    },
    getFooterFactory() {
      return footerFactory
    },
    cleanup() {
      rmSync(tempRoot, { recursive: true, force: true })
    },
  }
}

const synthArgonModelOutput = { code: 0, stdout: 'gemini-4-argon-high\tSynthetic Argon (High)\n', stderr: '' }

function createFakeClient(behavior) {
  let alive = false
  let listener
  return {
    get alive() {
      return alive
    },
    onExit() {
      return () => {}
    },
    async start() {
      alive = true
    },
    stop() {
      alive = false
    },
    async newSession() {
      return {
        sessionId: 'sess-native-1',
        models: { availableModels: [{ modelId: 'gemini-4-argon-high' }] },
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: 'gemini-4-argon',
            options: [{ value: 'gemini-4-argon', name: 'Gemini 4 Argon' }],
          },
        ],
      }
    },
    setSessionListener(_sid, next) {
      listener = next
    },
    async setConfigOption(_sid, id, value) {
      if (id === 'model' && value === 'gemini-4-argon') {
        return [{ id, currentValue: value }, { id: 'thought_level', options: [{ value: 'high' }] }]
      }
      if (id === 'thought_level') return [{ id, currentValue: value }]
    },
    async prompt(sid, blocks, signal) {
      return await behavior({ sid, blocks, signal, listener })
    },
    async cancel(sid) {
      if (behavior.onCancel) behavior.onCancel(sid)
    },
    async closeSession() {},
  }
}

test('/agy on|off lifecycle, quota status, and strict non-agy model rejection', async () => {
  const client = createFakeClient(async () => ({ stopReason: 'end_turn' }))
  const h = createHarness(client)
  try {
    const agyCmd = h.commands.get('agy')
    assert.ok(agyCmd)

    // Enable AGY mode -> defaults to gemini-4-hydrogen + low + custom footer
    await agyCmd.handler('on', h.ctx)
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.ok(h.providers.has(PROVIDER_ID))
    assert.equal(h.ctx.model.provider, PROVIDER_ID)
    assert.equal(h.ctx.model.id, 'gemini-4-hydrogen')
    assert.equal(h.ctx.thinkingLevel, 'low')
    assert.match(h.statuses.get(PROVIDER_ID) ?? '', /AGY 5h \d+% · 7d \d+%/)

    // Quota toggle + footer bottom row defaults to `auto` on the right across from `AGY ...`
    await agyCmd.handler('quota remaining', h.ctx)
    assert.equal(h.statuses.get(PROVIDER_ID), 'AGY 5h 90% · 7d 75%')
    const factory = h.getFooterFactory()
    assert.equal(typeof factory, 'function')
    const footerComp = factory(
      { requestRender() {} },
      h.ctx.ui.theme,
      {
        getGitBranch: () => 'main',
        getExtensionStatuses: () => h.statuses,
        getAvailableProviderCount: () => 2,
        onBranchChange: () => () => {},
      },
    )
    const footerLines = footerComp.render(80)
    assert.equal(footerLines.length, 3)
    assert.equal(footerLines[2].length, 80)
    assert.ok(footerLines[2].startsWith('AGY 5h 90% · 7d 75%'))
    assert.ok(footerLines[2].endsWith('auto'))
    footerComp.dispose?.()

    // Switch AGY model + effort directly via /agy model
    await agyCmd.handler('model argon high', h.ctx)
    assert.equal(h.ctx.model.id, 'gemini-4-argon')
    assert.equal(h.ctx.thinkingLevel, 'high')

    // before_agent_start clears Pi systemPrompt when AGY mode + agy/* model are active
    await agyCmd.handler('model argon high', h.ctx)
    const beforeHook = h.events.get('before_agent_start')[0]
    assert.deepEqual(beforeHook({}, h.ctx), { systemPrompt: '' })

    // Simulate user switching to a non-agy model while /agy is ON, then sending a message
    h.setRawActiveModel({ provider: 'anthropic', id: 'claude-sonnet-4-5' })
    const inputHandlers = h.events.get('input')
    const rejected = inputHandlers[0](
      { text: 'hello pi', source: 'interactive' },
      h.ctx,
    )
    assert.deepEqual(rejected, { action: 'handled' })
    assert.ok(
      h.notifications.some(
        (n) =>
          n.level === 'warning' &&
          n.text.includes('AGY mode is active: non-agy models are disabled'),
      ),
    )
    assert.equal(h.entries.some((e) => e.type === TOOLS_ENTRY), false)

    // Disable AGY mode -> restores previous Pi model, thinking level, and default footer
    await agyCmd.handler('off', h.ctx)
    assert.equal(h.providers.has(PROVIDER_ID), false)
    assert.equal(h.ctx.model.provider, 'anthropic')
    assert.equal(h.ctx.thinkingLevel, 'medium')
    assert.equal(h.statuses.get(PROVIDER_ID), undefined)
    assert.equal(h.getFooterFactory(), undefined)

    const allowed = inputHandlers[0](
      { text: 'hello pi', source: 'interactive' },
      h.ctx,
    )
    assert.deepEqual(allowed, { action: 'continue' })
  } finally {
    await h.commands.get('agy').handler('off', h.ctx)
    h.cleanup()
  }
})

test('native streamSimple streams thinking & text, transforms local images, updates working indicator, and appends collapsible TOOLS_ENTRY on agent_end', async () => {
  let receivedBlocks
  let sendTools = true
  const client = createFakeClient(async ({ listener, blocks }) => {
    receivedBlocks = blocks
    listener.onUpdate({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Inspecting workspace...' },
    })
    if (sendTools) {
      listener.onUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-read',
        title: 'read_file /repo/a.ts',
        kind: 'read',
        status: 'in_progress',
        rawInput: { Path: '/repo/a.ts' },
      })
      listener.onUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-read',
        status: 'completed',
        rawOutput: 'secret big file body should stay hidden for read',
      })
      listener.onUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-cmd',
        title: 'run_command git status',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { CommandLine: 'git status' },
      })
      listener.onUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-cmd',
        status: 'completed',
        content: [
          { type: 'content', content: { type: 'text', text: 'clean tree\nExit code: 0' } },
        ],
      })
    }
    listener.onUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'All good here.' },
    })
    return {
      stopReason: 'end_turn',
      usage: { inputTokens: 100, outputTokens: 20, thoughtTokens: 15 },
    }
  })

  const h = createHarness(client)
  try {
    const imgPath = join(h.cwd, 'shot.png')
    writeFileSync(imgPath, TINY_PNG)

    await h.commands.get('agy').handler('on', h.ctx)
    await new Promise((resolve) => setTimeout(resolve, 25))

    const inputHandler = h.events.get('input')[0]
    const plainRes = inputHandler(
      { text: 'Plain question', source: 'interactive' },
      h.ctx,
    )
    assert.deepEqual(plainRes, { action: 'continue' })

    const imgRes = inputHandler(
      { text: 'Check @shot.png please', source: 'interactive' },
      h.ctx,
    )
    assert.equal(imgRes.action, 'transform')
    assert.equal(imgRes.text, 'Check @shot.png please')
    assert.equal(imgRes.images?.length, 1)

    const provider = h.providers.get(PROVIDER_ID)
    assert.equal(typeof provider?.streamSimple, 'function')

    const stream = provider.streamSimple(
      h.ctx.model,
      {
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: imgRes.text },
              imgRes.images[0],
            ],
          },
        ],
      },
      { reasoning: 'high' },
    )

    const events = []
    let toolEntriesAtDone = -1
    for await (const ev of stream) {
      if (ev.type === 'done') {
        toolEntriesAtDone = h.entries.filter((e) => e.type === TOOLS_ENTRY).length
      }
      events.push(ev)
    }

    assert.equal(receivedBlocks.length, 2)
    assert.equal(receivedBlocks[1].type, 'image')
    assert.equal(receivedBlocks[1].mimeType, 'image/png')
    assert.equal(h.getSessionName(), '[agy] Plain question')

    const eventTypes = events.map((e) => e.type)
    assert.deepEqual(eventTypes, [
      'start',
      'thinking_start',
      'thinking_delta',
      'thinking_end',
      'text_start',
      'text_delta',
      'text_end',
      'done',
    ])
    const doneEvent = events.at(-1)
    assert.equal(doneEvent.reason, 'stop')
    assert.equal(doneEvent.message.usage.input, 100)
    assert.equal(doneEvent.message.usage.output, 35)
    assert.equal(doneEvent.message.content[0].thinking, 'Inspecting workspace...')
    assert.equal(doneEvent.message.content[1].text, 'All good here.')

    assert.ok(h.workingMessages.some((m) => typeof m === 'string' && m.includes('run_command')))
    assert.equal(h.workingMessages.at(-1), undefined)

    // TOOLS_ENTRY must be appended BEFORE `done` arrives so Pi splices it above the reply
    assert.equal(toolEntriesAtDone, 1)
    const toolEntries = () => h.entries.filter((e) => e.type === TOOLS_ENTRY)
    assert.equal(toolEntries().length, 1)

    const agentEnd = h.events.get('agent_end')[0]
    agentEnd({ messages: [] }, h.ctx)
    assert.equal(toolEntries().length, 1)

    const toolsRenderer = h.renderers.get(TOOLS_ENTRY)
    const collapsedComp = toolsRenderer(
      { data: toolEntries()[0].data },
      { expanded: false },
      h.ctx.ui.theme,
    )
    const collapsedLines = collapsedComp.render(80).join('\n')
    assert.match(collapsedLines, /2 tools.*Ctrl\+O to expand/)
    assert.doesNotMatch(collapsedLines, /clean tree/)

    const expandedComp = toolsRenderer(
      { data: toolEntries()[0].data },
      { expanded: true },
      h.ctx.ui.theme,
    )
    const expandedLines = expandedComp.render(80).join('\n')
    // API v1 snapshots carry the canonical Pi tool identity (`read`/`bash`)
    // instead of the raw ACP name, so the base renderer shows the same names
    // the Visor consumer will display.
    assert.match(expandedLines, /● read\b/)
    assert.match(expandedLines, /● bash\b/)
    assert.match(expandedLines, /clean tree/)
    // read_file body must NOT be echoed into tool details
    assert.doesNotMatch(expandedLines, /secret big file body/)

    // Second turn without tools should not append an empty TOOLS_ENTRY
    sendTools = false
    const stream2 = provider.streamSimple(
      h.ctx.model,
      { messages: [{ role: 'user', content: 'No tools here' }] },
      {},
    )
    for await (const _ev of stream2) {
      // drain
    }
    agentEnd({ messages: [] }, h.ctx)
    assert.equal(toolEntries().length, 1)
  } finally {
    await h.commands.get('agy').handler('off', h.ctx)
    h.cleanup()
  }
})

test('AbortSignal (Esc) cancels an active AGY streamSimple turn and /agy mode + /agy permission update config', async () => {
  let cancelledSid
  const client = createFakeClient(
    ({ signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(new Error('Aborted'))
        })
      }),
  )
  client.cancel = async (sid) => {
    cancelledSid = sid
  }

  const h = createHarness(client)
  try {
    await h.commands.get('agy').handler('on', h.ctx)
    await new Promise((resolve) => setTimeout(resolve, 25))

    await h.commands.get('agy').handler('mode accept-edits', h.ctx)
    await h.commands.get('agy').handler('permission request-review', h.ctx)

    const savedCliSettings = JSON.parse(
      readFileSync(join(h.userHome, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'),
    )
    assert.equal(savedCliSettings.toolPermission, 'request-review')

    const provider = h.providers.get(PROVIDER_ID)
    const ac = new AbortController()
    const stream = provider.streamSimple(
      h.ctx.model,
      { messages: [{ role: 'user', content: 'long task' }] },
      { signal: ac.signal },
    )

    setTimeout(() => ac.abort(new Error('Esc')), 25)
    const events = []
    for await (const ev of stream) {
      events.push(ev)
    }

    assert.equal(cancelledSid, 'sess-native-1')
    const errEvent = events.at(-1)
    assert.equal(errEvent.type, 'error')
    assert.equal(errEvent.reason, 'aborted')
    assert.equal(h.workingMessages.at(-1), undefined)

    await h.commands.get('agy').handler('status', h.ctx)
    assert.ok(
      h.notifications.some(
        (n) =>
          n.text.includes('Mode:       accept-edits') &&
          n.text.includes('Permission: request-review'),
      ),
    )
  } finally {
    await h.commands.get('agy').handler('off', h.ctx)
    h.cleanup()
  }
})

test('resuming an AGY session with AGY off locks read-only until /agy on restores model/mode/effort and prefixes [agy]', async () => {
  const client = createFakeClient(async () => ({ stopReason: 'end_turn' }))
  const h = createHarness(client)
  try {
    const sessionStart = h.events.get('session_start')[0]
    const inputHandler = h.events.get('input')[0]
    const beforeFork = h.events.get('session_before_fork')[0]

    // 1. Plain Pi session stays non-AGY and unlocked
    h.setBranch([
      { type: 'model_change', provider: 'anthropic', modelId: 'claude-sonnet-4-5' },
      { type: 'message', message: { role: 'user', content: 'Regular Pi chat' } },
    ])
    await sessionStart({ type: 'session_start', reason: 'resume' }, h.ctx)
    assert.equal(h.providers.has(PROVIDER_ID), false)
    assert.equal(h.ctx.model.provider, 'anthropic')

    // 2. Resuming an AGY session while AGY is OFF enters read-only lock without writing or enabling AGY
    h.setBranch([
      { type: 'model_change', provider: 'agy', modelId: 'gemini-4-argon' },
      { type: 'thinking_level_change', thinkingLevel: 'high' },
      { type: 'message', message: { role: 'user', content: 'Inspect repo status' } },
      {
        type: 'custom',
        customType: TOOLS_ENTRY,
        data: { modelId: 'gemini-4-argon', mode: 'accept-edits', toolCalls: [] },
      },
    ])
    await sessionStart({ type: 'session_start', reason: 'resume' }, h.ctx)
    assert.equal(h.providers.has(PROVIDER_ID), false)
    assert.match(h.statuses.get(PROVIDER_ID) ?? '', /read-only/)
    assert.deepEqual(inputHandler({ text: 'hello', source: 'interactive' }, h.ctx), { action: 'handled' })
    assert.deepEqual(inputHandler({ text: '/name hijack', source: 'interactive' }, h.ctx), { action: 'handled' })
    assert.deepEqual(beforeFork({ type: 'session_before_fork', entryId: 'e1', position: 'at' }, h.ctx), { cancel: true })
    assert.equal(h.entries.length, 0)

    // 3. Running /agy on inside the locked AGY session unlocks and restores AGY model/mode/effort + [agy] name
    await h.commands.get('agy').handler('on', h.ctx)
    assert.equal(h.providers.has(PROVIDER_ID), true)
    assert.equal(h.ctx.model.provider, PROVIDER_ID)
    assert.equal(h.ctx.model.id, 'gemini-4-argon')
    assert.equal(h.ctx.thinkingLevel, 'high')
    assert.equal(h.getSessionName(), '[agy] Inspect repo status')

    // Footer uses restored mode (`accept-edits`)
    const footerComp = h.getFooterFactory()(
      { requestRender() {} },
      h.ctx.ui.theme,
      {
        getGitBranch: () => null,
        getExtensionStatuses: () => h.statuses,
        getAvailableProviderCount: () => 2,
        onBranchChange: () => () => {},
      },
    )
    assert.ok(footerComp.render(80)[2].endsWith('accept-edits'))
    footerComp.dispose?.()

    // Manual /name gets [agy] prefix automatically without duplicating
    h.pi.setSessionName('Refactor native stream')
    assert.equal(h.getSessionName(), '[agy] Refactor native stream')
    h.pi.setSessionName('[agy] Refactor native stream')
    assert.equal(h.getSessionName(), '[agy] Refactor native stream')

    // Explicit SESSION_STATE_ENTRY { active: false } marks the session as Pi on resume
    await h.commands.get('agy').handler('off', h.ctx)
    h.setBranch([
      { type: 'model_change', provider: 'agy', modelId: 'gemini-4-hydrogen' },
      { type: 'custom', customType: SESSION_STATE_ENTRY, data: { active: false } },
      { type: 'model_change', provider: 'anthropic', modelId: 'claude-sonnet-4-5' },
    ])
    await sessionStart({ type: 'session_start', reason: 'resume' }, h.ctx)
    assert.equal(h.providers.has(PROVIDER_ID), false)
    assert.equal(h.ctx.model.provider, 'anthropic')
    assert.equal(h.statuses.get(PROVIDER_ID), undefined)
  } finally {
    await h.commands.get('agy').handler('off', h.ctx)
    h.cleanup()
  }
})

test('/new inside AGY keeps new session in AGY mode, tolerates stale ctx after shutdown, and /agy off before /new starts a regular session', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-agy-new-'))
  const cacheDir = join(tempRoot, 'cache')
  const userHome = join(tempRoot, 'home')
  const cwd = join(tempRoot, 'repo')
  mkdirSync(cacheDir, { recursive: true })
  mkdirSync(userHome, { recursive: true })
  mkdirSync(cwd, { recursive: true })

  let resolveDelayedQuota
  const makeInstance = (opts = {}) => {
    const providers = new Map()
    const commands = new Map()
    const events = new Map()
    const entries = []
    let activeModel = { provider: 'anthropic', id: 'claude-sonnet-4-5', name: 'Claude' }
    let activeThinking = 'medium'
    let stale = false

    const ctx = {
      cwd,
      hasUI: true,
      get model() {
        if (stale) throw new Error('This extension ctx is stale after session replacement')
        return activeModel
      },
      get thinkingLevel() {
        if (stale) throw new Error('This extension ctx is stale after session replacement')
        return activeThinking
      },
      sessionManager: {
        getSessionName: () => undefined,
        getBranch: () => [],
      },
      modelRegistry: {
        find(provider, id) {
          if (provider === PROVIDER_ID) {
            return providers.get(PROVIDER_ID)?.models?.find((m) => m.id === id)
              ? { ...providers.get(PROVIDER_ID).models.find((m) => m.id === id), provider }
              : undefined
          }
          return activeModel.provider === provider && activeModel.id === id
            ? activeModel
            : undefined
        },
        getAll() {
          const agyModels = (providers.get(PROVIDER_ID)?.models ?? []).map((m) => ({
            ...m,
            provider: PROVIDER_ID,
          }))
          return [activeModel, ...agyModels]
        },
        getAvailable() {
          return [{ provider: 'anthropic', id: 'claude-sonnet-4-5', name: 'Claude' }]
        },
      },
      ui: {
        theme: { fg: (_t, s) => s, bg: (_t, s) => s, bold: (s) => s, italic: (s) => s },
        notify() {},
        setStatus() {},
        setFooter() {},
        setWorkingMessage() {},
      },
    }

    const pi = {
      registerProvider: (id, cfg) => providers.set(id, cfg),
      unregisterProvider: (id) => providers.delete(id),
      setModel: async (m) => {
        activeModel = m
      },
      setThinkingLevel: (l) => {
        activeThinking = l
      },
      registerCommand: (name, spec) => commands.set(name, spec),
      registerEntryRenderer() {},
      on(ev, fn) {
        if (!events.has(ev)) events.set(ev, [])
        events.get(ev).push(fn)
      },
      appendEntry: (type, data) => entries.push({ type, data }),
      getSettings: () => ({ defaultProvider: 'anthropic', defaultModel: 'claude-sonnet-4-5' }),
    }

    registerAgyNativeExtension(pi, {
      cacheDir,
      userHome,
      resolveBinary: () => '/usr/local/bin/agy',
      readVersion: async () => '2.0.0',
      runCommand: async (argv) => {
        if (argv[1] === 'models') return synthArgonModelOutput
        if (argv.includes('/usage') && opts.delayQuota) {
          return await new Promise((resolve) => {
            resolveDelayedQuota = () =>
              resolve({
                code: 0,
                stdout: JSON.stringify({ command: { data: { groups: [] } } }),
                stderr: '',
              })
          })
        }
        return { code: 0, stdout: '', stderr: '' }
      },
      createClient: () => createFakeClient(async () => ({ stopReason: 'end_turn' })),
    })

    return {
      ctx,
      providers,
      commands,
      events,
      entries,
      markStale: () => {
        stale = true
      },
    }
  }

  try {
    // Session 1: AGY active with delayed quota fetch in flight, then user runs /new
    const s1 = makeInstance({ delayQuota: true })
    await s1.commands.get('agy').handler('on', s1.ctx)
    await s1.commands.get('agy').handler('mode accept-edits', s1.ctx)
    await s1.commands.get('agy').handler('model argon high', s1.ctx)

    // Shutdown with reason: 'new' and mark ctx stale BEFORE delayed quota completes
    await s1.events.get('session_shutdown')[0]({ type: 'session_shutdown', reason: 'new' }, s1.ctx)
    s1.markStale()
    resolveDelayedQuota?.()
    await new Promise((resolve) => setTimeout(resolve, 20))

    // Session 2 (fresh instance from /new): automatically enables AGY and restores argon/high/accept-edits
    const s2 = makeInstance()
    await s2.events.get('session_start')[0]({ type: 'session_start', reason: 'new' }, s2.ctx)
    assert.equal(s2.providers.has(PROVIDER_ID), true)
    assert.equal(s2.ctx.model.provider, PROVIDER_ID)
    assert.equal(s2.ctx.model.id, 'gemini-4-argon')
    assert.equal(s2.ctx.thinkingLevel, 'high')
    const stateEntry = s2.entries.find((e) => e.type === SESSION_STATE_ENTRY)
    assert.equal(stateEntry?.data?.active, true)
    assert.equal(stateEntry?.data?.mode, 'accept-edits')

    // Now run /agy off, then /new -> Session 3 starts as regular non-AGY session
    await s2.commands.get('agy').handler('off', s2.ctx)
    await s2.events.get('session_shutdown')[0]({ type: 'session_shutdown', reason: 'new' }, s2.ctx)

    const s3 = makeInstance()
    await s3.events.get('session_start')[0]({ type: 'session_start', reason: 'new' }, s3.ctx)
    assert.equal(s3.providers.has(PROVIDER_ID), false)
    assert.equal(s3.ctx.model.provider, 'anthropic')
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('persists acpSessionId across turns, resumes with loadSession (and falls back on failure), clears on /agy new, and uses agentVersion lazily', async () => {
  let alive = false
  let listener
  let readVersionCalls = 0
  let loadCalls = []
  let newCalls = 0
  let shouldFailLoad = false

  const client = {
    get alive() {
      return alive
    },
    get agentVersion() {
      return '1.5.9'
    },
    get canLoadSession() {
      return true
    },
    onExit() {
      return () => {}
    },
    async start() {
      alive = true
    },
    stop() {
      alive = false
    },
    async newSession() {
      newCalls++
      return { sessionId: `fresh-${newCalls}`, configOptions: [] }
    },
    async loadSession(sessionId, cwd, next) {
      loadCalls.push({ sessionId, cwd })
      if (shouldFailLoad) throw new Error('session expired')
      listener = next
      return { sessionId, configOptions: [] }
    },
    setSessionListener(_sid, next) {
      listener = next
    },
    async setConfigOption() {},
    async prompt() {
      return { stopReason: 'end_turn' }
    },
    async cancel() {},
    async closeSession() {},
  }

  const h = createHarness(client, {
    readVersion: async () => {
      readVersionCalls++
      return '2.0.0-cli'
    },
  })

  try {
    await h.commands.get('agy').handler('on', h.ctx)
    // Wait for background warm-up to finish creating initial session
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(readVersionCalls, 0)
    assert.equal(newCalls, 1)

    const persistedEntry = [...h.entries]
      .reverse()
      .find((e) => e.type === SESSION_STATE_ENTRY && e.data?.acpSessionId)
    assert.equal(persistedEntry?.data?.acpSessionId, 'fresh-1')

    // /agy status uses agentVersion captured from initialize without spawning readVersion
    h.notifications.length = 0
    await h.commands.get('agy').handler('status', h.ctx)
    assert.equal(readVersionCalls, 0)
    assert.ok(h.notifications.some((n) => n.text.includes('1.5.9')))

    // Resuming branch with stored acpSessionId loads 'stored-acp-99' instead of calling newSession
    const sessionStart = h.events.get('session_start')[0]
    h.setBranch([
      {
        type: 'custom',
        customType: SESSION_STATE_ENTRY,
        data: {
          active: true,
          modelId: 'gemini-4-hydrogen',
          mode: 'auto',
          effort: 'low',
          acpSessionId: 'stored-acp-99',
        },
      },
      {
        type: 'message',
        message: { role: 'user', content: 'Remember SECRET_99' },
      },
    ])
    await sessionStart({ type: 'session_start', reason: 'resume' }, h.ctx)
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(loadCalls.length, 1)
    assert.equal(loadCalls[0].sessionId, 'stored-acp-99')
    assert.equal(newCalls, 1)

    // When loadSession rejects, extension falls back cleanly to newSession and updates persisted acpSessionId
    shouldFailLoad = true
    h.setBranch([
      {
        type: 'custom',
        customType: SESSION_STATE_ENTRY,
        data: {
          active: true,
          modelId: 'gemini-4-hydrogen',
          acpSessionId: 'expired-acp-1',
        },
      },
    ])
    await sessionStart({ type: 'session_start', reason: 'resume' }, h.ctx)
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(loadCalls.length, 2)
    assert.equal(newCalls, 2)
    const updatedPersisted = [...h.entries]
      .reverse()
      .find((e) => e.type === SESSION_STATE_ENTRY && e.data?.acpSessionId)
    assert.equal(updatedPersisted?.data?.acpSessionId, 'fresh-2')

    // /agy new clears persisted acpSessionId with empty string override
    await h.commands.get('agy').handler('new', h.ctx)
    const clearedEntry = h.entries.at(-1)
    assert.equal(clearedEntry?.type, SESSION_STATE_ENTRY)
    assert.equal(clearedEntry?.data?.acpSessionId, '')
  } finally {
    await h.commands.get('agy').handler('off', h.ctx)
    h.cleanup()
  }
})

test('collapsed tools bar lists tool counts, excludes interactive waits from durationMs, and keeps concurrent interaction stack intact', async () => {
  const renderedCollapsed = renderToolsEntry(
    {
      modelId: 'gemini-4-hydrogen',
      mode: 'auto',
      durationMs: 1400,
      toolCalls: [
        { id: '1', name: 'read_file', title: 'Read package.json', status: 'completed' },
        { id: '2', name: 'read_file', title: 'Read index.ts', status: 'completed' },
        { id: '3', name: 'run_command', title: 'npm test', status: 'completed' },
      ],
    },
    { expanded: false, isPartial: false },
    { fg: (_t, s) => s },
  )
  const text = renderedCollapsed.render(120).join('\n')
  assert.ok(text.includes('3 tools (read_file×2, run_command)'))
  // Durations use the shared compact notation (8s, 1m 12s).
  assert.ok(text.includes('1s'))
  assert.match(text, /^ ● /)
  assert.doesNotMatch(text, /[✓✗⏳◐]/)

  const renderedExpanded = renderToolsEntry(
    {
      modelId: 'gemini-4-hydrogen',
      mode: 'auto',
      durationMs: 1400,
      toolCalls: [
        { id: '1', name: 'read_file', title: 'Read package.json', status: 'completed' },
        { id: '2', name: 'run_command', title: 'npm test', status: 'failed' },
        { id: '3', name: 'edit_file', title: 'Edit index.ts', status: 'pending' },
      ],
    },
    { expanded: true, isPartial: false },
    { fg: (token, s) => `<${token}:${s}>`, bold: (s) => s },
  )
  const expandedText = renderedExpanded.render(120).join('\n')
  assert.ok(expandedText.includes('<error:●>'))
  assert.ok(expandedText.includes('<success:●>'))
  assert.ok(expandedText.includes('<warning:○>'))
  assert.doesNotMatch(expandedText, /[✓✗⏳◐]/)

  const client = createFakeClient(async ({ listener }) => {
    listener.onUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 't-exec',
      name: 'run_command',
      title: 'Running command',
      status: 'in_progress',
    })
    await new Promise((resolve) => setTimeout(resolve, 15))

    // Trigger overlapping permission + elicitation prompts (~90ms total pause)
    let resolvePermUi
    let resolveElicitUi
    const origSelect = h.ctx.ui.select
    const origInput = h.ctx.ui.input
    let selectCount = 0
    h.ctx.ui.select = async () => {
      selectCount++
      if (selectCount === 1) {
        return await new Promise((resolve) => {
          resolvePermUi = () => resolve('Allow once')
        })
      }
      return await new Promise((resolve) => {
        resolveElicitUi = () => resolve('Alpha')
      })
    }
    h.ctx.ui.input = origInput

    const permPromise = listener.onPermission({
      sessionId: 'sess-native-1',
      toolCall: { name: 'run_command' },
      options: [{ optionId: 'allow_once', name: 'Allow once' }],
    })
    const elicitPromise = listener.onElicitation({
      sessionId: 'sess-native-1',
      mode: 'form',
      message: 'Pick option',
      requestedSchema: {
        type: 'object',
        properties: { q: { type: 'string', oneOf: [{ const: 'a', title: 'Alpha' }] } },
      },
    })

    // Background update arrives during interaction; must NOT clobber interactive label
    await new Promise((resolve) => setTimeout(resolve, 25))
    listener.onUpdate({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'waiting...' },
    })
    assert.equal(h.workingMessages.at(-1), 'Waiting for your answer…')

    await new Promise((resolve) => setTimeout(resolve, 75))
    // Resolve permission first while elicitation is still open -> label remains Waiting for your answer…
    resolvePermUi()
    await permPromise
    assert.equal(h.workingMessages.at(-1), 'Waiting for your answer…')

    // Resolve elicitation -> background label ('Thinking…') restores cleanly
    resolveElicitUi()
    await elicitPromise
    h.ctx.ui.select = origSelect
    assert.equal(h.workingMessages.at(-1), 'Thinking…')

    listener.onUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 't-exec',
      status: 'completed',
    })
    return { stopReason: 'end_turn' }
  })

  const h = createHarness(client)
  try {
    await h.commands.get('agy').handler('on', h.ctx)
    const provider = h.providers.get(PROVIDER_ID)
    const stream = provider.streamSimple(
      { id: 'gemini-4-hydrogen', provider: PROVIDER_ID, api: 'agy-native' },
      { messages: [{ role: 'user', content: 'run tool' }] },
      {},
    )
    for await (const _ev of stream) {
      // consume stream
    }
    const toolsEntry = h.entries.find((e) => e.type === TOOLS_ENTRY)
    assert.ok(toolsEntry, 'TOOLS_ENTRY should be appended')
    // Active tool duration excluded the ~100ms interactive wait!
    assert.ok(
      toolsEntry.data.durationMs < 75,
      `expected active tool durationMs < 75 after pause subtraction, got ${toolsEntry.data.durationMs}`,
    )
  } finally {
    await h.commands.get('agy').handler('off', h.ctx)
    h.cleanup()
  }
})

test('deferred [agy] session naming, throttled agent_end quota refresh, parallel mode sync, and idle ACP stop after /agy off', async () => {
  let quotaCalls = 0
  let inFlightConfig = 0
  let maxConcurrentConfig = 0
  let stopCalls = 0
  let alive = false
  let listener

  const client = {
    get alive() {
      return alive
    },
    onExit() {
      return () => {}
    },
    async start() {
      alive = true
    },
    stop() {
      alive = false
      stopCalls++
    },
    async newSession() {
      return { sessionId: 'sess-opt', configOptions: [] }
    },
    setSessionListener(_sid, next) {
      listener = next
    },
    async setConfigOption(_sid, configId) {
      inFlightConfig++
      maxConcurrentConfig = Math.max(maxConcurrentConfig, inFlightConfig)
      await new Promise((resolve) => setTimeout(resolve, configId === 'model' ? 25 : 15))
      inFlightConfig--
    },
    async prompt() {
      listener?.onUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'ok' },
      })
      return { stopReason: 'end_turn' }
    },
    async cancel() {},
    async closeSession() {},
  }

  const h = createHarness(client, {
    idleStopMs: 45,
    turnQuotaCooldownMs: 60_000,
    runCommand: async (argv) => {
      if (argv.includes('/usage')) {
        quotaCalls++
        return {
          code: 0,
          stdout: JSON.stringify({
            command: {
              data: {
                groups: [
                  {
                    id: 'gemini',
                    name: 'Gemini',
                    buckets: [
                      {
                        id: '5h',
                        name: '5h',
                        window: '5h',
                        remaining_fraction: 0.9,
                        reset_time: '2026-11-15T00:00:00Z',
                      },
                    ],
                  },
                ],
              },
            },
          }),
          stderr: '',
        }
      }
      return { code: 0, stdout: '', stderr: '' }
    },
  })

  try {
    h.setInitialSessionName('Pi notes')

    // 1. /agy on -> /agy off without prompt does NOT add [agy] prefix
    await h.commands.get('agy').handler('on', h.ctx)
    assert.equal(h.getSessionName(), 'Pi notes')
    await h.commands.get('agy').handler('off', h.ctx)
    assert.equal(h.getSessionName(), 'Pi notes')

    // Re-enable before idle timer fires -> cancels idle stop
    await new Promise((resolve) => setTimeout(resolve, 15))
    await h.commands.get('agy').handler('on', h.ctx)
    await new Promise((resolve) => setTimeout(resolve, 45))
    assert.equal(stopCalls, 0)

    // 2. Sending an AGY prompt adds [agy] prefix
    const inputHandler = h.events.get('input')[0]
    await inputHandler({ text: 'inspect workspace', source: 'user', images: [] }, h.ctx)
    assert.equal(h.getSessionName(), '[agy] Pi notes')

    // 3. Parallel config sync: model + mode overlap concurrently in initial turn
    const provider = h.providers.get(PROVIDER_ID)
    const stream = provider.streamSimple(
      { id: 'gemini-4-hydrogen', provider: PROVIDER_ID, api: 'agy-native' },
      { messages: [{ role: 'user', content: 'inspect workspace' }] },
      {},
    )
    for await (const _ev of stream) {
      // consume stream
    }
    assert.ok(maxConcurrentConfig >= 2, `expected parallel config calls >= 2, got ${maxConcurrentConfig}`)

    // 4. Rapid agent_end within cooldown reuses cached quota instead of respawning CLI; /agy quota forces refresh
    await new Promise((resolve) => setTimeout(resolve, 20))
    const callsBeforeTurnEnd = quotaCalls
    assert.equal(callsBeforeTurnEnd, 1)
    const agentEnd = h.events.get('agent_end')[0]
    await agentEnd({}, h.ctx)
    await new Promise((resolve) => setTimeout(resolve, 15))
    assert.equal(quotaCalls, callsBeforeTurnEnd)
    await h.commands.get('agy').handler('quota', h.ctx)
    assert.equal(quotaCalls, callsBeforeTurnEnd + 1)

    // 5. Idle cleanup stops ACP process after /agy off timeout expires
    await h.commands.get('agy').handler('off', h.ctx)
    assert.equal(alive, true)
    await new Promise((resolve) => setTimeout(resolve, 80))
    assert.equal(alive, false)
    assert.equal(stopCalls, 1)
  } finally {
    h.cleanup()
  }
})

test('second-pass UX: compact block, warm-up pre-sync, thinking/model sync, completions, (done/total), and idle permission restart', async () => {
  const configCalls = []
  let stopCount = 0
  let spawnCount = 0
  const clientSessions = new Map()

  const h = createHarness(undefined, {
    runCommand: async (argv) => ({ code: 0, stderr: '', stdout: argv[1] === 'models'
      ? 'gemini-4-hydrogen-high\tSynthetic Hydrogen (High)\n'
      : '' }),
    createClient: () => {
      spawnCount++
      let alive = false
      let currentListener
      return {
        get alive() {
          return alive
        },
        get agentVersion() {
          return '1.5.2'
        },
        get canLoadSession() {
          return true
        },
        onExit() {
          return () => {}
        },
        async start() {
          alive = true
        },
        stop() {
          if (alive) stopCount++
          alive = false
        },
        async closeSession() {},
        async newSession(_cwd, listener) {
          currentListener = listener
          const sid = `sess-${spawnCount}`
          clientSessions.set(sid, true)
          return {
            sessionId: sid,
            models: {
              availableModels: [
                { modelId: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen' },
                { modelId: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen' },
                { modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen' },
                { modelId: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen' },
                { modelId: 'claude-4-5-sonnet-low', name: 'Claude 4.5 Sonnet' },
                { modelId: 'claude-4-5-sonnet-medium', name: 'Claude 4.5 Sonnet' },
                { modelId: 'claude-4-5-sonnet-high', name: 'Claude 4.5 Sonnet' },
              ],
            },
            configOptions: [
              {
                id: 'model',
                category: 'model',
                currentValue: 'gemini-4-argon',
                options: [
                  { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
                  { value: 'claude-4-5-sonnet', name: 'Claude 4.5 Sonnet' },
                ],
              },
              {
                id: 'thought_level',
                category: 'thought_level',
                currentValue: 'medium',
                options: [
                  { value: 'low', name: 'Low' },
                  { value: 'medium', name: 'Medium' },
                  { value: 'high', name: 'High' },
                  { value: 'xhigh', name: 'Extra High' },
                ],
              },
              {
                id: 'mode',
                category: 'mode',
                currentValue: 'default',
                options: [
                  { value: 'default', name: 'Default' },
                  { value: 'auto', name: 'Auto' },
                ],
              },
            ],
          }
        },
        setSessionListener(_sid, listener) {
          currentListener = listener
        },
        async setConfigOption(sid, id, value) {
          configCalls.push({ sid, id, value })
        },
        async prompt(sid) {
          currentListener?.onUpdate?.({
            sessionUpdate: 'tool_call',
            toolCallId: 't1',
            title: 'Read a.ts',
            kind: 'read',
            status: 'in_progress',
          })
          currentListener?.onUpdate?.({
            sessionUpdate: 'tool_call',
            toolCallId: 't2',
            title: 'Read b.ts',
            kind: 'read',
            status: 'in_progress',
          })
          currentListener?.onUpdate?.({
            sessionUpdate: 'tool_call_update',
            toolCallId: 't1',
            status: 'completed',
          })
          currentListener?.onUpdate?.({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `done:${sid}` },
          })
          return { stopReason: 'end_turn' }
        },
        async cancel() {},
      }
    },
  })

  try {
    const cmd = h.commands.get('agy')
    const compactHandler = h.events.get('session_before_compact')[0]
    const thinkingHandler = h.events.get('thinking_level_select')[0]
    const modelSelectHandler = h.events.get('model_select')[0]

    // 1. session_before_compact passes through when AGY is off
    assert.equal(compactHandler({ reason: 'manual' }, h.ctx), undefined)

    // 2. Enable AGY -> blocks compaction and warm-up pre-syncs model/thought_level/mode before any turn
    await cmd.handler('on', h.ctx)
    await new Promise((resolve) => setTimeout(resolve, 40))

    assert.deepEqual(compactHandler({ reason: 'manual' }, h.ctx), { cancel: true })
    assert.ok(h.notifications.some((n) => /compaction skipped/i.test(n.text)))

    assert.ok(
      configCalls.some((c) => c.id === 'model' && c.value === 'gemini-4-hydrogen'),
      `expected warm-up to sync model before first turn (spawnCount=${spawnCount}, model=${h.ctx.model?.provider}/${h.ctx.model?.id}, configCalls=${JSON.stringify(configCalls)})`,
    )
    assert.ok(
      configCalls.some((c) => c.id === 'thought_level' && c.value === 'low'),
      'expected warm-up to sync thought_level before first turn',
    )
    assert.ok(
      configCalls.some((c) => c.id === 'mode' && c.value === 'auto'),
      'expected warm-up to sync default auto mode before first turn',
    )

    // 3. thinking_level_select (Shift+Tab) persists & syncs idle ACP config + clamps invalid levels
    configCalls.length = 0
    h.pi.setThinkingLevel('xhigh')
    thinkingHandler(
      { type: 'thinking_level_select', level: 'xhigh', previousLevel: 'low' },
      h.ctx,
    )
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.ok(
      configCalls.some((c) => c.id === 'thought_level' && c.value === 'xhigh'),
    )
    assert.equal(
      h.entries.filter((e) => e.type === SESSION_STATE_ENTRY).at(-1)?.data?.effort,
      'xhigh',
    )

    // Clamping unsupported 'off' back to 'low'
    h.pi.setThinkingLevel('off')
    thinkingHandler(
      { type: 'thinking_level_select', level: 'off', previousLevel: 'xhigh' },
      h.ctx,
    )
    assert.equal(h.ctx.thinkingLevel, 'low')

    // Raise back to xhigh, then switch to claude-4-5-sonnet -> clamps xhigh -> high + syncs idle ACP
    h.pi.setThinkingLevel('xhigh')
    thinkingHandler(
      { type: 'thinking_level_select', level: 'xhigh', previousLevel: 'low' },
      h.ctx,
    )
    await new Promise((resolve) => setTimeout(resolve, 25))
    configCalls.length = 0
    const claudeModel = h.ctx.modelRegistry.find(PROVIDER_ID, 'claude-4-5-sonnet')
    assert.ok(claudeModel)
    await h.pi.setModel(claudeModel)
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(h.ctx.thinkingLevel, 'high')
    assert.ok(
      configCalls.some((c) => c.id === 'model' && c.value === 'claude-4-5-sonnet'),
    )
    assert.ok(
      configCalls.some((c) => c.id === 'thought_level' && c.value === 'high'),
    )

    // 4. Multi-stage getArgumentCompletions, /agy help, and /agy status efforts
    assert.ok(cmd.getArgumentCompletions('m').some((i) => i.value === 'mode'))
    assert.deepEqual(cmd.getArgumentCompletions('mode a'), [
      { value: 'mode accept-edits', label: 'accept-edits', description: undefined },
      { value: 'mode auto', label: 'auto', description: 'current' },
    ])
    assert.deepEqual(cmd.getArgumentCompletions('mode au'), [
      { value: 'mode auto', label: 'auto', description: 'current' },
    ])
    assert.deepEqual(cmd.getArgumentCompletions('permission r'), [
      { value: 'permission request-review', label: 'request-review' },
    ])
    assert.deepEqual(cmd.getArgumentCompletions('quota u'), [
      { value: 'quota used', label: 'used', description: undefined },
    ])
    assert.deepEqual(cmd.getArgumentCompletions('quota r'), [
      { value: 'quota remaining', label: 'remaining', description: 'current' },
    ])
    const hydroEfforts = cmd.getArgumentCompletions('model hydro h')
    assert.deepEqual(hydroEfforts, [
      { value: 'model gemini-4-hydrogen high', label: 'high', description: 'gemini-4-hydrogen' },
    ])

    h.notifications.length = 0
    await cmd.handler('help', h.ctx)
    assert.match(h.notifications.at(-1)?.text ?? '', /Shift\+Tab/)

    h.notifications.length = 0
    await cmd.handler('status', h.ctx)
    assert.match(h.notifications.at(-1)?.text ?? '', /supports: low\/medium\/high/)

    // 5. Working indicator includes (done/total) during multi-tool turn
    h.workingMessages.length = 0
    const provider = h.providers.get(PROVIDER_ID)
    const stream = provider.streamSimple(
      { id: 'claude-4-5-sonnet', provider: PROVIDER_ID, api: 'agy-native' },
      { messages: [{ role: 'user', content: 'read files' }] },
      {},
    )
    for await (const _ev of stream) {
      // consume stream
    }
    assert.ok(
      h.workingMessages.some(
        (msg) => typeof msg === 'string' && msg.includes('(1/2) '),
      ),
      `expected working indicator to show (1/2), got: ${JSON.stringify(h.workingMessages)}`,
    )

    // 6. /agy permission strict restarts idle ACP client and spawns fresh one immediately
    const prevStopCount = stopCount
    const prevSpawnCount = spawnCount
    await cmd.handler('permission strict', h.ctx)
    await new Promise((resolve) => setTimeout(resolve, 35))
    assert.equal(stopCount, prevStopCount + 1)
    assert.equal(spawnCount, prevSpawnCount + 1)

    // 7. Switching to non-AGY model via /model while agyActive notifies user
    h.notifications.length = 0
    modelSelectHandler(
      {
        type: 'model_select',
        model: { provider: 'anthropic', id: 'claude-sonnet-4-5' },
        previousModel: claudeModel,
        source: 'user',
      },
      h.ctx,
    )
    assert.ok(h.notifications.some((n) => /AGY mode is still on/i.test(n.text)))
  } finally {
    h.cleanup()
  }
})

test('/agy on starts a fresh isolated session via ctx.newSession and preserves non-AGY separation', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-agy-on-new-'))
  const cacheDir = join(tempRoot, 'cache')
  const userHome = join(tempRoot, 'home')
  const cwd = join(tempRoot, 'repo')
  mkdirSync(cacheDir, { recursive: true })
  mkdirSync(userHome, { recursive: true })
  mkdirSync(cwd, { recursive: true })

  let newSessionCalls = 0
  let cancelNextNewSession = true
  let s1
  let s2

  const makeInstance = (onNewSession) => {
    const providers = new Map()
    const commands = new Map()
    const events = new Map()
    const entries = []
    const notifications = []
    let activeModel = { provider: 'anthropic', id: 'claude-sonnet-4-5', name: 'Claude' }
    let activeThinking = 'high'

    const ctx = {
      cwd,
      hasUI: true,
      get model() {
        return activeModel
      },
      get thinkingLevel() {
        return activeThinking
      },
      sessionManager: {
        getSessionName: () => undefined,
        getBranch: () => [],
      },
      modelRegistry: {
        find(provider, id) {
          if (provider === PROVIDER_ID) {
            const match = providers.get(PROVIDER_ID)?.models?.find((m) => m.id === id)
            return match ? { ...match, provider } : undefined
          }
          return activeModel.provider === provider && activeModel.id === id ? activeModel : undefined
        },
        getAll() {
          const agyModels = (providers.get(PROVIDER_ID)?.models ?? []).map((m) => ({
            ...m,
            provider: PROVIDER_ID,
          }))
          return [activeModel, ...agyModels]
        },
        getAvailable() {
          return [{ provider: 'anthropic', id: 'claude-sonnet-4-5', name: 'Claude' }]
        },
      },
      ui: {
        theme: { fg: (_t, s) => s, bg: (_t, s) => s, bold: (s) => s, italic: (s) => s },
        notify: (text, level) => notifications.push({ text, level }),
        setStatus() {},
        setFooter() {},
        setWorkingMessage() {},
      },
      newSession: onNewSession,
    }

    const pi = {
      registerProvider: (id, cfg) => providers.set(id, cfg),
      unregisterProvider: (id) => providers.delete(id),
      setModel: async (m) => {
        activeModel = m
      },
      setThinkingLevel: (l) => {
        activeThinking = l
      },
      registerCommand: (name, spec) => commands.set(name, spec),
      registerEntryRenderer() {},
      on(ev, fn) {
        if (!events.has(ev)) events.set(ev, [])
        events.get(ev).push(fn)
      },
      appendEntry: (type, data) => entries.push({ type, data }),
      getSettings: () => ({ defaultProvider: 'anthropic', defaultModel: 'claude-sonnet-4-5' }),
    }

    registerAgyNativeExtension(pi, {
      cacheDir,
      userHome,
      resolveBinary: () => '/usr/local/bin/agy',
      readVersion: async () => '2.0.0',
      runCommand: async () => ({ code: 0, stdout: '', stderr: '' }),
      createClient: () => createFakeClient(async () => ({ stopReason: 'end_turn' })),
    })

    return { ctx, providers, commands, events, entries, notifications }
  }

  try {
    s1 = makeInstance(async () => {
      newSessionCalls++
      if (cancelNextNewSession) {
        cancelNextNewSession = false
        return { cancelled: true }
      }
      await s1.events.get('session_shutdown')[0]({ type: 'session_shutdown', reason: 'new' }, s1.ctx)
      await s2.events.get('session_start')[0]({ type: 'session_start', reason: 'new' }, s2.ctx)
      return { cancelled: false }
    })

    s2 = makeInstance(async () => {
      newSessionCalls++
      return { cancelled: false }
    })

    // 1. Cancelled newSession leaves AGY off in s1 and does not leave stale pending state
    await s1.commands.get('agy').handler('on', s1.ctx)
    assert.equal(newSessionCalls, 1)
    assert.equal(s1.providers.has(PROVIDER_ID), false)
    await s2.events.get('session_start')[0]({ type: 'session_start', reason: 'new' }, s2.ctx)
    assert.equal(s2.providers.has(PROVIDER_ID), false)

    // 2. Non-cancelled /agy on starts new session, enables AGY cleanly in s2 with default effort 'low' (not Pi's 'high')
    await s1.commands.get('agy').handler('on', s1.ctx)
    assert.equal(newSessionCalls, 2)
    assert.equal(s1.providers.has(PROVIDER_ID), false)
    assert.equal(s2.providers.has(PROVIDER_ID), true)
    assert.equal(s2.ctx.model.provider, PROVIDER_ID)
    assert.equal(s2.ctx.thinkingLevel, 'low')

    // 3. Re-running /agy on while already active does NOT wipe active AGY session
    await s2.commands.get('agy').handler('on', s2.ctx)
    assert.equal(newSessionCalls, 2)
    assert.ok(s2.notifications.some((n) => /already active/i.test(n.text)))
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('strict cross-mode isolation: AGY ON entering Pi session locks read-only without renaming or writes, and /agy off isolates into a new Pi session', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-agy-isolation-'))
  const cacheDir = join(tempRoot, 'cache')
  const userHome = join(tempRoot, 'home')
  const cwd = join(tempRoot, 'repo')
  mkdirSync(cacheDir, { recursive: true })
  mkdirSync(userHome, { recursive: true })
  mkdirSync(cwd, { recursive: true })

  let newSessionCalls = 0

  const makeInstance = (opts = {}) => {
    const providers = new Map()
    const commands = new Map()
    const events = new Map()
    const entries = []
    const statuses = new Map()
    const notifications = []
    let sessionName = opts.sessionName
    let activeModel = opts.model ?? { provider: 'anthropic', id: 'claude-sonnet-4-5', name: 'Claude' }
    let activeThinking = 'high'
    const branch = opts.branch ?? []

    const ctx = {
      cwd,
      hasUI: true,
      get model() {
        return activeModel
      },
      get thinkingLevel() {
        return activeThinking
      },
      sessionManager: {
        getSessionName: () => sessionName,
        getBranch: () => branch,
      },
      modelRegistry: {
        find(provider, id) {
          if (provider === PROVIDER_ID) {
            const match = providers.get(PROVIDER_ID)?.models?.find((m) => m.id === id)
            return match ? { ...match, provider } : undefined
          }
          return activeModel.provider === provider && activeModel.id === id ? activeModel : undefined
        },
        getAll() {
          const agyModels = (providers.get(PROVIDER_ID)?.models ?? []).map((m) => ({
            ...m,
            provider: PROVIDER_ID,
          }))
          return [activeModel, ...agyModels]
        },
        getAvailable() {
          return [{ provider: 'anthropic', id: 'claude-sonnet-4-5', name: 'Claude' }]
        },
      },
      ui: {
        theme: { fg: (_t, s) => s, bg: (_t, s) => s, bold: (s) => s, italic: (s) => s },
        notify: (text, level) => notifications.push({ text, level }),
        setStatus: (k, v) => statuses.set(k, v),
        setFooter() {},
        setWorkingMessage() {},
      },
      newSession: opts.onNewSession,
    }

    const pi = {
      registerProvider: (id, cfg) => providers.set(id, cfg),
      unregisterProvider: (id) => providers.delete(id),
      setModel: async (m) => {
        activeModel = m
      },
      setThinkingLevel: (l) => {
        activeThinking = l
      },
      setSessionName: (n) => {
        sessionName = n
        for (const fn of events.get('session_info_changed') ?? []) {
          fn({ type: 'session_info_changed', name: n }, ctx)
        }
      },
      getSessionName: () => sessionName,
      registerCommand: (name, spec) => commands.set(name, spec),
      registerEntryRenderer() {},
      on(ev, fn) {
        if (!events.has(ev)) events.set(ev, [])
        events.get(ev).push(fn)
      },
      appendEntry: (type, data) => entries.push({ type, data }),
      getSettings: () => ({ defaultProvider: 'anthropic', defaultModel: 'claude-sonnet-4-5' }),
    }

    registerAgyNativeExtension(pi, {
      cacheDir,
      userHome,
      resolveBinary: () => '/usr/local/bin/agy',
      readVersion: async () => '2.0.0',
      runCommand: async () => ({ code: 0, stdout: '', stderr: '' }),
      createClient: () => createFakeClient(async () => ({ stopReason: 'end_turn' })),
    })

    return {
      ctx,
      pi,
      providers,
      commands,
      events,
      entries,
      statuses,
      notifications,
      getSessionName: () => sessionName,
    }
  }

  try {
    let starterSession
    let agySession
    let lockedPiSession
    let freshPiSession

    starterSession = makeInstance({
      onNewSession: async () => {
        newSessionCalls++
        await starterSession.events.get('session_shutdown')[0]({ type: 'session_shutdown', reason: 'new' }, starterSession.ctx)
        await agySession.events.get('session_start')[0]({ type: 'session_start', reason: 'new' }, agySession.ctx)
        return { cancelled: false }
      },
    })
    agySession = makeInstance({
      onNewSession: async () => {
        newSessionCalls++
        await agySession.events.get('session_shutdown')[0]({ type: 'session_shutdown', reason: 'new' }, agySession.ctx)
        await freshPiSession.events.get('session_start')[0]({ type: 'session_start', reason: 'new' }, freshPiSession.ctx)
        return { cancelled: false }
      },
    })
    // Enable AGY in starterSession -> opens fresh isolated agySession
    await starterSession.commands.get('agy').handler('on', starterSession.ctx)
    assert.equal(newSessionCalls, 1)
    assert.equal(agySession.providers.has(PROVIDER_ID), true)

    // User clicks /resume into an existing regular Pi session while AGY is ON
    await agySession.events.get('session_shutdown')[0]({ type: 'session_shutdown', reason: 'resume' }, agySession.ctx)
    lockedPiSession = makeInstance({
      sessionName: 'My Pi Task',
      branch: [
        { type: 'model_change', provider: 'anthropic', modelId: 'claude-sonnet-4-5' },
        { type: 'message', message: { role: 'user', content: 'Regular Pi prompt' } },
        {
          type: 'message',
          message: {
            role: 'assistant',
            provider: 'anthropic',
            content: [{ type: 'text', text: 'Regular Pi answer' }],
          },
        },
      ],
    })
    await lockedPiSession.events.get('session_start')[0]({ type: 'session_start', reason: 'resume' }, lockedPiSession.ctx)

    // Must NOT pollute model, entries, or session name, and must lock read-only
    assert.equal(lockedPiSession.providers.has(PROVIDER_ID), false)
    assert.equal(lockedPiSession.ctx.model.provider, 'anthropic')
    assert.equal(lockedPiSession.getSessionName(), 'My Pi Task')
    assert.equal(lockedPiSession.entries.length, 0)
    assert.match(lockedPiSession.statuses.get(PROVIDER_ID) ?? '', /read-only/)

    const lockInput = lockedPiSession.events.get('input')[0]
    assert.deepEqual(lockInput({ text: 'Try sending message', source: 'interactive' }, lockedPiSession.ctx), {
      action: 'handled',
    })
    assert.deepEqual(lockInput({ text: '/name new-name', source: 'interactive' }, lockedPiSession.ctx), {
      action: 'handled',
    })
    assert.equal(lockedPiSession.getSessionName(), 'My Pi Task')

    // Unlock in place via /agy off (still zero writes to the Pi session)
    await lockedPiSession.commands.get('agy').handler('off', lockedPiSession.ctx)
    assert.equal(lockedPiSession.statuses.get(PROVIDER_ID), undefined)
    assert.equal(lockedPiSession.entries.length, 0)
    assert.deepEqual(lockInput({ text: 'Now allowed in Pi', source: 'interactive' }, lockedPiSession.ctx), {
      action: 'continue',
    })

    // Running /agy off while inside an active AGY session opens a fresh isolated Pi session via ctx.newSession
    freshPiSession = makeInstance()
    await agySession.commands.get('agy').handler('off', agySession.ctx)
    assert.equal(newSessionCalls, 2)
    assert.equal(freshPiSession.providers.has(PROVIDER_ID), false)
    assert.equal(freshPiSession.ctx.model.provider, 'anthropic')
    assert.equal(freshPiSession.entries.length, 0)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('ACP tool updates map to Pi canonical names/args, treat non-zero exitCode as failed, and stream to pi-visor EventBus', async () => {
  assert.equal(mapAcpToolName('run_command', 'execute'), 'bash')
  assert.equal(mapAcpToolName('write_file', 'edit'), 'write')
  assert.equal(mapAcpToolName('read_file', 'read'), 'read')
  assert.equal(mapAcpToolName('edit_file', 'edit'), 'edit')
  assert.equal(mapAcpToolName('search_web', 'search'), 'web_search')
  assert.equal(mapAcpToolName('ask_question', 'other'), 'ask_user_question')

  const editArgs = normalizeAcpToolArgs('edit', {
    TargetFile: '/tmp/foo.ts',
    ReplacementChunks: [{ TargetContent: 'a', ReplacementContent: 'b' }],
  })
  assert.equal(editArgs.path, '/tmp/foo.ts')
  assert.deepEqual(editArgs.edits, [{ oldText: 'a', newText: 'b' }])

  const busEvents = []
  const client = createFakeClient(async ({ listener }) => {
    listener.onUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'cmd-1',
      name: 'run_command',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { CommandLine: 'ls /nope' },
    })
    listener.onUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'cmd-1',
      status: 'completed',
      rawOutput: { output: 'No such file', exitCode: 1 },
    })
    return { stopReason: 'end_turn' }
  })
  const h = createHarness(client)
  try {
    h.pi.events.on(PI_VISOR_EXTERNAL_TOOL_CHANNEL, (ev) => busEvents.push(ev))
    await h.commands.get('agy').handler('on', h.ctx)
    const provider = h.providers.get(PROVIDER_ID)
    const stream = provider.streamSimple(
      { id: 'gemini-4-hydrogen', provider: PROVIDER_ID, api: 'agy-acp' },
      { messages: [{ role: 'user', content: 'run bad cmd' }] },
    )
    for await (const _ev of stream) {
      // drain
    }
    assert.equal(busEvents.length, 2)
    assert.equal(busEvents[0].toolName, 'bash')
    assert.equal(busEvents[0].args.command, 'ls /nope')
    assert.equal(busEvents[0].status, 'in_progress')
    assert.equal(busEvents[1].status, 'failed')
    assert.equal(busEvents[1].isError, true)
    assert.equal(busEvents[1].exitCode, 1)

    const toolsEntry = h.entries.find((e) => e.type === TOOLS_ENTRY)
    assert.ok(toolsEntry)
    assert.equal(toolsEntry.data.toolCalls[0].status, 'failed')
    assert.equal(toolsEntry.data.toolCalls[0].isError, true)
    assert.equal(toolsEntry.data.toolCalls[0].rawArgs.command, 'ls /nope')
  } finally {
    await h.commands.get('agy').handler('off', h.ctx)
    h.cleanup()
  }
})

test('Stage C: AgyFooterComponent uses dim quota + syntaxVariable auto badge, and /resume SessionList unifies colors', async () => {
  const fgCalls = []
  const spyTheme = {
    fg(color, text) {
      fgCalls.push({ color, text })
      return `<${color}:${text}>`
    },
    bg(_color, text) {
      return text
    },
    bold(text) {
      return text
    },
  }

  // 1. Verify footer styling tokens
  const fakeCtx = {
    cwd: '/tmp/proj',
    model: { provider: PROVIDER_ID, id: 'gemini-4-hydrogen', contextWindow: 1_000_000 },
    thinkingLevel: 'low',
    sessionManager: { getSessionName: () => '[agy] Color Check' },
    getContextUsage: () => ({ percent: 3.1, contextWindow: 1_000_000 }),
  }
  const footer = new AgyFooterComponent(
    { requestRender() {} },
    spyTheme,
    {
      getGitBranch: () => null,
      getExtensionStatuses: () => new Map([[PROVIDER_ID, 'AGY 5h 90% · 7d 75%']]),
      onBranchChange: () => () => {},
    },
    fakeCtx,
    () => 'auto',
  )
  const renderedFooter = footer.render(80)
  footer.dispose()
  assert.ok(renderedFooter[0].includes('<syntaxVariable:[agy]><dim: Color Check>'))
  assert.ok(renderedFooter[2].includes('<dim:AGY 5h 90% · 7d 75%>'))
  assert.ok(renderedFooter[2].includes('<syntaxVariable:auto>'))

  // 1b. Verify low-quota percentage highlights (< 20% warning, < 5% error)
  const lowQuotaFooter = new AgyFooterComponent(
    { requestRender() {} },
    spyTheme,
    {
      getGitBranch: () => null,
      getExtensionStatuses: () => new Map([[PROVIDER_ID, 'AGY 5h 19% · 7d 4%']]),
      onBranchChange: () => () => {},
    },
    fakeCtx,
    () => 'auto',
  )
  const renderedLowQuota = lowQuotaFooter.render(80)
  lowQuotaFooter.dispose()
  assert.ok(
    renderedLowQuota[2].includes('<dim:AGY 5h ><warning:19%><dim: · 7d ><error:4%>'),
    `unexpected low quota styling: ${renderedLowQuota[2]}`,
  )

  const boundaryQuotaFooter = new AgyFooterComponent(
    { requestRender() {} },
    spyTheme,
    {
      getGitBranch: () => null,
      getExtensionStatuses: () => new Map([[PROVIDER_ID, 'AGY 5h 20% · 7d 5%']]),
      onBranchChange: () => () => {},
    },
    fakeCtx,
    () => 'auto',
  )
  const renderedBoundaryQuota = boundaryQuotaFooter.render(80)
  boundaryQuotaFooter.dispose()
  assert.ok(
    renderedBoundaryQuota[2].includes('<dim:AGY 5h 20% · 7d ><warning:5%>'),
    `unexpected boundary quota styling: ${renderedBoundaryQuota[2]}`,
  )

  // 2. Verify SessionSelectorComponent's SessionList unifies row colors across AGY & Pi
  const themeInstance = globalThis[Symbol.for('@earendil-works/pi-coding-agent:theme')]
  assert.ok(themeInstance)
  const ownFgDescriptor = Object.getOwnPropertyDescriptor(themeInstance, 'fg')
  const origRealFg = themeInstance.fg
  fgCalls.length = 0
  assert.equal(installUnifiedSessionListColors(() => themeInstance), true)
  const selector = new SessionSelectorComponent(
    async () => [],
    async () => [],
    () => {},
    () => {},
    () => {},
    () => {},
    {},
    '/tmp/s2.jsonl',
  )
  const list = selector.getSessionList()
  list.setSessions(
    [
      {
        id: 's1',
        path: '/tmp/s1.jsonl',
        name: '[agy] AGY named task',
        firstMessage: 'AGY named task',
        cwd: '/tmp/proj',
        modified: new Date(),
        created: new Date(),
        messageCount: 4,
      },
      {
        id: 's2',
        path: '/tmp/s2.jsonl',
        firstMessage: 'Current Pi task',
        cwd: '/tmp/proj',
        modified: new Date(),
        created: new Date(),
        messageCount: 6,
      },
    ],
    false,
  )
  themeInstance.fg = (color, text) => {
    fgCalls.push({ color, text })
    return `<${color}:${text}>`
  }
  try {
    const rowOutput = list.render(100).join('\n')
    assert.ok(rowOutput.includes('<syntaxVariable:[agy]> AGY named task'))
    assert.ok(rowOutput.includes('<accent:› >'))
    assert.equal(
      fgCalls.some((c) => c.color === 'warning'),
      false,
    )
    assert.equal(
      fgCalls.some((c) => c.color === 'accent' && c.text !== '› '),
      false,
    )

    // Delete confirmation still uses error color
    fgCalls.length = 0
    list.setConfirmingDeletePath('/tmp/s1.jsonl')
    list.render(100)
    assert.equal(
      fgCalls.some((c) => c.color === 'error' && c.text.includes('AGY named task')),
      true,
    )
  } finally {
    if (ownFgDescriptor) {
      Object.defineProperty(themeInstance, 'fg', ownFgDescriptor)
    } else {
      delete themeInstance.fg
      assert.equal(themeInstance.fg, origRealFg)
    }
  }
})

test('Stage E: /agy resume filters AGY-only sessions, supports picker/last/all/query, and unlocks AGY via switchSession', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-agy-resume-test-'))
  const cacheDir = join(tempRoot, 'cache')
  const userHome = join(tempRoot, 'home')
  const repoA = join(tempRoot, 'repo-a')
  const repoB = join(tempRoot, 'repo-b')
  mkdirSync(cacheDir, { recursive: true })
  mkdirSync(userHome, { recursive: true })
  mkdirSync(repoA, { recursive: true })
  mkdirSync(repoB, { recursive: true })

  const writeJsonl = (filePath, rows) => {
    writeFileSync(filePath, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8')
  }

  const piOnlyPath = join(tempRoot, 'pi-only.jsonl')
  writeJsonl(piOnlyPath, [
    { type: 'session', version: 3, id: 'pi-1', timestamp: '2026-11-15T10:00:00Z', cwd: repoA },
    { type: 'model_change', id: 'm1', parentId: null, timestamp: '2026-11-15T10:00:01Z', provider: 'anthropic', modelId: 'claude-sonnet-4-5' },
    { type: 'message', id: 'u1', parentId: 'm1', timestamp: '2026-11-15T10:00:02Z', message: { role: 'user', content: 'Regular Pi chat' } },
  ])

  const mixedInactivePath = join(tempRoot, 'mixed-off.jsonl')
  writeJsonl(mixedInactivePath, [
    { type: 'session', version: 3, id: 'mix-1', timestamp: '2026-11-15T11:00:00Z', cwd: repoA },
    { type: 'custom', id: 'c1', parentId: null, timestamp: '2026-11-15T11:00:01Z', customType: SESSION_STATE_ENTRY, data: { active: true, modelId: 'gemini-4-hydrogen' } },
    { type: 'custom', id: 'c2', parentId: 'c1', timestamp: '2026-11-15T11:01:00Z', customType: SESSION_STATE_ENTRY, data: { active: false } },
  ])

  const oldAgyPath = join(tempRoot, 'agy-old.jsonl')
  const oldAgyBranch = [
    { type: 'session', version: 3, id: 'agy-old', timestamp: '2026-11-15T12:00:00Z', cwd: repoA },
    { type: 'custom', id: 'c1', parentId: null, timestamp: '2026-11-15T12:00:01Z', customType: SESSION_STATE_ENTRY, data: { active: true, modelId: 'gemini-4-argon', mode: 'plan', effort: 'high', acpSessionId: 'acp-old' } },
    { type: 'message', id: 'u1', parentId: 'c1', timestamp: '2026-11-15T12:00:02Z', message: { role: 'user', content: 'Audit old architecture' } },
  ]
  writeJsonl(oldAgyPath, oldAgyBranch)

  const newAgyPath = join(tempRoot, 'agy-new.jsonl')
  const newAgyBranch = [
    { type: 'session', version: 3, id: 'agy-new', timestamp: '2026-11-15T14:00:00Z', cwd: repoA },
    { type: 'custom', id: 'c1', parentId: null, timestamp: '2026-11-15T14:00:01Z', customType: SESSION_STATE_ENTRY, data: { active: true, modelId: 'gemini-4-hydrogen', mode: 'auto', effort: 'low', acpSessionId: 'acp-new' } },
    { type: 'message', id: 'u1', parentId: 'c1', timestamp: '2026-11-15T14:00:02Z', message: { role: 'user', content: 'Recent AGY build' } },
  ]
  writeJsonl(newAgyPath, newAgyBranch)

  const otherFolderAgyPath = join(tempRoot, 'agy-other.jsonl')
  writeJsonl(otherFolderAgyPath, [
    { type: 'session', version: 3, id: 'agy-other', timestamp: '2026-11-15T13:00:00Z', cwd: repoB },
    { type: 'custom', id: 'c1', parentId: null, timestamp: '2026-11-15T13:00:01Z', customType: SESSION_STATE_ENTRY, data: { active: true, modelId: 'gemini-4-hydrogen', acpSessionId: 'acp-other' } },
  ])

  const sessionsCwd = [
    { id: 'pi-1', path: piOnlyPath, cwd: repoA, name: 'Pi Chat', firstMessage: 'Regular Pi chat', created: new Date('2026-11-15T10:00:00Z'), modified: new Date('2026-11-15T15:00:00Z'), messageCount: 5, allMessagesText: 'Regular Pi chat' },
    { id: 'mix-1', path: mixedInactivePath, cwd: repoA, name: 'Mixed Turned Off', firstMessage: 'Mixed', created: new Date('2026-11-15T11:00:00Z'), modified: new Date('2026-11-15T14:30:00Z'), messageCount: 3, allMessagesText: 'Mixed' },
    { id: 'agy-old', path: oldAgyPath, cwd: repoA, name: '[agy] Old Research', firstMessage: 'Audit old architecture', created: new Date('2026-11-15T12:00:00Z'), modified: new Date('2026-11-15T12:00:00Z'), messageCount: 4, allMessagesText: 'Audit old architecture' },
    { id: 'agy-new', path: newAgyPath, cwd: repoA, name: '[agy] Recent Build', firstMessage: 'Recent AGY build', created: new Date('2026-11-15T14:00:00Z'), modified: new Date('2026-11-15T14:00:00Z'), messageCount: 2, allMessagesText: 'Recent AGY build' },
  ]
  const sessionsAll = [
    ...sessionsCwd,
    { id: 'agy-other', path: otherFolderAgyPath, cwd: repoB, name: '[agy] Cross Folder Task', firstMessage: 'Other repo task', created: new Date('2026-11-15T13:00:00Z'), modified: new Date('2026-11-15T13:00:00Z'), messageCount: 1, allMessagesText: 'Other repo task' },
  ]

  const loadedSessions = []
  const scopesRequested = []
  const switchCalls = []

  const makeInstance = (opts = {}) => {
    const providers = new Map()
    const commands = new Map()
    const events = new Map()
    const entries = []
    const notifications = []
    const statuses = new Map()
    const selectPrompts = []
    let activeModel = opts.initialModel ?? { provider: 'anthropic', id: 'claude-sonnet-4-5', name: 'Claude' }
    let activeThinking = 'medium'
    let sessionName = opts.sessionName

    const ctx = {
      cwd: opts.cwd ?? repoA,
      hasUI: true,
      get model() {
        return activeModel
      },
      get thinkingLevel() {
        return activeThinking
      },
      sessionManager: {
        getSessionName: () => sessionName,
        getBranch: () => opts.branch ?? [],
        getSessionFile: () => opts.sessionFile,
        getSessionDir: () => tempRoot,
      },
      getContextUsage: () => ({ tokens: 0, contextWindow: 1_048_576, percent: 0 }),
      modelRegistry: {
        find(provider, id) {
          if (provider === PROVIDER_ID) {
            return { provider, id, name: id }
          }
          return activeModel.provider === provider && activeModel.id === id ? activeModel : undefined
        },
        getAll() {
          const agyModels = (providers.get(PROVIDER_ID)?.models ?? []).map((m) => ({ ...m, provider: PROVIDER_ID }))
          return [activeModel, ...agyModels]
        },
        getAvailable: () => [{ provider: 'anthropic', id: 'claude-sonnet-4-5', name: 'Claude' }],
      },
      ui: {
        theme: { fg: (_t, s) => s, bg: (_t, s) => s, bold: (s) => s, italic: (s) => s },
        notify: (text, level) => notifications.push({ text, level }),
        setStatus: (k, v) => statuses.set(k, v),
        setFooter() {},
        setWorkingMessage() {},
        async select(title, options) {
          selectPrompts.push({ title, options })
          return opts.pickOption ? opts.pickOption(options) : options[0]
        },
      },
      switchSession: async (sessionPath) => {
        switchCalls.push(sessionPath)
        if (opts.onSwitchSession) {
          return opts.onSwitchSession(sessionPath)
        }
        return { cancelled: false }
      },
    }

    const pi = {
      registerProvider: (id, cfg) => providers.set(id, cfg),
      unregisterProvider: (id) => providers.delete(id),
      setModel: async (m) => {
        activeModel = m
      },
      setThinkingLevel: (l) => {
        activeThinking = l
      },
      setSessionName: (n) => {
        sessionName = n
      },
      getSessionName: () => sessionName,
      registerCommand: (name, spec) => commands.set(name, spec),
      registerEntryRenderer() {},
      on(ev, fn) {
        if (!events.has(ev)) events.set(ev, [])
        events.get(ev).push(fn)
      },
      appendEntry: (type, data) => entries.push({ type, data }),
      getSettings: () => ({ defaultProvider: 'anthropic', defaultModel: 'claude-sonnet-4-5' }),
    }

    registerAgyNativeExtension(pi, {
      cacheDir,
      userHome,
      resolveBinary: () => '/usr/local/bin/agy',
      readVersion: async () => '2.0.0',
      runCommand: async () => ({ code: 0, stdout: '', stderr: '' }),
      listSessions: async (scope) => {
        scopesRequested.push(scope)
        return scope === 'all' ? sessionsAll : sessionsCwd
      },
      createClient: () => ({
        agentVersion: '2.0.0',
        alive: true,
        supportsLoadSession: true,
        onExit: () => () => {},
        async start() {},
        stop() {},
        async newSession() {
          return { sessionId: 'acp-fresh', configOptions: [] }
        },
        async loadSession(sessionId) {
          loadedSessions.push(sessionId)
          return { sessionId, configOptions: [] }
        },
        setSessionListener() {},
        async setConfigOption() {},
        async prompt() {
          return { stopReason: 'end_turn' }
        },
        cancel() {},
      }),
    })

    return { ctx, pi, providers, commands, events, entries, notifications, statuses, selectPrompts }
  }

  try {
    let resumedInstance
    const piSession = makeInstance({
      sessionFile: piOnlyPath,
      pickOption: (options) => options.find((o) => o.includes('Old Research')) ?? options[0],
      onSwitchSession: async (targetPath) => {
        await piSession.events.get('session_shutdown')[0]({ type: 'session_shutdown', reason: 'resume' }, piSession.ctx)
        await resumedInstance.events.get('session_start')[0]({ type: 'session_start', reason: 'resume' }, resumedInstance.ctx)
        return { cancelled: false, targetPath }
      },
    })
    resumedInstance = makeInstance({
      sessionFile: oldAgyPath,
      sessionName: '[agy] Old Research',
      branch: oldAgyBranch.slice(1),
    })

    // 1. Verify argument completions for /agy resume
    const agyCmd = piSession.commands.get('agy')
    assert.ok(agyCmd.getArgumentCompletions('r').some((c) => c.value === 'resume'))
    const subOpts = agyCmd.getArgumentCompletions('resume ')
    assert.deepEqual(
      subOpts.map((o) => o.value),
      ['resume last', 'resume all'],
    )
    assert.deepEqual(
      agyCmd.getArgumentCompletions('resume all ').map((o) => o.value),
      ['resume all last'],
    )

    // 2. From Pi mode, /agy resume lists ONLY AGY sessions sorted newest first and switches into selected Old Research
    await agyCmd.handler('resume', piSession.ctx)
    assert.deepEqual(scopesRequested, ['cwd'])
    assert.equal(piSession.selectPrompts.length, 1)
    assert.equal(piSession.selectPrompts[0].options.length, 2)
    assert.match(piSession.selectPrompts[0].options[0], /Recent Build/)
    assert.match(piSession.selectPrompts[0].options[1], /Old Research/)
    assert.equal(switchCalls[0], oldAgyPath)

    // Resumed runtime unlocked directly into AGY mode (no read-only lock) and restored model/effort + ACP loadSession
    assert.equal(resumedInstance.providers.has(PROVIDER_ID), true)
    assert.equal(resumedInstance.ctx.model.provider, PROVIDER_ID)
    assert.equal(resumedInstance.ctx.model.id, 'gemini-4-argon')
    assert.equal(resumedInstance.ctx.thinkingLevel, 'high')
    assert.equal(resumedInstance.statuses.get(PROVIDER_ID)?.includes('read-only') ?? false, false)
    await new Promise((r) => setTimeout(r, 15))
    assert.deepEqual(loadedSessions, ['acp-old'])

    // 3. Inside newest AGY session, `/agy resume last` skips current and switches directly to Old Research without picker
    const currentNewInstance = makeInstance({
      sessionFile: newAgyPath,
      sessionName: '[agy] Recent Build',
      branch: newAgyBranch.slice(1),
      onSwitchSession: async () => ({ cancelled: false }),
    })
    await currentNewInstance.commands.get('agy').handler('resume last', currentNewInstance.ctx)
    assert.equal(currentNewInstance.selectPrompts.length, 0)
    assert.equal(switchCalls.at(-1), oldAgyPath)

    // 4. `/agy resume all Cross` passes 'all' scope and jumps directly to unique query match
    await currentNewInstance.commands.get('agy').handler('resume all Cross', currentNewInstance.ctx)
    assert.equal(scopesRequested.at(-1), 'all')
    assert.equal(switchCalls.at(-1), otherFolderAgyPath)

    // 5. Cancelled switchSession leaves no stray handoff behind
    const cancelInstance = makeInstance({
      sessionFile: piOnlyPath,
      onSwitchSession: async () => ({ cancelled: true }),
    })
    await cancelInstance.commands.get('agy').handler('resume last', cancelInstance.ctx)
    assert.equal(switchCalls.at(-1), newAgyPath)
    assert.equal(
      (() => {
        try {
          readFileSync(join(cacheDir, 'pending-mode-handoff.json'), 'utf8')
          return true
        } catch {
          return false
        }
      })(),
      false,
    )
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// API v1 producer integration (Stage N2 / N3)
// ---------------------------------------------------------------------------

test('UI API v2: discovery hands out the API synchronously and connect captures a snapshot watermark', async () => {
  const client = createFakeClient(async () => ({
    stopReason: 'end_turn',
    usage: { inputTokens: 1, outputTokens: 1 },
  }))
  const h = createHarness(client)
  try {
    await h.commands.get('agy').handler('on', h.ctx)
    const sessionStart = h.events.get('session_start')[0]
    await sessionStart({ type: 'session_start', reason: 'startup' }, h.ctx)

    let api
    const accepted = h.pi.events.emit('pi-agy-native:ui-discover:v2', {
      apiVersion: 2,
      accept(received) {
        api = received
      },
    })
    assert.equal(accepted, undefined)
    // The reference must be available right after emit() returns.
    assert.ok(api, 'discover must accept the API synchronously')
    assert.equal(api.apiVersion, 2)
    assert.ok(api.generation)

    const events = []
    const connection = api.connect({
      sessionKey: 'sess-synth-test',
      onRequest(event) {
        events.push(event)
      },
      onClose() {},
    })
    assert.ok(connection, 'connect must succeed for the active session')
    assert.equal(connection.snapshot.apiVersion, 2)
    assert.equal(connection.snapshot.sessionKey, 'sess-synth-test')
    assert.equal(typeof connection.snapshot.scopeKey, 'string')
    // connect() must not fire callbacks.
    assert.equal(events.length, 0)

    const mismatched = api.connect({
      sessionKey: 'other-session',
      onRequest() {},
      onClose() {},
    })
    assert.equal(mismatched, undefined)
  } finally {
    await h.commands.get('agy').handler('off', h.ctx)
    h.cleanup()
  }
})

test('UI API v2: A/B double connection keeps the claim holder isolated from the base state', async () => {
  const client = createFakeClient(async () => ({
    stopReason: 'end_turn',
    usage: { inputTokens: 1, outputTokens: 1 },
  }))
  const h = createHarness(client)
  try {
    await h.commands.get('agy').handler('on', h.ctx)

    let api
    h.pi.events.emit('pi-agy-native:ui-discover:v2', {
      apiVersion: 2,
      accept(received) {
        api = received
      },
    })

    const a = api.connect({
      sessionKey: 'sess-synth-test',
      onRequest() {},
      onClose() {},
    })
    const b = api.connect({
      sessionKey: 'sess-synth-test',
      onRequest() {},
      onClose() {},
    })
    assert.equal(a.claim(), true)
    assert.equal(b.claim(), false)
    // A repeated claim on the holder stays valid.
    assert.equal(a.claim(), true)

    // While the claim is held, Native must not write the Working row.
    h.workingMessages.length = 0
    const provider = h.providers.get(PROVIDER_ID)
    const stream = provider.streamSimple(
      { id: 'claude-4-5-sonnet', provider: PROVIDER_ID, api: 'agy-native' },
      { messages: [{ role: 'user', content: 'run tools' }] },
      {},
    )
    for await (const _ev of stream) {
      // drain
    }
    assert.equal(
      h.workingMessages.length,
      0,
      'Native must not write Working while a consumer holds the claim',
    )

    // Closing the non-holder must not release the holder's ownership.
    b.close()
    assert.equal(a.claim(), true)

    // Releasing the holder restores the base state.
    a.close()
    assert.equal(a.claim(), false)
    h.workingMessages.length = 0
    const stream2 = provider.streamSimple(
      { id: 'claude-4-5-sonnet', provider: PROVIDER_ID, api: 'agy-native' },
      { messages: [{ role: 'user', content: 'run tools again' }] },
      {},
    )
    for await (const _ev of stream2) {
      // drain
    }
    assert.ok(
      h.workingMessages.length > 0,
      'Native must resume writing Working after the claim is released',
    )
  } finally {
    await h.commands.get('agy').handler('off', h.ctx)
    h.cleanup()
  }
})

test('UI API v2: the legacy external-tool channel pauses while the claim is held', async () => {
  const client = createFakeClient(async ({ listener }) => {
    listener.onUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-legacy',
      title: 'run_command ls',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { CommandLine: 'ls' },
    })
    listener.onUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-legacy',
      status: 'completed',
      content: [
        { type: 'content', content: { type: 'text', text: 'ok\nExit code: 0' } },
      ],
    })
    return { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }
  })
  const h = createHarness(client)
  const legacyEvents = []
  h.pi.events.on('pi-visor:external-tool', (payload) => legacyEvents.push(payload))
  try {
    await h.commands.get('agy').handler('on', h.ctx)

    let api
    h.pi.events.emit('pi-agy-native:ui-discover:v2', {
      apiVersion: 2,
      accept(received) {
        api = received
      },
    })
    const connection = api.connect({
      sessionKey: 'sess-synth-test',
      onRequest() {},
      onClose() {},
    })
    assert.equal(connection.claim(), true)

    const provider = h.providers.get(PROVIDER_ID)
    const stream = provider.streamSimple(
      { id: 'claude-4-5-sonnet', provider: PROVIDER_ID, api: 'agy-native' },
      { messages: [{ role: 'user', content: 'run a tool' }] },
      {},
    )
    for await (const _ev of stream) {
      // drain
    }
    assert.equal(
      legacyEvents.length,
      0,
      'legacy events must pause while the claim is held',
    )

    connection.close()
    const stream2 = provider.streamSimple(
      { id: 'claude-4-5-sonnet', provider: PROVIDER_ID, api: 'agy-native' },
      { messages: [{ role: 'user', content: 'run a tool again' }] },
      {},
    )
    for await (const _ev of stream2) {
      // drain
    }
    assert.ok(
      legacyEvents.length > 0,
      'legacy events must resume after the claim is released',
    )
  } finally {
    await h.commands.get('agy').handler('off', h.ctx)
    h.cleanup()
  }
})

test('UI API v2: thinking is closed before tool execution and restarts in a new block', async () => {
  const streamEvents = []
  const client = createFakeClient(async ({ listener }) => {
    listener.onUpdate({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'first thoughts' },
    })
    listener.onUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-think',
      title: 'run_command ls',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { CommandLine: 'ls' },
    })
    listener.onUpdate({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'second thoughts' },
    })
    return { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }
  })
  const h = createHarness(client)
  try {
    await h.commands.get('agy').handler('on', h.ctx)
    const provider = h.providers.get(PROVIDER_ID)
    const stream = provider.streamSimple(
      { id: 'claude-4-5-sonnet', provider: PROVIDER_ID, api: 'agy-native' },
      { messages: [{ role: 'user', content: 'think then run' }] },
      {},
    )
    for await (const event of stream) {
      streamEvents.push(event.type)
    }
    // thinking -> tool -> thinking must produce two independent thinking blocks.
    const thinkingStarts = streamEvents.filter((t) => t === 'thinking_start').length
    const thinkingEnds = streamEvents.filter((t) => t === 'thinking_end').length
    assert.equal(thinkingStarts, 2, 'expected two thinking blocks')
    assert.equal(thinkingEnds, 2, 'expected two thinking_end events')
    // The first thinking block must end before the tool call starts.
    const firstEnd = streamEvents.indexOf('thinking_end')
    const secondStart = streamEvents.lastIndexOf('thinking_start')
    assert.ok(firstEnd < secondStart, 'the first thinking block must close first')
  } finally {
    await h.commands.get('agy').handler('off', h.ctx)
    h.cleanup()
  }
})

test('UI API v2: the terminal tools record is appended exactly once with ui.apiVersion 2', async () => {
  const client = createFakeClient(async ({ listener }) => {
    listener.onUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-once',
      title: 'run_command ls',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { CommandLine: 'ls' },
    })
    listener.onUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-once',
      status: 'completed',
      content: [
        { type: 'content', content: { type: 'text', text: 'ok\nExit code: 0' } },
      ],
    })
    return { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }
  })
  const h = createHarness(client)
  try {
    await h.commands.get('agy').handler('on', h.ctx)
    const provider = h.providers.get(PROVIDER_ID)
    const stream = provider.streamSimple(
      { id: 'claude-4-5-sonnet', provider: PROVIDER_ID, api: 'agy-native' },
      { messages: [{ role: 'user', content: 'run a tool' }] },
      {},
    )
    for await (const _ev of stream) {
      // drain
    }
    const toolEntries = h.entries.filter((e) => e.type === TOOLS_ENTRY)
    assert.equal(toolEntries.length, 1, 'exactly one terminal record')
    const ui = toolEntries[0].data.ui
    assert.ok(ui, 'the terminal record must carry ui data')
    assert.equal(ui.apiVersion, 2)
    assert.equal(ui.request.outcome, 'completed')
    assert.equal(ui.request.phase, 'idle')
    assert.equal(ui.request.tools.length, 1)
    assert.equal(ui.request.tools[0].status, 'completed')
    assert.ok(ui.request.requestId.startsWith('agy-req-'))
  } finally {
    await h.commands.get('agy').handler('off', h.ctx)
    h.cleanup()
  }
})

test('UI API v2: cancellation and session shutdown share one finalization guard', async () => {
  let capturedListener
  let releasePrompt
  const promptPromise = new Promise((resolve) => {
    releasePrompt = resolve
  })
  const client = createFakeClient(async ({ listener }) => {
    capturedListener = listener
    listener.onUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-cancel',
      title: 'run_command sleep',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { CommandLine: 'sleep 10' },
    })
    await promptPromise
    return { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }
  })
  const h = createHarness(client)
  try {
    await h.commands.get('agy').handler('on', h.ctx)
    const provider = h.providers.get(PROVIDER_ID)
    const stream = provider.streamSimple(
      { id: 'claude-4-5-sonnet', provider: PROVIDER_ID, api: 'agy-native' },
      { messages: [{ role: 'user', content: 'run a long tool' }] },
      { signal: AbortSignal.timeout(60_000) },
    )
    const drain = (async () => {
      for await (const _ev of stream) {
        // drain
      }
    })()
    await new Promise((resolve) => setTimeout(resolve, 30))

    // Cancel and shut down concurrently.
    await h.commands.get('agy').handler('stop', h.ctx)
    await h.events.get('session_shutdown')[0](
      { type: 'session_shutdown', reason: 'reload' },
      h.ctx,
    )
    releasePrompt()
    await drain

    const toolEntries = h.entries.filter((e) => e.type === TOOLS_ENTRY)
    assert.equal(
      toolEntries.length,
      1,
      'the terminal record must be appended exactly once',
    )
    const ui = toolEntries[0].data.ui
    assert.equal(ui.apiVersion, 2)
    assert.ok(
      ['cancelled', 'interrupted'].includes(ui.request.outcome),
      `unexpected outcome ${ui.request.outcome}`,
    )
    assert.equal(ui.request.tools[0].status, ui.request.outcome)
  } finally {
    h.cleanup()
  }
})

test('Native renderer shows truncation, canonical waiting copy, and warning colour for cancellation', () => {
  const themeCalls = []
  const theme = {
    fg(token, text) {
      themeCalls.push({ token, text })
      return `<${token}:${text}>`
    },
    bold(text) { return text },
  }
  const render = (request) => renderToolsEntry({
    modelId: 'synth-model',
    mode: 'default',
    toolCalls: [],
    durationMs: 0,
    ui: { apiVersion: 2, request },
  }, { expanded: true, isPartial: false }, theme)

  const waiting = render({
    requestId: 'req-synth-waiting-render',
    boundaryEntryId: null,
    revision: 1,
    outcome: 'running',
    phase: 'waiting_answer',
    tools: [{
      toolCallId: 'call-synth-render',
      order: 0,
      segment: 0,
      afterContentIndex: -1,
      toolName: 'bash',
      args: {},
      status: 'completed',
      outputText: 'partial output',
      outputTruncated: true,
    }],
  })
  const waitingText = waiting.render(100).join('\n')
  assert.match(waitingText, /Waiting for answer/)
  assert.match(waitingText, /output truncated/)

  themeCalls.length = 0
  const cancelled = render({
    requestId: 'req-synth-cancelled-render',
    boundaryEntryId: null,
    revision: 1,
    outcome: 'cancelled',
    phase: 'idle',
    tools: [{
      toolCallId: 'call-synth-cancelled',
      order: 0,
      segment: 0,
      afterContentIndex: -1,
      toolName: 'bash',
      args: {},
      status: 'cancelled',
    }],
  })
  const cancelledText = cancelled.render(100).join('\n')
  assert.match(cancelledText, /Cancelled/)
  assert.ok(themeCalls.some((call) => call.token === 'warning'), 'cancelled status dot uses warning colour')
})

test('UI API v2: shutdown without a user cancellation finalizes as interrupted', async () => {
  let releasePrompt
  const promptPromise = new Promise((resolve) => {
    releasePrompt = resolve
  })
  const client = createFakeClient(async ({ listener }) => {
    listener.onUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-interrupted',
      title: 'run_command wait',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { CommandLine: 'wait' },
    })
    await promptPromise
    return { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }
  })
  const h = createHarness(client)
  try {
    await h.commands.get('agy').handler('on', h.ctx)
    const provider = h.providers.get(PROVIDER_ID)
    const stream = provider.streamSimple(
      { id: 'claude-4-5-sonnet', provider: PROVIDER_ID, api: 'agy-native' },
      { messages: [{ role: 'user', content: 'wait for shutdown' }] },
      {},
    )
    const drain = (async () => {
      for await (const _ev of stream) {
        // drain
      }
    })()
    await new Promise((resolve) => setTimeout(resolve, 20))
    await h.events.get('session_shutdown')[0](
      { type: 'session_shutdown', reason: 'reload' },
      h.ctx,
    )
    const toolEntries = h.entries.filter((entry) => entry.type === TOOLS_ENTRY)
    assert.equal(toolEntries.length, 1)
    assert.equal(toolEntries[0].data.ui.request.outcome, 'interrupted')
    assert.equal(toolEntries[0].data.ui.request.tools[0].status, 'interrupted')
    releasePrompt()
    await drain
  } finally {
    h.cleanup()
  }
})

function createModelRefreshHarness() {
  const requests = []
  const client = createFakeClient(async () => ({ stopReason: 'end_turn' }))
  const originalNewSession = client.newSession.bind(client)
  let newSessionCount = 0
  client.newSession = (...args) => {
    newSessionCount++
    return originalNewSession(...args)
  }
  const h = createHarness(client, {
    runCommand: (argv) => argv[1] !== 'models'
      ? Promise.resolve({ code: 0, stdout: '', stderr: '' })
      : new Promise((resolve, reject) => requests.push({ resolve, reject })),
  })
  const command = (args) => h.commands.get('agy').handler(args, h.ctx)
  const dispatch = async (type, event = {}) => {
    for (const handler of h.events.get(type) ?? []) await handler({ type, ...event }, h.ctx)
  }
  return { h, requests, command, dispatch, getNewSessionCount: () => newSessionCount }
}

const synthModelOutput = { code: 0, stdout: 'synth-model\tSynthetic model\n', stderr: '' }
const nextTick = () => new Promise((resolve) => setImmediate(resolve))

test('/agy on refreshes at enable and coalesces concurrent repeat calls without replacing ACP', async () => {
  const { h, requests, command, getNewSessionCount } = createModelRefreshHarness()
  try {
    let enabled = false
    const first = command('on').then(() => { enabled = true })
    await nextTick()
    assert.equal(requests.length, 1)
    assert.equal(enabled, false)
    assert.equal(getNewSessionCount(), 1, 'ACP warms up while the directory refresh is pending')
    requests[0].resolve(synthModelOutput)
    await first
    assert.equal(enabled, true)

    const model = h.ctx.model
    const a = command('on')
    const b = command('on')
    await nextTick()
    assert.equal(requests.length, 2)
    requests[1].reject(new Error('synthetic timeout'))
    await Promise.all([a, b])
    assert.equal(getNewSessionCount(), 1)
    assert.equal(h.ctx.model, model)
    assert.ok(h.notifications.some(({ text }) => /Keeping the last successful list/.test(text)))
  } finally {
    await command('off')
    h.cleanup()
  }
})

test('/agy on drops results across branch switch and off without clearing a newer refresh', async () => {
  const { h, requests, command, dispatch } = createModelRefreshHarness()
  try {
    const old = command('on')
    await nextTick()
    await dispatch('session_tree')
    const current = command('on')
    await nextTick()
    assert.equal(requests.length, 2)
    requests[0].resolve(synthModelOutput)
    await old
    const joined = command('on')
    await nextTick()
    assert.equal(requests.length, 2, 'the old task must not clear the newer in-flight query')
    requests[1].resolve({ code: 0, stdout: 'invalid synthetic output', stderr: '' })
    await Promise.all([current, joined])
    assert.ok(h.notifications.some(({ text }) => /No verified list is available/.test(text)))

    const pendingOff = command('on')
    await nextTick()
    assert.equal(requests.length, 3)
    await command('off')
    requests[2].resolve(synthModelOutput)
    await pendingOff
    assert.equal(h.notifications.some(({ text }) => /AGY model list refreshed/.test(text)), false)
  } finally {
    await command('off')
    h.cleanup()
  }
})

test('session-start refresh does not delay the Visor ready event or query twice for /agy on', async () => {
  const { h, requests, command, dispatch } = createModelRefreshHarness()
  try {
    let ready = 0
    h.pi.events.on('pi-agy-native:ui-ready:v2', () => { ready++ })
    h.ctx.newSession = async () => {
      await dispatch('session_shutdown', { reason: 'new' })
      await dispatch('session_start', { reason: 'new' })
      return { cancelled: false }
    }
    let commandDone = false
    const on = command('on').then(() => { commandDone = true })
    await nextTick()
    assert.equal(ready, 1)
    assert.equal(requests.length, 1)
    assert.equal(commandDone, false)
    requests[0].resolve(synthModelOutput)
    await on
    assert.equal(commandDone, true)
    assert.equal(requests.length, 1)
  } finally {
    delete h.ctx.newSession
    await command('off')
    h.cleanup()
  }
})

test('UI API v2: segments and afterContentIndex anchors follow thinking/text/tool flow', async () => {
  const client = createFakeClient(async ({ listener }) => {
    // 0: thinking
    listener.onUpdate({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'plan' },
    })
    // 1: text_1
    listener.onUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'step 1' },
    })
    // tool_1, tool_2 -> segment 0, afterContentIndex 1
    listener.onUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tool-1',
      title: 'read a.ts',
      kind: 'read',
      status: 'in_progress',
    })
    listener.onUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tool-2',
      title: 'read b.ts',
      kind: 'read',
      status: 'in_progress',
    })
    // 2: thinking (must NOT increment segment)
    listener.onUpdate({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'more thought' },
    })
    // tool_3 -> segment 0, afterContentIndex 2
    listener.onUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tool-3',
      title: 'read c.ts',
      kind: 'read',
      status: 'in_progress',
    })
    // 3: text_2 (visible text -> next new tool increments segment)
    listener.onUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'part A ' },
    })
    // late tool_call_update for tool_1 during text_2 must NOT split text_2 or alter anchor
    listener.onUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tool-1',
      status: 'completed',
      rawOutput: { output: 'done-1', exitCode: 0 },
    })
    listener.onUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'part B' },
    })
    // tool_4 -> segment 1, afterContentIndex 3
    listener.onUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tool-4',
      title: 'read d.ts',
      kind: 'read',
      status: 'completed',
    })
    // 4: text_3 (must start a new content block)
    listener.onUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'final' },
    })
    return { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }
  })
  const h = createHarness(client)
  try {
    await h.commands.get('agy').handler('on', h.ctx)
    const provider = h.providers.get(PROVIDER_ID)
    const stream = provider.streamSimple(
      { id: 'claude-4-5-sonnet', provider: PROVIDER_ID, api: 'agy-native' },
      { messages: [{ role: 'user', content: 'run sequence' }] },
      {},
    )
    let doneMessage
    for await (const ev of stream) {
      if (ev.type === 'done') doneMessage = ev.message
    }
    assert.ok(doneMessage)
    assert.deepEqual(
      doneMessage.content.map((b) => (b.type === 'text' ? ['text', b.text] : ['thinking', b.thinking])),
      [
        ['thinking', 'plan'],
        ['text', 'step 1'],
        ['thinking', 'more thought'],
        ['text', 'part A part B'],
        ['text', 'final'],
      ],
    )
    // Assistant content blocks must not be polluted with UI anchor metadata.
    for (const block of doneMessage.content) {
      assert.equal('segment' in block, false)
      assert.equal('afterContentIndex' in block, false)
    }

    const toolEntries = h.entries.filter((e) => e.type === TOOLS_ENTRY)
    assert.equal(toolEntries.length, 1)
    assert.equal(toolEntries[0].data.ui.apiVersion, 2)
    const byId = new Map(toolEntries[0].data.ui.request.tools.map((t) => [t.toolCallId, t]))
    assert.deepEqual(
      [byId.get('tool-1').segment, byId.get('tool-1').afterContentIndex],
      [0, 1],
    )
    assert.deepEqual(
      [byId.get('tool-2').segment, byId.get('tool-2').afterContentIndex],
      [0, 1],
    )
    assert.deepEqual(
      [byId.get('tool-3').segment, byId.get('tool-3').afterContentIndex],
      [0, 2],
    )
    assert.deepEqual(
      [byId.get('tool-4').segment, byId.get('tool-4').afterContentIndex],
      [1, 3],
    )
    assert.equal(byId.get('tool-1').status, 'completed')
    assert.equal(byId.get('tool-1').outputText, 'done-1')
  } finally {
    await h.commands.get('agy').handler('off', h.ctx)
    h.cleanup()
  }
})

test('UI API v2: tool before any text anchors at segment 0 / afterContentIndex -1, and whitespace text does not increment segment', async () => {
  const client = createFakeClient(async ({ listener }) => {
    listener.onUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tool-first',
      title: 'run ls',
      kind: 'execute',
      status: 'completed',
    })
    // Whitespace-only text block must NOT trigger segment increment.
    listener.onUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '   \n\t  ' },
    })
    listener.onUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tool-after-ws',
      title: 'run pwd',
      kind: 'execute',
      status: 'completed',
    })
    // Visible text followed by another tool increments segment to 1.
    listener.onUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'ok' },
    })
    listener.onUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tool-after-text',
      title: 'run date',
      kind: 'execute',
      status: 'completed',
    })
    return { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }
  })
  const h = createHarness(client)
  try {
    await h.commands.get('agy').handler('on', h.ctx)
    const provider = h.providers.get(PROVIDER_ID)
    const stream = provider.streamSimple(
      { id: 'claude-4-5-sonnet', provider: PROVIDER_ID, api: 'agy-native' },
      { messages: [{ role: 'user', content: 'run edge cases' }] },
      {},
    )
    for await (const _ev of stream) {
      // drain
    }
    const toolEntries = h.entries.filter((e) => e.type === TOOLS_ENTRY)
    assert.equal(toolEntries.length, 1)
    const tools = toolEntries[0].data.ui.request.tools
    assert.deepEqual(
      tools.map((t) => [t.toolCallId, t.segment, t.afterContentIndex]),
      [
        ['tool-first', 0, -1],
        ['tool-after-ws', 0, 0],
        ['tool-after-text', 1, 1],
      ],
    )
  } finally {
    await h.commands.get('agy').handler('off', h.ctx)
    h.cleanup()
  }
})

function createDirectoryPickerHarness(initialRows, familyNames = ['Synthetic Alpha', 'Synthetic Beta']) {
  const client = createFakeClient(async () => ({ stopReason: 'end_turn' }))
  const calls = []
  let rows = initialRows
  let supported = ['high']
  client.newSession = async () => ({
    sessionId: 'sess-synth-picker',
    models: { availableModels: [
      { modelId: 'synth-alpha-high', name: 'Synthetic ACP Alpha' },
      { modelId: 'synth-alpha-low', name: 'Synthetic ACP Alpha (Low)' },
      { modelId: 'synth-beta', name: 'Synthetic ACP Beta' },
    ] },
    configOptions: [{ id: 'model', currentValue: 'synth-beta', options: [
      { value: 'synth-alpha', name: familyNames[0] },
      { value: 'synth-beta', name: familyNames[1] },
    ] }],
  })
  client.setConfigOption = async (_sid, id, value) => {
    calls.push({ id, value })
    if (id === 'model') return [{ id, currentValue: value }, {
      id: 'thought_level', options: supported.map((value) => ({ value })),
    }]
    return [{ id, currentValue: value }]
  }
  const h = createHarness(client, {
    runCommand: async ([, sub]) => ({ code: 0, stdout: sub === 'models' ? rows : '', stderr: '' }),
  })
  const agy = h.commands.get('agy')
  const command = (args) => agy.handler(args, h.ctx)
  return {
    h, agy, command, calls,
    updateRows: (next) => { rows = next },
    updateEfforts: (next) => { supported = next },
  }
}

test('/agy model and Tab show each refreshed ACP family once without selecting an effort', async () => {
  const { h, agy, command, calls, updateRows } = createDirectoryPickerHarness(
    'synth-alpha-high\tSynthetic Alpha (High)\nsynth-alpha-low\tSynthetic Alpha (Low)\nsynth-beta\tSynthetic Beta\n',
  )
  try {
    await command('on')
    await nextTick()
    assert.deepEqual(agy.getArgumentCompletions('model synth'), [
      { value: 'model synth-alpha', label: 'Synthetic Alpha', description: 'synth-alpha' },
      { value: 'model synth-beta', label: 'Synthetic Beta', description: 'synth-beta' },
    ])
    h.ctx.ui.select = async (_title, labels) => {
      assert.deepEqual(labels, ['Synthetic Alpha', 'Synthetic Beta'])
      return labels[0]
    }
    const previousEffort = h.ctx.thinkingLevel
    calls.length = 0
    await command('model')
    assert.equal(h.ctx.model.id, 'synth-alpha', 'Pi keeps the family ID')
    assert.equal(h.ctx.thinkingLevel, previousEffort)
    assert.deepEqual(calls, [{ id: 'model', value: 'synth-alpha' }])
    h.pi.setThinkingLevel('high')
    h.events.get('thinking_level_select')[0]({ level: 'high' }, h.ctx)
    await nextTick()
    assert.ok(calls.some(({ id, value }) => id === 'thought_level' && value === 'high'))

    updateRows('synth-beta\tSynthetic Beta Renamed\n')
    await command('on')
    assert.deepEqual(agy.getArgumentCompletions('model synth').map(({ label }) => label), ['Synthetic Beta'])
    calls.length = 0
    await command('model synth-alpha-high')
    assert.equal(calls.length, 0)
    assert.equal(h.ctx.model.id, 'synth-alpha', 'refresh does not silently change the current model')
  } finally {
    await command('off')
    h.cleanup()
  }
})

test('/agy model selects the second of two same-name models by ID, not label', async () => {
  const { h, command, calls } = createDirectoryPickerHarness(
    'synth-alpha-high\tSynthetic Variant\nsynth-beta\tSynthetic Standalone\n',
    ['Synthetic Duplicate', 'Synthetic Duplicate'],
  )
  try {
    await command('on')
    await nextTick()
    h.ctx.ui.select = async () => assert.fail('string dialog cannot disambiguate identical labels')
    h.ctx.ui.custom = (factory) => new Promise((resolve) => {
      const picker = factory({}, h.ctx.ui.theme, {}, resolve)
      const rendered = picker.render(100).join('\n')
      assert.equal((rendered.match(/Synthetic Duplicate/g) ?? []).length, 2)
      assert.doesNotMatch(rendered, /synth-alpha-high|synth-beta/)
      picker.handleInput('\x1b[B')
      picker.handleInput('\r')
    })
    calls.length = 0
    await command('model')
    assert.equal(h.ctx.model.id, 'synth-beta')
    assert.deepEqual(calls, [{ id: 'model', value: 'synth-beta' }])
  } finally {
    await command('off')
    h.cleanup()
  }
})

test('/agy model does not commit a choice if ACP does not offer that effort', async () => {
  const { h, command, calls, updateEfforts } = createDirectoryPickerHarness(
    'synth-alpha-high\tSynthetic Alpha (High)\nsynth-beta\tSynthetic Beta\n',
  )
  try {
    await command('on')
    await nextTick()
    await command('model synth-beta')
    updateEfforts(['low'])
    calls.length = 0
    h.notifications.length = 0
    await command('model synth-alpha high')
    assert.equal(h.ctx.model.id, 'synth-beta')
    assert.ok(!calls.some(({ id, value }) => id === 'thought_level' && value === 'high'))
    assert.ok(h.notifications.some(({ text }) => /did not confirm/.test(text)))
    assert.ok(!h.notifications.some(({ text }) => /switched to/.test(text)))
  } finally {
    await command('off')
    h.cleanup()
  }
})

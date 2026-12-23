import test from 'node:test'
import assert from 'node:assert/strict'
import { renderToolsEntry } from '../src/render.ts'

const legacy = [{
  id: 'call-synth-legacy', name: 'run_command', title: 'synthetic legacy command',
  status: 'completed', outputText: 'synthetic legacy output',
}]
const tool = {
  toolCallId: 'call-synth-v2', order: 0, segment: 0, afterContentIndex: 0, toolName: 'bash', args: {},
  status: 'cancelled', outputText: 'synthetic v2 output', outputTruncated: true,
}
const request = {
  requestId: 'req-synth-render', boundaryEntryId: null, revision: 1,
  outcome: 'cancelled', phase: 'idle', tools: [tool],
}
const theme = {
  fg: (role, text) => `<${role}:${text}>`,
  bold: (text) => text,
}
function render(data, expanded) {
  const component = renderToolsEntry(data, { expanded, isPartial: false }, theme)
  return component?.render(240).join('\n')
}
const base = { modelId: 'synth-model', mode: 'default', toolCalls: legacy }

for (const expanded of [false, true]) {
  for (const [name, ui] of [
    ['empty request', { apiVersion: 2, request: {} }],
    ['non-array tools', { apiVersion: 2, request: { ...request, tools: {} } }],
    ['damaged member', { apiVersion: 2, request: { ...request, tools: [null] } }],
    ['incomplete member', { apiVersion: 2, request: { ...request, tools: [{}] } }],
    ['missing segment', { apiVersion: 2, request: { ...request, tools: [{ ...tool, segment: undefined }] } }],
    ['invalid afterContentIndex', { apiVersion: 2, request: { ...request, tools: [{ ...tool, afterContentIndex: -2 }] } }],
    ['v1 version', { apiVersion: 1, request }],
    ['unknown version', { apiVersion: 99, request }],
  ]) {
    test(`renderer falls back to visible legacy: ${name}, expanded=${expanded}`, () => {
      const text = render({ ...base, ui }, expanded)
      assert.match(text, /run_command/)
      if (expanded) assert.match(text, /synthetic legacy output/)
      assert.doesNotMatch(text, /synthetic v2 output|Cancelled|output truncated/)
      assert.match(text, /<success:●>/)
    })
  }

  test(`renderer discards malformed request phase metadata, expanded=${expanded}`, () => {
    const text = render({ ...base, ui: { apiVersion: 2, request: {
      ...request, phase: 'waiting_permission', phaseDetail: 'synth-invalid-detail', tools: [null],
    } } }, expanded)
    assert.match(text, /run_command/)
    if (expanded) assert.match(text, /synthetic legacy output/)
    assert.doesNotMatch(text, /Waiting for permission|synth-invalid-detail|Cancelled/)
  })

  test(`renderer safely omits unusable content, expanded=${expanded}`, () => {
    for (const toolCalls of [undefined, null, {}, [], [null, {}]]) {
      assert.equal(render({ ...base, toolCalls, ui: { apiVersion: 2, request: {} } }, expanded), undefined)
    }
    assert.equal(render(undefined, expanded), undefined)
  })

  test(`renderer preserves valid v2 priority and cancelled warning, expanded=${expanded}`, () => {
    const text = render({ ...base, ui: { apiVersion: 2, request } }, expanded)
    assert.match(text, /bash/)
    assert.match(text, /Cancelled/)
    assert.match(text, /<warning:●>/)
    assert.doesNotMatch(text, /run_command|synthetic legacy output/)
    if (expanded) {
      assert.match(text, /synthetic v2 output/)
      assert.match(text, /output truncated/)
    }
  })

  test(`valid v2 empty tools does not resurrect legacy, expanded=${expanded}`, () => {
    assert.equal(render({ ...base, ui: { apiVersion: 2, request: {
      ...request, tools: [],
    } } }, expanded), undefined)
  })

  for (const [phase, label] of [
    ['waiting_answer', 'Waiting for answer'],
    ['waiting_permission', 'Waiting for permission'],
  ]) {
    test(`valid v2 keeps ${phase}, expanded=${expanded}`, () => {
      const text = render({ ...base, ui: { apiVersion: 2, request: {
        ...request, outcome: 'running', phase, phaseDetail: 'synthetic detail',
      } } }, expanded)
      assert.ok(text.includes(label))
      assert.match(text, /synthetic detail/)
      assert.doesNotMatch(text, /run_command/)
    })
  }
}

test('renderer groups expanded v2 tools by segment when multiple segments exist', () => {
  const segmentedRequest = {
    ...request,
    outcome: 'completed',
    tools: [
      { ...tool, toolCallId: 'c1', order: 0, segment: 0, afterContentIndex: 0, status: 'completed' },
      { ...tool, toolCallId: 'c2', order: 1, segment: 1, afterContentIndex: 2, toolName: 'read', status: 'completed' },
    ],
  }
  const text = render({ ...base, ui: { apiVersion: 2, request: segmentedRequest } }, true)
  assert.match(text, /segment 1/)
  assert.match(text, /segment 2/)
  assert.match(text, /bash/)
  assert.match(text, /read/)
})

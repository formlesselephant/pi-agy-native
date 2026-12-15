import test from 'node:test'
import assert from 'node:assert/strict'
import { renderToolsEntry } from '../src/render.ts'

const legacy = [{
  id: 'call-synth-legacy', name: 'run_command', title: 'synthetic legacy command',
  status: 'completed', outputText: 'synthetic legacy output',
}]
const tool = {
  toolCallId: 'call-synth-v1', order: 0, toolName: 'bash', args: {},
  status: 'cancelled', outputText: 'synthetic v1 output', outputTruncated: true,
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
    ['empty request', { apiVersion: 1, request: {} }],
    ['non-array tools', { apiVersion: 1, request: { ...request, tools: {} } }],
    ['damaged member', { apiVersion: 1, request: { ...request, tools: [null] } }],
    ['incomplete member', { apiVersion: 1, request: { ...request, tools: [{}] } }],
    ['unknown version', { apiVersion: 99, request }],
  ]) {
    test(`renderer falls back to visible legacy: ${name}, expanded=${expanded}`, () => {
      const text = render({ ...base, ui }, expanded)
      assert.match(text, /run_command/)
      if (expanded) assert.match(text, /synthetic legacy output/)
      assert.doesNotMatch(text, /synthetic v1 output|Cancelled|output truncated/)
      assert.match(text, /<success:●>/)
    })
  }

  test(`renderer discards malformed request phase metadata, expanded=${expanded}`, () => {
    const text = render({ ...base, ui: { apiVersion: 1, request: {
      ...request, phase: 'waiting_permission', phaseDetail: 'synth-invalid-detail', tools: [null],
    } } }, expanded)
    assert.match(text, /run_command/)
    if (expanded) assert.match(text, /synthetic legacy output/)
    assert.doesNotMatch(text, /Waiting for permission|synth-invalid-detail|Cancelled/)
  })

  test(`renderer safely omits unusable content, expanded=${expanded}`, () => {
    for (const toolCalls of [undefined, null, {}, [], [null, {}]]) {
      assert.equal(render({ ...base, toolCalls, ui: { apiVersion: 1, request: {} } }, expanded), undefined)
    }
    assert.equal(render(undefined, expanded), undefined)
  })

  test(`renderer preserves valid v1 priority and cancelled warning, expanded=${expanded}`, () => {
    const text = render({ ...base, ui: { apiVersion: 1, request } }, expanded)
    assert.match(text, /bash/)
    assert.match(text, /Cancelled/)
    assert.match(text, /<warning:●>/)
    assert.doesNotMatch(text, /run_command|synthetic legacy output/)
    if (expanded) {
      assert.match(text, /synthetic v1 output/)
      assert.match(text, /output truncated/)
    }
  })

  test(`valid v1 empty tools does not resurrect legacy, expanded=${expanded}`, () => {
    assert.equal(render({ ...base, ui: { apiVersion: 1, request: {
      ...request, tools: [],
    } } }, expanded), undefined)
  })

  for (const [phase, label] of [
    ['waiting_answer', 'Waiting for answer'],
    ['waiting_permission', 'Waiting for permission'],
  ]) {
    test(`valid v1 keeps ${phase}, expanded=${expanded}`, () => {
      const text = render({ ...base, ui: { apiVersion: 1, request: {
        ...request, outcome: 'running', phase, phaseDetail: 'synthetic detail',
      } } }, expanded)
      assert.ok(text.includes(label))
      assert.match(text, /synthetic detail/)
      assert.doesNotMatch(text, /run_command/)
    })
  }
}

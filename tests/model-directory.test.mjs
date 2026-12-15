import test from 'node:test'
import assert from 'node:assert/strict'
import {
  AgyModelDirectory,
  buildAcpModelSelections,
  parseAgyModelsOutput,
  readAcpModelListings,
} from '../src/model-directory.ts'

test('CLI directory preserves AGY labels and order, including duplicate names', () => {
  assert.deepEqual(parseAgyModelsOutput(
    'synth-alpha-high\tSynth Alpha (High)\r\nsynth-beta\t合成模型\r\n' +
    'synth-gamma\t合成模型\r\nsynth-delta\t  Synth Delta  \r\nsynth-no-name\t\r\n',
  ), [
    { id: 'synth-alpha-high', name: 'Synth Alpha (High)' },
    { id: 'synth-beta', name: '合成模型' },
    { id: 'synth-gamma', name: '合成模型' },
    { id: 'synth-delta', name: '  Synth Delta  ' },
    { id: 'synth-no-name', name: 'synth-no-name' },
  ])
})

test('blank, malformed, or duplicate-ID CLI responses do not become a directory', () => {
  for (const output of ['', '\r\n ', 'unexpected heading\nsynth-a\tA',
    'synth-a\tA\nsynth-a\tB', 'synth-a\tA\textra', 'synth-a\t\x1b[31mA']) {
    assert.equal(parseAgyModelsOutput(output), undefined)
  }
})

test('ACP directory distinguishes missing, malformed, and authoritative empty lists', () => {
  assert.equal(readAcpModelListings(undefined), undefined)
  assert.equal(readAcpModelListings([{ modelId: 'synth-a' }, null]), undefined)
  assert.deepEqual(readAcpModelListings([]), [])
  assert.deepEqual(readAcpModelListings([{ modelId: 'synth-a' }]), [
    { id: 'synth-a', name: 'synth-a' },
  ])
})

test('directory replaces old candidates atomically, retaining them on failure', () => {
  const directory = new AgyModelDirectory()
  assert.equal(directory.snapshot, undefined)
  assert.equal(directory.replace(undefined), false)
  const original = [{ id: 'synth-old', name: 'Old synthetic model' }]
  assert.equal(directory.replace(original), true)
  const snapshot = directory.snapshot
  original[0].name = 'mutated'
  assert.equal(snapshot[0].name, 'Old synthetic model')
  assert.equal(directory.replace(parseAgyModelsOutput('bad output')), false)
  assert.equal(directory.snapshot, snapshot)
  assert.equal(directory.replace(parseAgyModelsOutput('synth-new\tNew synthetic model')), true)
  assert.deepEqual(directory.snapshot.map((model) => model.id), ['synth-new'])
  assert.equal(directory.replace(readAcpModelListings([])), true)
  assert.deepEqual(directory.snapshot, [])
})

test('ACP selections respect advertised variants and prefer direct IDs over inferred families', () => {
  const availableModels = [
    'synth-family-xhigh', 'synth-family-low', 'synth-direct-high',
    'synth-missing-family-medium', 'synth-family-max',
  ].map((modelId) => ({ modelId, name: 'Synthetic Model' }))
  const configOptions = [{ id: 'model', options: [
    ...['synth-family', 'synth-direct', 'synth-direct-high'].map((value) => ({ value })),
  ] }]
  const targets = buildAcpModelSelections({ models: { availableModels }, configOptions })
  assert.deepEqual(targets.get('synth-family-xhigh'), { modelId: 'synth-family', effort: 'xhigh' })
  assert.deepEqual(targets.get('synth-family-low'), { modelId: 'synth-family', effort: 'low' })
  assert.deepEqual(targets.get('synth-direct-high'), { modelId: 'synth-direct-high' })
  for (const id of ['synth-missing-family-medium', 'synth-family-high', 'synth-family-max', 'synth-family']) {
    assert.equal(targets.has(id), false)
  }
  assert.equal(buildAcpModelSelections({ configOptions }).size, 0)
  assert.equal(buildAcpModelSelections({ models: { availableModels } }).size, 0)
})

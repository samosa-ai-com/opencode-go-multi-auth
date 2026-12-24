import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  MAX_TOOL_NAME,
  shortenToolName,
  restoreToolName,
  buildToolNameReverseMap,
} from '../dist/proxy/tool-names.js'

// 89 characters, the length from the upstream's `got 89` rejection.
const LONG = 'mcp__plugin_atlassian_atlassian__search_confluence_pages_using_cql_across_all_spaces_v1_2'
// Pinned literal: the shortened form is part of the contract (same name, same result, every turn).
const LONG_SHORT = 'mcp__plugin_atlassian_atlassian__search_confluence_page_8b7adaf6'

// Independent of the module under test, so a broken shortenToolName cannot make a test pass.
const expectedShort = (name) => `${name.slice(0, 55)}_${createHash('sha256').update(name).digest('hex').slice(0, 8)}`
const named = (length) => 'mcp__'.padEnd(length, 'n').slice(0, length)
// Same 55-character prefix as each other, different tail.
const sharedPrefix = 'mcp__plugin_atlassian_atlassian__search_confluence_page'.slice(0, 55)
const sibling = (tail) => sharedPrefix + tail.repeat(34)

test('the fixture names are what the tests say they are', () => {
  assert.equal(MAX_TOOL_NAME, 64)
  assert.equal(LONG.length, 89)
  assert.equal(sharedPrefix.length, 55)
  assert.equal(sibling('a').length, 89)
  assert.equal(expectedShort(LONG), LONG_SHORT)
})

// ---- shortenToolName -----------------------------------------------------

test('shortenToolName leaves names of 0, 1, 63 and 64 characters unchanged', () => {
  for (const length of [0, 1, 63, 64]) {
    const name = named(length)
    assert.equal(name.length, length)
    assert.equal(shortenToolName(name), name)
  }
})

test('shortenToolName turns a 65 and an 89 character name into exactly 64 characters', () => {
  for (const name of [named(65), LONG]) {
    const short = shortenToolName(name)
    assert.equal(short.length, 64)
    assert.equal(short, expectedShort(name))
    assert.equal(short.slice(0, 55), name.slice(0, 55))
    assert.equal(short[55], '_')
    assert.match(short.slice(56), /^[0-9a-f]{8}$/)
  }
})

test('shortenToolName pins the exact result for a known name', () => {
  assert.equal(shortenToolName(LONG), LONG_SHORT)
})

test('shortenToolName is deterministic', () => {
  assert.equal(shortenToolName(LONG), shortenToolName(LONG))
  assert.equal(shortenToolName(LONG), shortenToolName(LONG.split('').join('')))
})

test('two different 89 character names that share a 55 character prefix stay distinct', () => {
  const a = sibling('a')
  const b = sibling('b')
  assert.equal(a.slice(0, 55), b.slice(0, 55))
  const shortA = shortenToolName(a)
  const shortB = shortenToolName(b)
  assert.equal(shortA.length, 64)
  assert.equal(shortB.length, 64)
  assert.notEqual(shortA, shortB)
  assert.equal(shortA, expectedShort(a))
  assert.equal(shortB, expectedShort(b))
})

test('shortenToolName passes a value that is not a string through untouched', () => {
  const object = { name: LONG }
  assert.equal(shortenToolName(undefined), undefined)
  assert.equal(shortenToolName(null), null)
  assert.equal(shortenToolName(7), 7)
  assert.equal(shortenToolName(object), object)
})

// ---- buildToolNameReverseMap --------------------------------------------

test('reverse map: finds Anthropic names in tools, tool_choice and tool_use blocks', () => {
  const inTools = sibling('t')
  const inChoice = sibling('c')
  const inToolUse = sibling('u')
  const map = buildToolNameReverseMap({
    tools: [
      { name: inTools, input_schema: { type: 'object' } },
      { name: 'Bash', input_schema: { type: 'object' } },
    ],
    tool_choice: { type: 'tool', name: inChoice },
    messages: [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [{ type: 'text', text: 'x' }, { type: 'tool_use', id: 'toolu_1', name: inToolUse, input: {} }] },
    ],
  })
  assert.deepEqual(map, new Map([
    [expectedShort(inTools), inTools],
    [expectedShort(inChoice), inChoice],
    [expectedShort(inToolUse), inToolUse],
  ]))
})

test('reverse map: finds chat/completions names in tools, tool_choice, tool_calls and function messages', () => {
  const inTools = sibling('t')
  const inChoice = sibling('c')
  const inToolCalls = sibling('l')
  const inFunctionMessage = sibling('f')
  const map = buildToolNameReverseMap({
    tools: [{ type: 'function', function: { name: inTools, parameters: { type: 'object' } } }],
    tool_choice: { type: 'function', function: { name: inChoice } },
    messages: [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: inToolCalls, arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
      { role: 'function', name: inFunctionMessage, content: 'legacy' },
    ],
  })
  assert.deepEqual(map, new Map([
    [expectedShort(inTools), inTools],
    [expectedShort(inChoice), inChoice],
    [expectedShort(inToolCalls), inToolCalls],
    [expectedShort(inFunctionMessage), inFunctionMessage],
  ]))
})

test('reverse map: names of 64 characters or fewer are not recorded', () => {
  const sixtyFour = named(64)
  const map = buildToolNameReverseMap({
    tools: [{ name: sixtyFour }, { type: 'function', function: { name: sixtyFour } }],
    tool_choice: { type: 'tool', name: sixtyFour },
    messages: [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: sixtyFour, input: {} }] },
      { role: 'assistant', tool_calls: [{ id: 'b', type: 'function', function: { name: sixtyFour, arguments: '{}' } }] },
      { role: 'function', name: sixtyFour, content: 'x' },
    ],
  })
  assert.equal(map.size, 0)
  assert.deepEqual(buildToolNameReverseMap({ tools: [{ name: named(65) }] }), new Map([[expectedShort(named(65)), named(65)]]))
})

test('reverse map: the same long name in several places is one entry', () => {
  const map = buildToolNameReverseMap({
    tools: [{ name: LONG }],
    tool_choice: { type: 'tool', name: LONG },
    messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: LONG, input: {} }] }],
  })
  assert.deepEqual(map, new Map([[LONG_SHORT, LONG]]))
})

test('reverse map: malformed input gives an empty map and never throws', () => {
  const hostile = new Proxy({}, { get() { throw new Error('boom') } })
  const inputs = [
    undefined, null, 'text', 42, true, [], [LONG], {}, hostile,
    { tools: 'x', tool_choice: 'auto', messages: 'y' },
    { tools: [null, 1, 'a', [], {}, { name: 5 }, { function: null }, { function: { name: 7 } }] },
    { tool_choice: { type: 'tool' } },
    { tool_choice: { type: 'tool', name: 12 } },
    { tool_choice: { function: 'x' } },
    { messages: [null, 7, 'm', [], {}, { content: 'str' }, { content: [null, 1, 'x', { type: 'tool_use' }, { type: 'tool_use', name: 5 }] }] },
    { messages: [{ tool_calls: 'x' }, { tool_calls: [null, 3, {}, { function: null }, { function: { name: 9 } }] }, { role: 'function' }, { role: 'function', name: 4 }] },
  ]
  for (const input of inputs) {
    let map
    assert.doesNotThrow(() => { map = buildToolNameReverseMap(input) })
    assert.ok(map instanceof Map)
    assert.equal(map.size, 0)
  }
})

// ---- restoreToolName -----------------------------------------------------

test('restoreToolName maps a shortened name back and passes a miss through unchanged', () => {
  const map = buildToolNameReverseMap({ tools: [{ name: LONG }] })
  assert.equal(restoreToolName(LONG_SHORT, map), LONG)
  assert.equal(restoreToolName('Bash', map), 'Bash')
  assert.equal(restoreToolName(LONG, map), LONG)
  assert.equal(restoreToolName('', map), '')
  assert.equal(restoreToolName('anything', new Map()), 'anything')
})

test('restoreToolName passes a value that is not a string through untouched', () => {
  const map = new Map([[LONG_SHORT, LONG]])
  assert.equal(restoreToolName(undefined, map), undefined)
  assert.equal(restoreToolName(null, map), null)
  assert.equal(restoreToolName(5, map), 5)
})

test('shorten then restore returns the client name', () => {
  const body = { tools: [{ name: LONG }, { name: sibling('a') }, { name: sibling('b') }] }
  const map = buildToolNameReverseMap(body)
  assert.equal(map.size, 3)
  for (const tool of body.tools) assert.equal(restoreToolName(shortenToolName(tool.name), map), tool.name)
})

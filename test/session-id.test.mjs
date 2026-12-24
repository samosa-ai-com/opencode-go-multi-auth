import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deriveConversationId } from '../dist/proxy/session-id.js'

const chat = (...turns) => JSON.stringify({
  model: 'm',
  messages: turns.map((content, i) => ({ role: i % 2 ? 'assistant' : 'user', content })),
})

test('one conversation keeps one id from turn 1 through later turns', () => {
  const turn1 = deriveConversationId(chat('hello'))
  const turn2 = deriveConversationId(chat('hello', 'hi there', 'next question'))
  const turn3 = deriveConversationId(chat('hello', 'hi there', 'next question', 'sure', 'and then?'))
  assert.equal(turn1, turn2)
  assert.equal(turn2, turn3)
})

test('different conversations get different ids', () => {
  assert.notEqual(deriveConversationId(chat('hello')), deriveConversationId(chat('something else')))
})

test('a changing system prompt does not change the id', () => {
  const body = (system) => JSON.stringify({
    messages: [{ role: 'system', content: system }, { role: 'user', content: 'same question' }],
  })
  assert.equal(deriveConversationId(body('date is Monday')), deriveConversationId(body('date is Tuesday')))
  assert.equal(
    deriveConversationId(body('x')),
    deriveConversationId(JSON.stringify({ system: 'anthropic style', messages: [{ role: 'user', content: 'same question' }] })),
  )
})

test('accepts a Buffer body', () => {
  assert.equal(deriveConversationId(Buffer.from(chat('hello'))), deriveConversationId(chat('hello')))
})

test('missing or non-JSON bodies still produce a valid stable id', () => {
  assert.match(deriveConversationId(undefined), /^router-[0-9a-f]{24}$/)
  assert.equal(deriveConversationId('not json'), deriveConversationId(''))
  assert.equal(deriveConversationId('{}'), deriveConversationId(undefined))
})

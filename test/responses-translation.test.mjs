import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  toResponsesRequestBody,
  toChatCompletion,
  SseTranslator,
} from '../dist/proxy/zen-responses.js'
import {
  messagesToResponsesRequestBody,
  toAnthropicMessage,
  MessagesSseTranslator,
  messagesToResponsesPath,
} from '../dist/proxy/anthropic-responses.js'
import { parseResponsesModels, adapterForPath } from '../dist/proxy/responses-adapter.js'
import { buildToolNameReverseMap } from '../dist/proxy/tool-names.js'
import { DEFAULT_CONFIG } from '../dist/router/types.js'

const json = (value) => Buffer.from(JSON.stringify(value), 'utf8')
const parse = (buffer) => JSON.parse(buffer.toString('utf8'))

const REASONING = {
  format: 'openai-responses-v1',
  id: 'rs_aaa:rs_bbb',
  opencode: { position: 0 },
  index: 0,
  type: 'reasoning.encrypted',
  data: 'ENCRYPTED-BLOB',
}

const TOOLS = [{
  type: 'function',
  function: { name: 'bash', description: 'Run a command', parameters: { type: 'object', properties: { command: { type: 'string' } } } },
}]

function chatConversation() {
  return {
    model: 'muse-ember-1.1-free',
    stream: true,
    stream_options: { include_usage: true },
    max_completion_tokens: 32000,
    reasoning_effort: 'max',
    tools: TOOLS,
    messages: [
      { role: 'system', content: 'You are a coding agent.' },
      { role: 'user', content: 'Fix the tests.' },
      {
        role: 'assistant',
        content: 'Running the suite first.',
        reasoning_details: [REASONING],
        tool_calls: [{ id: 'call_01abc', type: 'function', function: { name: 'bash', arguments: '{"command":"ls"}' } }],
      },
      { role: 'tool', tool_call_id: 'call_01abc', content: 'a.py' },
      { role: 'assistant', content: 'All fixed.' },
      { role: 'user', content: 'Thanks.' },
    ],
  }
}

// ---- chat request translation -------------------------------------------

test('chat request: assistant narration before a tool call is tagged commentary, a final answer final_answer', () => {
  const body = parse(toResponsesRequestBody(json(chatConversation()), { native: true }))
  const messages = body.input.filter((item) => item.type === 'message' && item.role === 'assistant')
  assert.equal(messages.length, 2)
  assert.equal(messages[0].phase, 'commentary')
  assert.equal(messages[0].status, 'completed')
  assert.deepEqual(messages[0].content, [{ type: 'output_text', text: 'Running the suite first.' }])
  assert.equal(messages[1].phase, 'final_answer')
})

test('chat request: assistant turn becomes reasoning, message, function_call in that order', () => {
  const body = parse(toResponsesRequestBody(json(chatConversation()), { native: true }))
  const kinds = body.input.map((item) => item.type === 'message' ? `message:${item.role}` : item.type)
  assert.deepEqual(kinds, [
    'message:developer',
    'message:user',
    'reasoning',
    'message:assistant',
    'function_call',
    'function_call_output',
    'message:assistant',
    'message:user',
  ])
})

test('chat request: reasoning_details are rebuilt into a reasoning input item', () => {
  const body = parse(toResponsesRequestBody(json(chatConversation()), { native: true }))
  const reasoning = body.input.find((item) => item.type === 'reasoning')
  assert.deepEqual(reasoning, { type: 'reasoning', id: 'rs_aaa:rs_bbb', encrypted_content: 'ENCRYPTED-BLOB', summary: [] })
})

test('chat request: reasoning details from another format or without data are not replayed', () => {
  const conversation = chatConversation()
  conversation.messages[2].reasoning_details = [
    { ...REASONING, format: 'anthropic-claude-v1' },
    { type: 'reasoning.text', text: 'visible thoughts' },
    { ...REASONING, data: '' },
  ]
  const body = parse(toResponsesRequestBody(json(conversation), { native: true }))
  assert.equal(body.input.some((item) => item.type === 'reasoning'), false)
})

test('chat request: several reasoning details keep their position order', () => {
  const conversation = chatConversation()
  conversation.messages[2].reasoning_details = [
    { ...REASONING, id: 'rs_second', data: 'B', opencode: { position: 2 } },
    { ...REASONING, id: 'rs_first', data: 'A', opencode: { position: 0 } },
  ]
  const body = parse(toResponsesRequestBody(json(conversation), { native: true }))
  assert.deepEqual(body.input.filter((item) => item.type === 'reasoning').map((item) => item.id), ['rs_first', 'rs_second'])
})

test('chat request: tool calls and results map to function_call and function_call_output', () => {
  const body = parse(toResponsesRequestBody(json(chatConversation()), { native: true }))
  const call = body.input.find((item) => item.type === 'function_call')
  assert.equal(call.call_id, 'call_01abc')
  assert.equal(call.id, 'fc_01abc')
  assert.equal(call.name, 'bash')
  assert.equal(call.arguments, '{"command":"ls"}')
  assert.equal(call.status, 'completed')
  const output = body.input.find((item) => item.type === 'function_call_output')
  assert.deepEqual(output, { type: 'function_call_output', call_id: 'call_01abc', output: 'a.py' })
})

test('chat request: native shape sets store, include and non-strict flattened tools', () => {
  const body = parse(toResponsesRequestBody(json(chatConversation()), { native: true }))
  assert.equal(body.store, false)
  assert.deepEqual(body.include, ['reasoning.encrypted_content'])
  assert.equal(body.max_output_tokens, 32000)
  assert.deepEqual(body.reasoning, { effort: 'max' })
  assert.equal(body.stream, true)
  assert.equal('stream_options' in body, false)
  assert.equal('messages' in body, false)
  assert.deepEqual(body.tools, [{
    type: 'function',
    name: 'bash',
    description: 'Run a command',
    parameters: TOOLS[0].function.parameters,
    strict: false,
  }])
  const user = body.input.find((item) => item.role === 'user')
  assert.deepEqual(user.content, [{ type: 'input_text', text: 'Fix the tests.' }])
  assert.equal(body.input[0].content, 'You are a coding agent.')
})

test('chat request: without native the system role, tool schema and store stay as they were (Zen path)', () => {
  const body = parse(toResponsesRequestBody(json(chatConversation())))
  assert.equal(body.input[0].role, 'system')
  assert.equal('store' in body, false)
  assert.equal('include' in body, false)
  assert.equal('strict' in body.tools[0], false)
  assert.equal(body.input.find((item) => item.type === 'function_call').id, undefined)
  // phase is not part of the native shape: it is the fix, so it applies to Zen too.
  assert.equal(body.input.find((item) => item.type === 'message' && item.role === 'assistant').phase, 'commentary')
})

test('chat request: max_tokens below the upstream floor of 16 is clamped up', () => {
  const conversation = chatConversation()
  delete conversation.max_completion_tokens
  conversation.max_tokens = 1
  const body = parse(toResponsesRequestBody(json(conversation), { native: true }))
  assert.equal(body.max_output_tokens, 16)
})

test('chat request: the clamp applies after budget precedence (max_output_tokens wins)', () => {
  const conversation = chatConversation()
  delete conversation.max_completion_tokens
  conversation.max_tokens = 100
  conversation.max_output_tokens = 8
  const body = parse(toResponsesRequestBody(json(conversation), { native: true }))
  assert.equal(body.max_output_tokens, 16)
})

test('chat request: a part with no Responses equivalent fails open', () => {
  const conversation = chatConversation()
  conversation.messages[1].content = [{ type: 'image_url', image_url: {} }]
  assert.equal(toResponsesRequestBody(json(conversation), { native: true }), null)
  assert.equal(toResponsesRequestBody(Buffer.from('not json')), null)
})

// ---- chat response translation ------------------------------------------

const FUNCTION_CALL = {
  id: 'fc_01xyz',
  type: 'function_call',
  status: 'completed',
  name: 'bash',
  call_id: 'call_01xyz',
  arguments: '{"command":"echo hi"}',
}

function responsePayload() {
  return {
    id: 'resp_1',
    object: 'response',
    created_at: 1700000000,
    model: 'muse-ember-1.1-free',
    status: 'completed',
    output: [
      { id: 'rs_id:rs_item', type: 'reasoning', status: 'completed', summary: [], encrypted_content: 'NEW-BLOB' },
      { id: 'msg_1', type: 'message', role: 'assistant', phase: 'commentary', status: 'completed', content: [{ type: 'output_text', text: 'Running it.' }] },
      FUNCTION_CALL,
    ],
    usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150, input_tokens_details: { cached_tokens: 40 }, output_tokens_details: { reasoning_tokens: 30 }, cost: 0 },
  }
}

test('chat response: non-streaming carries reasoning_details, tool_calls and finish_reason', () => {
  const out = JSON.parse(toChatCompletion(JSON.stringify(responsePayload())))
  const choice = out.choices[0]
  assert.equal(choice.finish_reason, 'tool_calls')
  assert.equal(choice.message.content, 'Running it.')
  assert.equal(choice.message.tool_calls[0].id, 'call_01xyz')
  assert.deepEqual(choice.message.reasoning_details, [{
    format: 'openai-responses-v1',
    id: 'rs_id:rs_item',
    opencode: { position: 0 },
    index: 0,
    type: 'reasoning.encrypted',
    data: 'NEW-BLOB',
  }])
  assert.deepEqual(out.usage.completion_tokens_details, { reasoning_tokens: 30 })
  assert.equal(out.usage.cost, 0)
})

function streamEvents(payload = responsePayload()) {
  const [reasoning, message, call] = payload.output
  return [
    ['response.created', { response: { id: 'resp_1', model: payload.model, status: 'in_progress' } }],
    ['response.in_progress', { response: { id: 'resp_1' } }],
    ['response.output_item.added', { output_index: 0, item: { id: reasoning.id, type: 'reasoning', status: 'in_progress', summary: [] } }],
    ['response.output_item.done', { output_index: 0, item: reasoning }],
    ['response.output_item.added', { output_index: 1, item: { ...message, content: [] } }],
    ['response.output_text.delta', { output_index: 1, delta: 'Running ' }],
    ['response.output_text.delta', { output_index: 1, delta: 'it.' }],
    ['response.output_item.done', { output_index: 1, item: message }],
    ['response.output_item.added', { output_index: 2, item: { ...call, arguments: '' } }],
    ['response.function_call_arguments.delta', { output_index: 2, delta: '{"command":' }],
    ['response.function_call_arguments.delta', { output_index: 2, delta: '"echo hi"}' }],
    ['response.function_call_arguments.done', { output_index: 2, arguments: call.arguments }],
    ['response.output_item.done', { output_index: 2, item: call }],
    ['response.completed', { response: payload }],
  ]
}

function runStream(translator, events) {
  return events.map(([name, data]) => translator.translate(name, JSON.stringify(data))).join('')
}

function chatFrames(raw) {
  return raw.split('\n\n').filter(Boolean).map((frame) => {
    assert.ok(frame.startsWith('data: '), `malformed frame: ${frame.slice(0, 60)}`)
    const data = frame.slice(6)
    return data === '[DONE]' ? '[DONE]' : JSON.parse(data)
  })
}

test('chat stream: well-formed chunks from role to [DONE], reasoning_details beside finish_reason', () => {
  const frames = chatFrames(runStream(new SseTranslator(true), streamEvents()))
  assert.equal(frames.at(-1), '[DONE]')
  const chunks = frames.slice(0, -1)
  for (const chunk of chunks) {
    assert.equal(chunk.object, 'chat.completion.chunk')
    assert.equal(chunk.id, 'resp_1')
  }
  assert.deepEqual(chunks[0].choices[0].delta, { role: 'assistant', content: '' })
  const text = chunks.map((chunk) => chunk.choices[0]?.delta?.content ?? '').join('')
  assert.equal(text, 'Running it.')
  const calls = chunks.flatMap((chunk) => chunk.choices[0]?.delta?.tool_calls ?? [])
  assert.equal(calls[0].id, 'call_01xyz')
  assert.equal(calls[0].index, 0)
  assert.equal(calls.map((call) => call.function.arguments ?? '').join(''), '{"command":"echo hi"}')
  const finish = chunks.find((chunk) => chunk.choices[0]?.finish_reason)
  assert.equal(finish.choices[0].finish_reason, 'tool_calls')
  assert.equal(finish.choices[0].delta.reasoning_details.length, 1)
  assert.equal(finish.choices[0].delta.reasoning_details[0].data, 'NEW-BLOB')
  const usage = chunks.at(-1)
  assert.deepEqual(usage.choices, [])
  assert.equal(usage.usage.prompt_tokens, 100)
  assert.equal(usage.usage.completion_tokens, 50)
})

test('chat stream: no usage chunk unless the client asked for it', () => {
  const frames = chatFrames(runStream(new SseTranslator(false), streamEvents()))
  assert.equal(frames.some((frame) => frame !== '[DONE]' && frame.usage), false)
})

test('chat stream: reasoning only in the final response object is still delivered', () => {
  const events = streamEvents().filter(([name, data]) => !(name === 'response.output_item.done' && data.item.type === 'reasoning'))
  const frames = chatFrames(runStream(new SseTranslator(false), events))
  const finish = frames.find((frame) => frame !== '[DONE]' && frame.choices[0]?.finish_reason)
  assert.equal(finish.choices[0].delta.reasoning_details[0].data, 'NEW-BLOB')
})

test('chat stream: a text-only answer finishes with stop and no reasoning_details when none was sent', () => {
  const payload = responsePayload()
  payload.output = [payload.output[1]]
  const events = [
    ['response.created', { response: { id: 'r2', model: payload.model } }],
    ['response.output_text.delta', { output_index: 0, delta: 'Done.' }],
    ['response.completed', { response: payload }],
  ]
  const frames = chatFrames(runStream(new SseTranslator(false), events))
  const finish = frames.find((frame) => frame !== '[DONE]' && frame.choices[0]?.finish_reason)
  assert.equal(finish.choices[0].finish_reason, 'stop')
  assert.equal('reasoning_details' in finish.choices[0].delta, false)
})

test('round trip: reasoning_details the router emits come back as the same reasoning input item', () => {
  const frames = chatFrames(runStream(new SseTranslator(false), streamEvents()))
  const finish = frames.find((frame) => frame !== '[DONE]' && frame.choices[0]?.finish_reason)
  const details = finish.choices[0].delta.reasoning_details
  const next = {
    model: 'muse-ember-1.1-free',
    messages: [
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: 'Running it.',
        reasoning_details: details,
        tool_calls: [{ id: 'call_01xyz', type: 'function', function: { name: 'bash', arguments: '{"command":"echo hi"}' } }],
      },
      { role: 'tool', tool_call_id: 'call_01xyz', content: 'hi' },
    ],
  }
  const body = parse(toResponsesRequestBody(json(next), { native: true }))
  const replayed = body.input.find((item) => item.type === 'reasoning')
  const original = responsePayload().output[0]
  assert.equal(replayed.id, original.id)
  assert.equal(replayed.encrypted_content, original.encrypted_content)
})

// ---- Anthropic Messages -------------------------------------------------

function messagesConversation() {
  return {
    model: 'muse-ember-1.1-free',
    max_tokens: 8000,
    stream: true,
    system: [{ type: 'text', text: 'You are Claude Code.' }, { type: 'text', text: 'Be brief.' }],
    tools: [
      { name: 'Bash', description: 'Run a command', input_schema: { type: 'object', properties: { command: { type: 'string' } } } },
      { type: 'web_search_20250305', name: 'web_search' },
    ],
    tool_choice: { type: 'any' },
    messages: [
      { role: 'user', content: 'Fix the tests.' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'hmm', signature: 'sig' },
          { type: 'text', text: 'Running the suite.' },
          { type: 'tool_use', id: 'toolu_01', name: 'Bash', input: { command: 'ls' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_01', content: [{ type: 'text', text: 'a.py' }, { type: 'text', text: 'b.py' }] },
          { type: 'text', text: 'continue' },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'Fixed.' }] },
      { role: 'user', content: 'Thanks.' },
    ],
  }
}

test('messages request: system blocks, phase, tool_use and tool_result map to Responses items', () => {
  const body = parse(messagesToResponsesRequestBody(json(messagesConversation())))
  assert.deepEqual(body.input[0], { type: 'message', role: 'developer', content: 'You are Claude Code.\n\nBe brief.' })
  const kinds = body.input.map((item) => item.type === 'message' ? `message:${item.role}` : item.type)
  assert.deepEqual(kinds, [
    'message:developer',
    'message:user',
    'message:assistant',
    'function_call',
    'function_call_output',
    'message:user',
    'message:assistant',
    'message:user',
  ])
  assert.equal(body.input[2].phase, 'commentary')
  assert.equal(body.input[6].phase, 'final_answer')
  assert.deepEqual(body.input[3], {
    type: 'function_call', id: 'toolu_01', call_id: 'toolu_01', name: 'Bash', arguments: '{"command":"ls"}', status: 'completed',
  })
  assert.deepEqual(body.input[4], { type: 'function_call_output', call_id: 'toolu_01', output: 'a.py\nb.py' })
  assert.deepEqual(body.input[5].content, [{ type: 'input_text', text: 'continue' }])
})

test('messages request: tools, tool_choice, token budget and stream carry over; server tools are dropped', () => {
  const body = parse(messagesToResponsesRequestBody(json(messagesConversation())))
  assert.deepEqual(body.tools, [{
    type: 'function', name: 'Bash', description: 'Run a command', parameters: { type: 'object', properties: { command: { type: 'string' } } }, strict: false,
  }])
  assert.equal(body.tool_choice, 'required')
  assert.equal(body.max_output_tokens, 8000)
  assert.equal(body.stream, true)
  assert.equal(body.store, false)
  assert.deepEqual(body.include, ['reasoning.encrypted_content'])
})

test('messages request: max_tokens is clamped to the upstream floor of 16', () => {
  for (const [given, expected] of [[1, 16], [15, 16], [16, 16]]) {
    const conversation = messagesConversation()
    conversation.max_tokens = given
    const body = parse(messagesToResponsesRequestBody(json(conversation)))
    assert.equal(body.max_output_tokens, expected, `max_tokens ${given}`)
  }
})

test('messages request: a system message inside messages (Claude Code hook output) becomes a developer item', () => {
  const conversation = messagesConversation()
  conversation.messages.splice(1, 0, { role: 'system', content: [{ type: 'text', text: 'SessionStart hook context', cache_control: { type: 'ephemeral' } }] })
  const body = parse(messagesToResponsesRequestBody(json(conversation)))
  assert.deepEqual(body.input[2], { type: 'message', role: 'developer', content: 'SessionStart hook context' })
  assert.equal(body.input[1].role, 'user')
})

test('messages request: effort from output_config reaches the Responses reasoning setting', () => {
  const conversation = messagesConversation()
  conversation.output_config = { effort: 'max' }
  conversation.thinking = { type: 'adaptive', display: 'updates' }
  conversation.context_management = { edits: [] }
  const body = parse(messagesToResponsesRequestBody(json(conversation)))
  assert.deepEqual(body.reasoning, { effort: 'max' })
  assert.equal('thinking' in body, false)
})

test('messages request: an unsupported block fails open', () => {
  const conversation = messagesConversation()
  conversation.messages[0].content = [{ type: 'document', source: {} }]
  assert.equal(messagesToResponsesRequestBody(json(conversation)), null)
  assert.equal(messagesToResponsesRequestBody(Buffer.from('nope')), null)
})

test('messages path rewrite keeps the query', () => {
  assert.equal(messagesToResponsesPath('/v1/messages?beta=true'), '/v1/responses?beta=true')
  assert.equal(messagesToResponsesPath('/v1/messages/count_tokens'), '/v1/messages/count_tokens')
})

test('messages response: non-streaming becomes a Messages payload', () => {
  const out = JSON.parse(toAnthropicMessage(JSON.stringify(responsePayload())))
  assert.equal(out.type, 'message')
  assert.equal(out.stop_reason, 'tool_use')
  assert.deepEqual(out.content, [
    { type: 'text', text: 'Running it.' },
    { type: 'tool_use', id: 'call_01xyz', name: 'bash', input: { command: 'echo hi' } },
  ])
  assert.deepEqual(out.usage, { input_tokens: 60, output_tokens: 50, cache_read_input_tokens: 40, cache_creation_input_tokens: 0, cost: 0 })
})

function messageEvents(raw) {
  return raw.split('\n\n').filter(Boolean).map((frame) => {
    const [eventLine, dataLine] = frame.split('\n')
    assert.ok(eventLine.startsWith('event: ') && dataLine.startsWith('data: '), `malformed frame: ${frame.slice(0, 60)}`)
    const payload = JSON.parse(dataLine.slice(6))
    assert.equal(payload.type, eventLine.slice(7))
    return payload
  })
}

test('messages stream: message_start, text block, tool_use block, message_delta, message_stop in order', () => {
  const events = messageEvents(runStream(new MessagesSseTranslator(), streamEvents()))
  assert.deepEqual(events.map((event) => event.type), [
    'message_start',
    'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_stop',
    'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_stop',
    'message_delta',
    'message_stop',
  ])
  assert.deepEqual(events[1].content_block, { type: 'text', text: '' })
  assert.equal(events[2].delta.text + events[3].delta.text, 'Running it.')
  assert.deepEqual(events[5].content_block, { type: 'tool_use', id: 'call_01xyz', name: 'bash', input: {} })
  assert.equal(events[5].index, 1)
  assert.equal(events[6].delta.partial_json + events[7].delta.partial_json, '{"command":"echo hi"}')
  assert.equal(events[9].delta.stop_reason, 'tool_use')
  assert.equal(events[9].usage.output_tokens, 50)
})

test('messages stream: a tool call that arrives only on output_item.done still produces valid JSON args', () => {
  const events = streamEvents().filter(([name]) => !name.startsWith('response.function_call_arguments'))
  const out = messageEvents(runStream(new MessagesSseTranslator(), events))
  const args = out.filter((event) => event.delta?.type === 'input_json_delta').map((event) => event.delta.partial_json).join('')
  assert.deepEqual(JSON.parse(args), { command: 'echo hi' })
})

test('messages stream: a failed response becomes an error event', () => {
  const out = messageEvents(new MessagesSseTranslator().translate('response.failed', JSON.stringify({ response: { error: { message: 'boom' } } })))
  assert.deepEqual(out, [{ type: 'error', error: { type: 'api_error', message: 'boom' } }])
})

// ---- configuration ------------------------------------------------------

test('GO_RESPONSES_MODELS parsing: default, list, off', () => {
  const fallback = ['muse-ember-1.1-free']
  assert.deepEqual(parseResponsesModels(undefined, fallback), fallback)
  assert.deepEqual(parseResponsesModels('a, b ,,c', fallback), ['a', 'b', 'c'])
  assert.deepEqual(parseResponsesModels('', fallback), [])
  assert.deepEqual(parseResponsesModels('OFF', fallback), [])
  assert.deepEqual(parseResponsesModels('*', fallback), ['*'])
})

test('Go Responses translation is off unless GO_RESPONSES_MODELS asks for it', () => {
  assert.deepEqual(parseResponsesModels(undefined, DEFAULT_CONFIG.goResponsesModels), [])
})

test('adapter selection only covers chat completions and Messages', () => {
  assert.equal(adapterForPath('/v1/chat/completions')?.name, 'chat')
  assert.equal(adapterForPath('/v1/messages')?.name, 'messages')
  assert.equal(adapterForPath('/v1/responses'), null)
  assert.equal(adapterForPath('/v1/messages/count_tokens'), null)
  assert.equal(adapterForPath('/v1/models'), null)
})

// ---- tool names over the upstream's 64 character limit ------------------
//
// The upstream rejects any function name longer than 64 characters. The
// router shortens a name on the way up and restores the client's own name on
// the way down.

// 89 characters, the length from the upstream's `got 89` rejection.
const LONG_NAME = 'mcp__plugin_atlassian_atlassian__search_confluence_pages_using_cql_across_all_spaces_v1_2'
// Computed here, not with the module under test, so a broken shortenToolName cannot make a test pass.
const SHORT_NAME = `${LONG_NAME.slice(0, 55)}_${createHash('sha256').update(LONG_NAME).digest('hex').slice(0, 8)}`
const GOLDEN = JSON.parse(readFileSync(new URL('./fixtures/responses-request-golden.json', import.meta.url), 'utf8'))

// Request bodies that carry the tool name at EVERY site a client can put it.
function chatAllSites(name) {
  return {
    model: 'muse-ember-1.1-free',
    stream: false,
    tools: [{ type: 'function', function: { name, description: 'Run a command', parameters: { type: 'object' } } }],
    tool_choice: { type: 'function', function: { name } },
    messages: [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name, arguments: '{"a":1}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
      { role: 'function', name, content: 'legacy result' },
      { role: 'function', name, content: [{ type: 'text', text: 'legacy parts' }] },
    ],
  }
}

function messagesAllSites(name) {
  return {
    model: 'muse-ember-1.1-free',
    max_tokens: 100,
    stream: false,
    tools: [{ name, description: 'Run a command', input_schema: { type: 'object' } }],
    tool_choice: { type: 'tool', name },
    messages: [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name, input: { a: 1 } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] },
    ],
  }
}

/** The golden request translation (made with the short name `bash`) with that name swapped for `name`. */
function goldenWithName(key, name) {
  return JSON.parse(JSON.stringify(GOLDEN[key]).replaceAll('"bash"', JSON.stringify(name)))
}

/** Every tool name in a translated Responses body, by the place it sits. */
function upstreamToolNames(body) {
  const names = {}
  if (body.tools) names.tools = body.tools.map((tool) => tool.name)
  if (body.tool_choice && typeof body.tool_choice === 'object') names.tool_choice = body.tool_choice.name
  names.function_call = body.input.filter((item) => item.type === 'function_call').map((item) => item.name)
  names.function_messages = body.input.filter((item) => item.role === 'function').map((item) => item.name)
  return names
}

test('tool names: the fixtures are the lengths the tests claim', () => {
  assert.equal(LONG_NAME.length, 89)
  assert.equal(SHORT_NAME.length, 64)
})

test('tool names, chat request: an 89 character name is shortened in tools, tool_choice, function_call and function messages', () => {
  for (const options of [{ native: true }, {}]) {
    const body = parse(toResponsesRequestBody(json(chatAllSites(LONG_NAME)), options))
    assert.deepEqual(upstreamToolNames(body), {
      tools: [SHORT_NAME],
      tool_choice: SHORT_NAME,
      function_call: [SHORT_NAME],
      function_messages: [SHORT_NAME, SHORT_NAME],
    })
    assert.equal(body.tool_choice.type, 'function')
  }
})

test('tool names, chat request: everything but the names is exactly what a short name gives', () => {
  const native = parse(toResponsesRequestBody(json(chatAllSites(LONG_NAME)), { native: true }))
  assert.deepEqual(native, goldenWithName('chatAllSitesNative', SHORT_NAME))
  const zen = parse(toResponsesRequestBody(json(chatAllSites(LONG_NAME))))
  assert.deepEqual(zen, goldenWithName('chatAllSitesZen', SHORT_NAME))
})

test('tool names, chat request: a 64 character name is not touched, a 65 character one is', () => {
  const sixtyFour = 'mcp__'.padEnd(64, 'n')
  const sixtyFive = 'mcp__'.padEnd(65, 'n')
  const kept = parse(toResponsesRequestBody(json(chatAllSites(sixtyFour)), { native: true }))
  assert.deepEqual(kept, goldenWithName('chatAllSitesNative', sixtyFour))
  const cut = upstreamToolNames(parse(toResponsesRequestBody(json(chatAllSites(sixtyFive)), { native: true })))
  assert.equal(cut.tools[0].length, 64)
  assert.notEqual(cut.tools[0], sixtyFive)
})

test('tool names, chat request: the client body is not modified', () => {
  const client = json(chatAllSites(LONG_NAME))
  const before = Buffer.from(client)
  toResponsesRequestBody(client, { native: true })
  toResponsesRequestBody(client)
  assert.ok(client.equals(before))
  assert.equal(JSON.parse(client.toString('utf8')).tools[0].function.name, LONG_NAME)
})

test('tool names, messages request: an 89 character name is shortened in tools, tool_choice and function_call', () => {
  const body = parse(messagesToResponsesRequestBody(json(messagesAllSites(LONG_NAME))))
  assert.deepEqual(upstreamToolNames(body), {
    tools: [SHORT_NAME],
    tool_choice: SHORT_NAME,
    function_call: [SHORT_NAME],
    function_messages: [],
  })
  assert.equal(body.tool_choice.type, 'function')
})

test('tool names, messages request: everything but the names is exactly what a short name gives', () => {
  const body = parse(messagesToResponsesRequestBody(json(messagesAllSites(LONG_NAME))))
  assert.deepEqual(body, goldenWithName('messagesAllSites', SHORT_NAME))
})

test('tool names, messages request: a 64 character name is not touched, a 65 character one is', () => {
  const sixtyFour = 'mcp__'.padEnd(64, 'n')
  const sixtyFive = 'mcp__'.padEnd(65, 'n')
  assert.deepEqual(parse(messagesToResponsesRequestBody(json(messagesAllSites(sixtyFour)))), goldenWithName('messagesAllSites', sixtyFour))
  const cut = upstreamToolNames(parse(messagesToResponsesRequestBody(json(messagesAllSites(sixtyFive)))))
  assert.equal(cut.tools[0].length, 64)
  assert.equal(cut.tool_choice.length, 64)
  assert.equal(cut.function_call[0].length, 64)
})

test('tool names, messages request: the client body is not modified', () => {
  const client = json(messagesAllSites(LONG_NAME))
  const before = Buffer.from(client)
  messagesToResponsesRequestBody(client)
  assert.ok(client.equals(before))
  assert.equal(JSON.parse(client.toString('utf8')).tools[0].name, LONG_NAME)
})

test('tool names, regression guard: short names serialize byte for byte as before the change', () => {
  const same = (buffer, key) => assert.equal(buffer.toString('utf8'), JSON.stringify(GOLDEN[key]), key)
  same(toResponsesRequestBody(json(chatConversation()), { native: true }), 'chatNative')
  same(toResponsesRequestBody(json(chatConversation())), 'chatZen')
  same(messagesToResponsesRequestBody(json(messagesConversation())), 'messages')
  same(toResponsesRequestBody(json(chatAllSites('bash')), { native: true }), 'chatAllSitesNative')
  same(toResponsesRequestBody(json(chatAllSites('bash'))), 'chatAllSitesZen')
  same(messagesToResponsesRequestBody(json(messagesAllSites('bash'))), 'messagesAllSites')
})

// Responses payloads whose function call carries the SHORTENED name, as the upstream returns it.
function shortNamePayload() {
  const payload = responsePayload()
  payload.output[2] = { ...FUNCTION_CALL, name: SHORT_NAME }
  return payload
}

const chatClientBody = () => json(chatAllSites(LONG_NAME))
const messagesClientBody = () => json(messagesAllSites(LONG_NAME))
const reverseMap = (body) => buildToolNameReverseMap(JSON.parse(body.toString('utf8')))

test('tool names, chat response: non-streaming gives the client its own name back', () => {
  const out = JSON.parse(toChatCompletion(JSON.stringify(shortNamePayload()), reverseMap(chatClientBody())))
  assert.equal(out.choices[0].message.tool_calls[0].function.name, LONG_NAME)
  assert.equal(out.choices[0].message.tool_calls[0].function.arguments, '{"command":"echo hi"}')
})

test('tool names, messages response: non-streaming gives the client its own name back', () => {
  const out = JSON.parse(toAnthropicMessage(JSON.stringify(shortNamePayload()), reverseMap(messagesClientBody())))
  const toolUse = out.content.find((block) => block.type === 'tool_use')
  assert.equal(toolUse.name, LONG_NAME)
  assert.deepEqual(toolUse.input, { command: 'echo hi' })
})

test('tool names, responses without a map or with an unknown name pass the name through', () => {
  const payload = JSON.stringify(shortNamePayload())
  assert.equal(JSON.parse(toChatCompletion(payload)).choices[0].message.tool_calls[0].function.name, SHORT_NAME)
  assert.equal(JSON.parse(toChatCompletion(payload, new Map())).choices[0].message.tool_calls[0].function.name, SHORT_NAME)
  const other = new Map([['some_other_short_name', LONG_NAME]])
  assert.equal(JSON.parse(toAnthropicMessage(payload, other)).content.at(-1).name, SHORT_NAME)
  // a name the client sent short is untouched even with a map in play
  assert.equal(JSON.parse(toAnthropicMessage(JSON.stringify(responsePayload()), reverseMap(messagesClientBody()))).content.at(-1).name, 'bash')
})

/** Every function name a chat stream put on the wire, in order. */
function chatStreamNames(translator, events) {
  const chunks = chatFrames(runStream(translator, events)).filter((frame) => frame !== '[DONE]')
  return chunks.flatMap((chunk) => chunk.choices[0]?.delta?.tool_calls ?? []).map((call) => call.function.name).filter((name) => name !== undefined)
}

/** Every tool_use name a Messages stream put on the wire, in order. */
function messagesStreamNames(translator, events) {
  return messageEvents(runStream(translator, events))
    .filter((event) => event.type === 'content_block_start' && event.content_block.type === 'tool_use')
    .map((event) => event.content_block.name)
}

// Without output_item.added the call arrives complete on output_item.done.
const withoutAdded = (events) => events.filter(([name, data]) => !(name === 'response.output_item.added' && data.item.type === 'function_call'))
const withoutArgumentDeltas = (events) => events.filter(([name]) => !name.startsWith('response.function_call_arguments'))

test('tool names, chat stream: the name is restored on output_item.added', () => {
  const names = chatStreamNames(new SseTranslator(true, reverseMap(chatClientBody())), streamEvents(shortNamePayload()))
  assert.deepEqual(names, [LONG_NAME])
})

test('tool names, chat stream: the name is restored on the output_item.done fallback', () => {
  const events = withoutArgumentDeltas(withoutAdded(streamEvents(shortNamePayload())))
  const translator = new SseTranslator(true, reverseMap(chatClientBody()))
  const chunks = chatFrames(runStream(translator, events)).filter((frame) => frame !== '[DONE]')
  const calls = chunks.flatMap((chunk) => chunk.choices[0]?.delta?.tool_calls ?? [])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].function.name, LONG_NAME)
  assert.equal(calls[0].function.arguments, '{"command":"echo hi"}')
})

test('tool names, chat stream: no map leaves the upstream name alone', () => {
  assert.deepEqual(chatStreamNames(new SseTranslator(true), streamEvents(shortNamePayload())), [SHORT_NAME])
})

test('tool names, messages stream: the name is restored on output_item.added', () => {
  const names = messagesStreamNames(new MessagesSseTranslator(reverseMap(messagesClientBody())), streamEvents(shortNamePayload()))
  assert.deepEqual(names, [LONG_NAME])
})

test('tool names, messages stream: the name is restored on the output_item.done fallback', () => {
  const events = withoutArgumentDeltas(withoutAdded(streamEvents(shortNamePayload())))
  const out = messageEvents(runStream(new MessagesSseTranslator(reverseMap(messagesClientBody())), events))
  const starts = out.filter((event) => event.type === 'content_block_start' && event.content_block.type === 'tool_use')
  assert.equal(starts.length, 1)
  assert.equal(starts[0].content_block.name, LONG_NAME)
  const args = out.filter((event) => event.delta?.type === 'input_json_delta').map((event) => event.delta.partial_json).join('')
  assert.equal(args, '{"command":"echo hi"}')
})

test('tool names, messages stream: no map leaves the upstream name alone', () => {
  assert.deepEqual(messagesStreamNames(new MessagesSseTranslator(), streamEvents(shortNamePayload())), [SHORT_NAME])
})

test('tool names, adapters: the client body reaches every reply translator', () => {
  const chat = adapterForPath('/v1/chat/completions')
  const messages = adapterForPath('/v1/messages')
  const payload = JSON.stringify(shortNamePayload())
  assert.equal(JSON.parse(chat.translateJson(payload, chatClientBody())).choices[0].message.tool_calls[0].function.name, LONG_NAME)
  assert.equal(JSON.parse(messages.translateJson(payload, messagesClientBody())).content.at(-1).name, LONG_NAME)
  assert.deepEqual(chatStreamNames(chat.createStream(chatClientBody()), streamEvents(shortNamePayload())), [LONG_NAME])
  assert.deepEqual(messagesStreamNames(messages.createStream(messagesClientBody()), streamEvents(shortNamePayload())), [LONG_NAME])
  const withoutAddedEvents = withoutArgumentDeltas(withoutAdded(streamEvents(shortNamePayload())))
  assert.deepEqual(chatStreamNames(chat.createStream(chatClientBody()), withoutAddedEvents), [LONG_NAME])
  assert.deepEqual(messagesStreamNames(messages.createStream(messagesClientBody()), withoutAddedEvents), [LONG_NAME])
})

test('tool names, adapters: a client body that is not JSON leaves names as the upstream sent them', () => {
  const garbage = Buffer.from('not json')
  const payload = JSON.stringify(shortNamePayload())
  assert.equal(JSON.parse(adapterForPath('/v1/chat/completions').translateJson(payload, garbage)).choices[0].message.tool_calls[0].function.name, SHORT_NAME)
  assert.equal(JSON.parse(adapterForPath('/v1/messages').translateJson(payload, garbage)).content.at(-1).name, SHORT_NAME)
  assert.deepEqual(messagesStreamNames(adapterForPath('/v1/messages').createStream(garbage), streamEvents(shortNamePayload())), [SHORT_NAME])
})

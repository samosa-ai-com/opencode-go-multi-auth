import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  readAuthSettings,
  secretsMatch,
  isClientAuthorized,
  isDashboardAuthorized,
  isSameOrigin,
} from '../dist/auth.js'

const basic = (user, password) => `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`

test('readAuthSettings trims and treats blank as unset', () => {
  assert.deepEqual(readAuthSettings({ ROUTER_CLIENT_TOKEN: '  tok  ', DASHBOARD_PASSWORD: '   ' }), {
    clientToken: 'tok',
    dashboardPassword: undefined,
  })
  assert.deepEqual(readAuthSettings({}), { clientToken: undefined, dashboardPassword: undefined })
})

test('secretsMatch is exact and length-safe', () => {
  assert.equal(secretsMatch('abc', 'abc'), true)
  assert.equal(secretsMatch('abc', 'abd'), false)
  assert.equal(secretsMatch('abc', 'abcd'), false)
  assert.equal(secretsMatch('', 'abc'), false)
})

test('client auth is open when no token is configured', () => {
  assert.equal(isClientAuthorized({}, undefined), true)
})

test('client auth accepts Bearer or x-api-key, rejects everything else', () => {
  assert.equal(isClientAuthorized({ authorization: 'Bearer s3cret' }, 's3cret'), true)
  assert.equal(isClientAuthorized({ authorization: 'bearer s3cret' }, 's3cret'), true)
  assert.equal(isClientAuthorized({ 'x-api-key': 's3cret' }, 's3cret'), true)
  assert.equal(isClientAuthorized({ authorization: 'Bearer nope', 'x-api-key': 's3cret' }, 's3cret'), true)
  assert.equal(isClientAuthorized({}, 's3cret'), false)
  assert.equal(isClientAuthorized({ authorization: 'Bearer nope' }, 's3cret'), false)
  assert.equal(isClientAuthorized({ authorization: 'Bearer ' }, 's3cret'), false)
  assert.equal(isClientAuthorized({ authorization: 's3cret' }, 's3cret'), false)
  assert.equal(isClientAuthorized({ authorization: basic('u', 's3cret') }, 's3cret'), false)
})

test('dashboard auth checks the Basic password and ignores the username', () => {
  assert.equal(isDashboardAuthorized({}, undefined), true)
  assert.equal(isDashboardAuthorized({ authorization: basic('anyone', 'pw') }, 'pw'), true)
  assert.equal(isDashboardAuthorized({ authorization: basic('', 'pw') }, 'pw'), true)
  assert.equal(isDashboardAuthorized({ authorization: basic('u', 'pw:with:colons') }, 'pw:with:colons'), true)
  assert.equal(isDashboardAuthorized({ authorization: basic('u', 'wrong') }, 'pw'), false)
  assert.equal(isDashboardAuthorized({}, 'pw'), false)
  assert.equal(isDashboardAuthorized({ authorization: 'Bearer pw' }, 'pw'), false)
  assert.equal(isDashboardAuthorized({ authorization: 'Basic !!!notbase64' }, 'pw'), false)
})

test('same-origin check passes scripts, blocks foreign browser origins', () => {
  assert.equal(isSameOrigin({ host: 'dash.example.com' }), true)
  assert.equal(isSameOrigin({ host: 'dash.example.com', origin: 'https://dash.example.com' }), true)
  assert.equal(isSameOrigin({ host: 'localhost:18904', origin: 'http://localhost:18904' }), true)
  assert.equal(isSameOrigin({ host: 'dash.example.com', origin: 'https://evil.example.net' }), false)
  assert.equal(isSameOrigin({ host: 'dash.example.com', origin: 'null' }), false)
})

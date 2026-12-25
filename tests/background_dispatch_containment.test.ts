import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import cloudflareWorker from '../worker/src/cloudflare.ts'
import { dispatchDueActions, isBackgroundDispatchEnabled } from '../worker/src/dispatch.ts'

const baseLiveEnv = {
  DEMO_MODE: 'false',
  SUPABASE_URL: 'https://mock-proj.supabase.co',
  SUPABASE_ANON_KEY: 'mock-anon',
  SUPABASE_SERVICE_ROLE_KEY: 'mock-service',
}

test('isBackgroundDispatchEnabled requires exact string "true"', () => {
  assert.equal(isBackgroundDispatchEnabled({}), false)
  assert.equal(isBackgroundDispatchEnabled({ ENABLE_BACKGROUND_DISPATCH: undefined }), false)
  assert.equal(isBackgroundDispatchEnabled({ ENABLE_BACKGROUND_DISPATCH: '' }), false)
  assert.equal(isBackgroundDispatchEnabled({ ENABLE_BACKGROUND_DISPATCH: 'false' }), false)
  assert.equal(isBackgroundDispatchEnabled({ ENABLE_BACKGROUND_DISPATCH: 'TRUE' }), false)
  assert.equal(isBackgroundDispatchEnabled({ ENABLE_BACKGROUND_DISPATCH: '1' }), false)
  assert.equal(isBackgroundDispatchEnabled({ ENABLE_BACKGROUND_DISPATCH: 'true' }), true)
})

test('dispatchDueActions returns disabled result and makes zero fetch calls when absent or "false"', async () => {
  const origFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = (async () => {
    fetchCalls += 1
    throw new Error('Unexpected fetch call while background dispatch is disabled')
  }) as typeof fetch

  try {
    const resAbsent = await dispatchDueActions({ ...baseLiveEnv })
    assert.deepEqual(resAbsent, {
      claimed: 0,
      completed: 0,
      failed: 0,
      skipped: 'background dispatch disabled',
    })

    const resFalse = await dispatchDueActions({
      ...baseLiveEnv,
      ENABLE_BACKGROUND_DISPATCH: 'false',
    })
    assert.deepEqual(resFalse, {
      claimed: 0,
      completed: 0,
      failed: 0,
      skipped: 'background dispatch disabled',
    })

    assert.equal(fetchCalls, 0)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('dispatchDueActions runs normally when ENABLE_BACKGROUND_DISPATCH is exactly "true"', async () => {
  const origFetch = globalThis.fetch
  let claimCalls = 0
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/rest/v1/rpc/claim_due_actions')) {
      claimCalls += 1
      return new Response(JSON.stringify([]), { status: 200 })
    }
    return new Response(JSON.stringify([]), { status: 200 })
  }) as typeof fetch

  try {
    const res = await dispatchDueActions({
      ...baseLiveEnv,
      ENABLE_BACKGROUND_DISPATCH: 'true',
    })
    assert.equal(res.claimed, 0)
    assert.equal(res.skipped, undefined)
    assert.equal(claimCalls, 1)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('Cloudflare scheduled() skips dispatch and queues no waitUntil work when disabled', () => {
  const origFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = (async () => {
    fetchCalls += 1
    throw new Error('Unexpected fetch call from Cloudflare scheduled() while disabled')
  }) as typeof fetch

  try {
    const queued: Promise<unknown>[] = []
    cloudflareWorker.scheduled(
      { cron: '*/1 * * * *', scheduledTime: Date.now() },
      { ...baseLiveEnv },
      { waitUntil: (p) => queued.push(p) }
    )
    cloudflareWorker.scheduled(
      { cron: '*/1 * * * *', scheduledTime: Date.now() },
      { ...baseLiveEnv, ENABLE_BACKGROUND_DISPATCH: 'false' },
      { waitUntil: (p) => queued.push(p) }
    )
    assert.equal(queued.length, 0)
    assert.equal(fetchCalls, 0)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('Node worker startup guards setInterval with isBackgroundDispatchEnabled', () => {
  const src = readFileSync(resolve(process.cwd(), 'worker/src/index.ts'), 'utf8')
  assert.ok(
    src.includes('isBackgroundDispatchEnabled(dispatchEnv)'),
    'worker/src/index.ts must guard setInterval with isBackgroundDispatchEnabled(dispatchEnv)'
  )
  assert.ok(
    src.includes('ENABLE_BACKGROUND_DISPATCH: process.env.ENABLE_BACKGROUND_DISPATCH'),
    'worker/src/index.ts must forward ENABLE_BACKGROUND_DISPATCH into dispatchEnv'
  )
  assert.ok(
    src.includes('if (dispatchTimer) clearInterval(dispatchTimer)'),
    'worker/src/index.ts shutdown must safely guard clearInterval(dispatchTimer)'
  )
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyOptOutIntent } from '../packages/automations/src/index.ts'

test('Opt-Out Classifier — high-confidence global opt-out requests', () => {
  const cases = [
    'STOP',
    'UNSUBSCRIBE',
    'Please stop messaging me.',
    'Do not contact me again.',
    'Remove me from your contact list.',
    'Please opt me out',
    'STOP ALL',
    'Take me off your list',
  ]
  for (const msg of cases) {
    const res = classifyOptOutIntent(msg)
    assert.equal(res.detected, true, `Expected detected=true for "${msg}"`)
    assert.equal(res.confidence, 'high', `Expected confidence=high for "${msg}"`)
    assert.equal(res.scope, 'global', `Expected scope=global for "${msg}"`)
  }
})

test('Opt-Out Classifier — channel-specific opt-out requests', () => {
  for (const msg of [
    'Stop WhatsApp messages.',
    'Please do not message me on WhatsApp.',
    'Unsubscribe from WhatsApp',
  ]) {
    const res = classifyOptOutIntent(msg)
    assert.equal(res.detected, true, `Expected detected=true for "${msg}"`)
    assert.equal(res.confidence, 'high', `Expected confidence=high for "${msg}"`)
    assert.equal(res.scope, 'whatsapp', `Expected scope=whatsapp for "${msg}"`)
  }

  for (const msg of [
    'Unsubscribe me from emails.',
    'Stop sending emails.',
    'No more email newsletters please.',
  ]) {
    const res = classifyOptOutIntent(msg)
    assert.equal(res.detected, true, `Expected detected=true for "${msg}"`)
    assert.equal(res.confidence, 'high', `Expected confidence=high for "${msg}"`)
    assert.equal(res.scope, 'email', `Expected scope=email for "${msg}"`)
  }

  // Both channels named -> global scope
  const both = classifyOptOutIntent('Stop sending WhatsApp messages and unsubscribe me from emails.')
  assert.equal(both.detected, true)
  assert.equal(both.confidence, 'high')
  assert.equal(both.scope, 'global')
})

test('Opt-Out Classifier — negation and false-positive protection', () => {
  const nonOptOuts = [
    "Don't stop sending updates.",
    'No need to stop.',
    'I want to stop by tomorrow.',
    'The bus stop is nearby.',
    "I'm not interested in this product.",
    "Do not unsubscribe me, I'm still comparing options.",
    'Please continue messaging me with property listings.',
    '',
    '   ',
  ]
  for (const msg of nonOptOuts) {
    const res = classifyOptOutIntent(msg)
    assert.equal(res.detected, false, `Expected detected=false for "${msg}"`)
    assert.equal(res.confidence, 'none', `Expected confidence=none for "${msg}"`)
    assert.equal(res.scope, 'none', `Expected scope=none for "${msg}"`)
  }
})

test('Opt-Out Classifier — case and punctuation variants', () => {
  for (const msg of ['  stop!!!  ', 'Stop.', '"UNSUBSCRIBE!"', 'opt-out...', 'do not   contact   me!']) {
    const res = classifyOptOutIntent(msg)
    assert.equal(res.detected, true, `Expected detected=true for "${msg}"`)
    assert.equal(res.confidence, 'high', `Expected confidence=high for "${msg}"`)
    assert.equal(res.scope, 'global', `Expected scope=global for "${msg}"`)
  }
})

test('Opt-Out Classifier — multilingual tested subset (Hindi/Hinglish, Tamil/Tanglish, mixed)', () => {
  const globalMultilingual = [
    'Mujhe message mat bhejo',
    'call mat karo',
    'unsubscribe karo',
    'मैसेज मत भेजो',
    'enaku message vendam',
    'message anupathinga',
    'nirthunga',
    'நிறுத்துங்கள்',
    'மெசேஜ் அனுப்பாதீங்க',
    'தொடர்பு கொள்ளாதீர்கள்',
  ]
  for (const msg of globalMultilingual) {
    const res = classifyOptOutIntent(msg)
    assert.equal(res.detected, true, `Expected detected=true for "${msg}"`)
    assert.equal(res.confidence, 'high', `Expected confidence=high for "${msg}"`)
    assert.equal(res.scope, 'global', `Expected scope=global for "${msg}"`)
  }

  assert.equal(classifyOptOutIntent('email mat bhejo').scope, 'email')
  assert.equal(classifyOptOutIntent('whatsapp anupathinga').scope, 'whatsapp')
})

test('Opt-Out Classifier — ambiguous expressions are flagged without high-confidence global opt-out', () => {
  const ambiguous = [
    'Leave me alone',
    'Too many messages',
    'Stop it',
    "Don't spam me",
    'Enough emails',
  ]
  for (const msg of ambiguous) {
    const res = classifyOptOutIntent(msg)
    assert.equal(res.detected, true, `Expected detected=true for "${msg}"`)
    assert.equal(res.confidence, 'ambiguous', `Expected confidence=ambiguous for "${msg}"`)
    assert.equal(res.scope, 'none', `Expected scope=none for "${msg}"`)
  }
})

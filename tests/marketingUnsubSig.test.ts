import { test, describe, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  marketingUnsubSig,
  marketingUnsubSigLegacy,
  verifyMarketingUnsubSig,
} from '../lib/email/marketingToken.ts'
import { generateActionToken, verifyActionToken } from '../lib/email/actionToken.ts'
import { DEV_FALLBACK_SECRET } from '../lib/email/signingSecret.ts'

/**
 * The engagement engine ran weekly from July 2026 with EMAIL_ACTION_SECRET
 * unset, so five months of delivered email carries unsubscribe links signed
 * with the secret committed in this repository. Those links have no expiry.
 *
 * Setting a real secret is correct and fixes a forgeable task action token —
 * but it would also make every one of those opt-outs answer "invalid link",
 * and a recipient who cannot unsubscribe reports spam instead. So this route,
 * and only this route, honours the old signature too.
 *
 * What these pin down is the "only this route" half. The grace must not leak
 * into task action tokens, where the same fallback let a stranger approve or
 * complete work as a genuine assignee.
 */

const ORIGINAL = {
  secret: process.env.EMAIL_ACTION_SECRET,
  node:   process.env.NODE_ENV,
  vercel: process.env.VERCEL_ENV,
}

// @types/node declares NODE_ENV read-only, so go through a mutable view of the
// same object — a test harness reaching into its own process, not a pattern to
// copy into application code.
const env = process.env as Record<string, string | undefined>

function setEnv(secret?: string, nodeEnv?: string, vercelEnv?: string) {
  if (secret === undefined) delete env.EMAIL_ACTION_SECRET
  else env.EMAIL_ACTION_SECRET = secret
  if (nodeEnv === undefined) delete env.NODE_ENV
  else env.NODE_ENV = nodeEnv
  if (vercelEnv === undefined) delete env.VERCEL_ENV
  else env.VERCEL_ENV = vercelEnv
}

afterEach(() => {
  setEnv(ORIGINAL.secret, ORIGINAL.node, ORIGINAL.vercel)
})

const REAL = 'a-real-secret-of-sufficient-length'
const USER = '8f14e45f-ceea-467a-9575-7f0c0b0a1234'
const OTHER = '0c6ab1de-3f28-4e21-8b90-b7a1f2c3d4e5'

describe('verifyMarketingUnsubSig — which key signed the link', () => {
  test('a link signed with the configured secret reads as current', () => {
    setEnv(REAL, 'production')
    assert.equal(verifyMarketingUnsubSig(USER, marketingUnsubSig(USER)), 'current')
  })

  test('a link signed with the committed dev secret reads as legacy', () => {
    setEnv(REAL, 'production')
    assert.equal(verifyMarketingUnsubSig(USER, marketingUnsubSigLegacy(USER)), 'legacy')
  })

  test('the two signatures genuinely differ, or the case above proves nothing', () => {
    setEnv(REAL, 'production')
    assert.notEqual(marketingUnsubSig(USER), marketingUnsubSigLegacy(USER))
  })

  test('a signature for another user is refused — no cross-user opt-out', () => {
    setEnv(REAL, 'production')
    assert.equal(verifyMarketingUnsubSig(USER, marketingUnsubSig(OTHER)), false)
    assert.equal(verifyMarketingUnsubSig(USER, marketingUnsubSigLegacy(OTHER)), false)
  })

  test('garbage is refused under both keys', () => {
    setEnv(REAL, 'production')
    assert.equal(verifyMarketingUnsubSig(USER, 'not-a-signature'), false)
  })

  test('an empty user or signature is refused rather than matched', () => {
    setEnv(REAL, 'production')
    assert.equal(verifyMarketingUnsubSig('', marketingUnsubSig(USER)), false)
    assert.equal(verifyMarketingUnsubSig(USER, ''), false)
  })

  test('a multi-byte signature is refused cleanly, not thrown on', () => {
    // timingSafeEqual throws on a byte-length mismatch, which is how a
    // tampered link once became a 500 instead of a 400.
    setEnv(REAL, 'production')
    assert.equal(verifyMarketingUnsubSig(USER, 'अमान्य-हस्ताक्षर'), false)
  })

  test('a signature one byte short is refused, not compared', () => {
    setEnv(REAL, 'production')
    const sig = marketingUnsubSig(USER)
    assert.equal(verifyMarketingUnsubSig(USER, sig.slice(0, -1)), false)
  })
})

describe('verifyMarketingUnsubSig — with the secret still unset in production', () => {
  // The state the deployment was actually in: nothing can be signed with the
  // current key, so every live link is a legacy one.
  test('does not throw, even though signing does', () => {
    setEnv(undefined, 'production')
    assert.throws(() => marketingUnsubSig(USER))
    assert.doesNotThrow(() => verifyMarketingUnsubSig(USER, marketingUnsubSigLegacy(USER)))
  })

  test('still honours a legacy link', () => {
    setEnv(undefined, 'production')
    assert.equal(verifyMarketingUnsubSig(USER, marketingUnsubSigLegacy(USER)), 'legacy')
  })

  test('still refuses a forged one', () => {
    setEnv(undefined, 'production')
    assert.equal(verifyMarketingUnsubSig(USER, 'forged'), false)
  })
})

describe('the grace does NOT extend to task action tokens', () => {
  // This is the whole reason the legacy helper is exported from marketingToken
  // and not from signingSecret: unsubscribing someone is an annoyance, acting
  // as them on a task is not.
  test('a dev-signed action token is refused once a real secret is set', () => {
    setEnv(undefined, 'development')
    const token = generateActionToken('task-1', 'user-1', 'approve')

    setEnv(REAL, 'production')
    assert.throws(() => verifyActionToken(token), /invalid signature/)
  })

  test('the dev fallback is what signed it, so the case above is honest', () => {
    setEnv(undefined, 'development')
    const devToken = generateActionToken('task-1', 'user-1', 'approve')

    setEnv(DEV_FALLBACK_SECRET, 'production')
    assert.doesNotThrow(() => verifyActionToken(devToken))
  })
})

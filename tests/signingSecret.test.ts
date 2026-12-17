import { test, describe, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  signingSecret,
  ipHashSalt,
  MissingSigningSecretError,
  DEV_FALLBACK_SECRET,
  MIN_SECRET_LENGTH,
} from '../lib/email/signingSecret.ts'

/** Restore the environment after every case so order never matters. */
const ORIGINAL = {
  secret: process.env.EMAIL_ACTION_SECRET,
  node:   process.env.NODE_ENV,
  vercel: process.env.VERCEL_ENV,
}

// @types/node declares NODE_ENV read-only, so go through a mutable view of the
// same object. This is a test harness reaching into its own process — not a
// pattern to copy into application code.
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

const GOOD = 'a-real-secret-of-sufficient-length'

describe('signingSecret — the authentication boundary', () => {
  test('returns the configured secret when one is set', () => {
    setEnv(GOOD, 'production')
    assert.equal(signingSecret(), GOOD)
  })

  test('REFUSES to sign in production when unset — the bug this fixes', () => {
    setEnv(undefined, 'production')
    assert.throws(() => signingSecret(), MissingSigningSecretError)
  })

  test('refuses on VERCEL_ENV=production even if NODE_ENV says otherwise', () => {
    setEnv(undefined, 'development', 'production')
    assert.throws(() => signingSecret(), MissingSigningSecretError)
  })

  test('never returns the committed fallback in production', () => {
    setEnv(undefined, 'production')
    let returned: string | undefined
    try { returned = signingSecret() } catch { /* expected */ }
    assert.notEqual(returned, DEV_FALLBACK_SECRET)
    assert.equal(returned, undefined)
  })

  // ABSENT is fatal, SHORT is not — a short key that is genuinely private is a
  // different (and far harder) problem than one published in this repo. Refusing
  // on length would risk breaking a production whose secret happens to be short,
  // for almost no security gain.
  test('a too-short secret is USED, not refused — no new failure mode', () => {
    const short = 'x'.repeat(MIN_SECRET_LENGTH - 1)
    setEnv(short, 'production')
    assert.equal(signingSecret(), short)
  })

  test('a secret of exactly the minimum length is accepted', () => {
    const exact = 'y'.repeat(MIN_SECRET_LENGTH)
    setEnv(exact, 'production')
    assert.equal(signingSecret(), exact)
  })

  test('a short secret is still never the committed fallback', () => {
    const short = 'z'.repeat(4)
    setEnv(short, 'production')
    assert.notEqual(signingSecret(), DEV_FALLBACK_SECRET)
  })

  test('falls back outside production, so npm run dev needs no .env.local', () => {
    setEnv(undefined, 'development')
    assert.equal(signingSecret(), DEV_FALLBACK_SECRET)
  })

  test('falls back when NODE_ENV is unset entirely (bare node, tests)', () => {
    setEnv(undefined, undefined)
    assert.equal(signingSecret(), DEV_FALLBACK_SECRET)
  })

  test('a preview deployment with no secret still refuses', () => {
    setEnv(undefined, 'production', 'preview')
    assert.throws(() => signingSecret(), MissingSigningSecretError)
  })

  test('the error names the feature, so a failed deploy is diagnosable', () => {
    setEnv(undefined, 'production')
    assert.throws(
      () => signingSecret('a marketing unsubscribe link'),
      (e: Error) => e.message.includes('a marketing unsubscribe link')
                 && e.message.includes('EMAIL_ACTION_SECRET'),
    )
  })

  test('an empty string is absent, not a zero-length key', () => {
    setEnv('', 'production')
    assert.throws(() => signingSecret(), MissingSigningSecretError)
  })
})

describe('ipHashSalt — the privacy measure', () => {
  test('returns the configured secret when set', () => {
    setEnv(GOOD, 'production')
    assert.equal(ipHashSalt(), GOOD)
  })

  test('NEVER throws in production — a public form must not 500 over a salt', () => {
    setEnv(undefined, 'production')
    assert.doesNotThrow(() => ipHashSalt())
    assert.equal(ipHashSalt(), DEV_FALLBACK_SECRET)
  })

  test('uses a short secret as-is, like signingSecret does', () => {
    setEnv('short', 'production')
    assert.equal(ipHashSalt(), 'short')
  })

  test('agrees with signingSecret whenever a real secret is configured', () => {
    setEnv(GOOD, 'production')
    assert.equal(ipHashSalt(), signingSecret())
  })
})

describe('the two accessors fail in opposite directions', () => {
  test('same missing input: one throws, the other returns', () => {
    setEnv(undefined, 'production')
    assert.throws(() => signingSecret())
    assert.doesNotThrow(() => ipHashSalt())
  })
})

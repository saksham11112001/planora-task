import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isMsmeStorageUrl } from '../lib/msme/storageUrl.ts'

const SUPA = 'https://abcdefgh.supabase.co'
const OK   = `${SUPA}/storage/v1/object/public/attachments/msme/org-1/vendor-1/1764000000000.pdf`

test('absent is allowed — a declaration need not have a certificate', () => {
  assert.equal(isMsmeStorageUrl(null, SUPA), true)
  assert.equal(isMsmeStorageUrl(undefined, SUPA), true)
})

test('anything that is not a string is rejected', () => {
  assert.equal(isMsmeStorageUrl(42, SUPA), false)
  assert.equal(isMsmeStorageUrl({ url: OK }, SUPA), false)
  assert.equal(isMsmeStorageUrl([OK], SUPA), false)
})

test('our own uploads pass', () => {
  assert.equal(isMsmeStorageUrl('r2:msme/org-1/vendor-1/1764000000000.pdf', SUPA), true)
  assert.equal(isMsmeStorageUrl(OK, SUPA), true)
})

test('a trailing slash on the configured origin does not break the match', () => {
  assert.equal(isMsmeStorageUrl(OK, `${SUPA}/`), true)
})

// ── The hole this function exists to close ────────────────────────────────

test('an outside URL that merely CONTAINS our storage path is rejected', () => {
  // The previous check used includes(), so every one of these passed and was
  // stored as the vendor's certificate for the firm to click.
  for (const bad of [
    'https://evil.example/x?=/storage/v1/object/public/attachments/msme/a.pdf',
    'https://evil.example/storage/v1/object/public/attachments/msme/a.pdf',
    'https://evil.example#/storage/v1/object/public/attachments/msme/a.pdf',
    `https://evil.example/${SUPA}/storage/v1/object/public/attachments/msme/a.pdf`,
  ]) {
    assert.equal(isMsmeStorageUrl(bad, SUPA), false, bad)
  }
})

test('a lookalike origin is rejected', () => {
  assert.equal(
    isMsmeStorageUrl('https://abcdefgh.supabase.co.evil.example/storage/v1/object/public/attachments/msme/a.pdf', SUPA),
    false,
  )
})

test('another bucket on our own origin is rejected', () => {
  assert.equal(
    isMsmeStorageUrl(`${SUPA}/storage/v1/object/public/avatars/msme/a.pdf`, SUPA),
    false,
  )
})

test('a path outside msme/ on our own origin is rejected', () => {
  assert.equal(
    isMsmeStorageUrl(`${SUPA}/storage/v1/object/public/attachments/tasks/a.pdf`, SUPA),
    false,
  )
})

test('r2 keys outside msme/ are rejected', () => {
  assert.equal(isMsmeStorageUrl('r2:tasks/org-1/a.pdf', SUPA), false)
  assert.equal(isMsmeStorageUrl('r2:../msme/a.pdf', SUPA), false)
})

test('javascript and data URLs are rejected', () => {
  assert.equal(isMsmeStorageUrl('javascript:alert(1)', SUPA), false)
  assert.equal(isMsmeStorageUrl('data:text/html;base64,PHNjcmlwdD4=', SUPA), false)
})

test('with no configured origin, http URLs are refused rather than guessed', () => {
  // Nothing can be proven about the origin, and waving it through would put
  // the hole straight back.
  assert.equal(isMsmeStorageUrl(OK, undefined), false)
  assert.equal(isMsmeStorageUrl(OK, ''), false)
  // r2 keys still pass: they are not URLs and cannot leave our bucket.
  assert.equal(isMsmeStorageUrl('r2:msme/org-1/vendor-1/1.pdf', undefined), true)
  // And absence is still absence.
  assert.equal(isMsmeStorageUrl(null, undefined), true)
})

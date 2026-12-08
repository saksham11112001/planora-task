import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  istDate,
  slotRow,
  ceilingVerdict,
  insertVerdict,
} from '../lib/email/gateRules.ts'

// ── slotRow: the column name that was the whole bug ─────────────────────────

test('the slot row writes event_type, never email_type', () => {
  // create_email_log.sql made `email_type`, the gate writes `event_type`, and
  // nothing reconciled them for a long time. Pin the name so a future
  // "tidy-up" cannot quietly put the drift back.
  const row = slotRow('user-1', 'task_commented', Date.UTC(2026, 11, 8, 12, 0, 0))
  assert.deepEqual(Object.keys(row).sort(), ['event_type', 'sent_date', 'user_id'])
  assert.equal(row.event_type, 'task_commented')
  assert.equal(row.user_id, 'user-1')
})

// ── istDate: the window is IST, not UTC ────────────────────────────────────

test('the day is the IST day, not the UTC one', () => {
  // 20:00 UTC on the 8th is already 01:30 IST on the 9th. Dating this row
  // "the 8th" would give the recipient a second slot before breakfast.
  assert.equal(istDate(Date.UTC(2026, 11, 8, 20, 0, 0)), '2026-12-09')
  assert.equal(istDate(Date.UTC(2026, 11, 8, 12, 0, 0)), '2026-12-08')
})

test('the IST day does not roll over at UTC midnight', () => {
  // 23:00 UTC and 00:00 UTC sit either side of the UTC date line but are the
  // same IST working day, so they must share a slot.
  assert.equal(
    istDate(Date.UTC(2026, 11, 8, 23, 0, 0)),
    istDate(Date.UTC(2026, 11, 9, 0, 0, 0)),
  )
})

// ── ceilingVerdict: the per-user daily quota guard ─────────────────────────

test('below the ceiling the send proceeds', () => {
  assert.equal(ceilingVerdict(3, false, 10), 'proceed')
  assert.equal(ceilingVerdict(0, false, 10), 'proceed')
})

test('at and past the ceiling the send is held', () => {
  assert.equal(ceilingVerdict(10,  false, 10), 'hold')
  assert.equal(ceilingVerdict(500, false, 10), 'hold')
})

test('a count that could not be read fails open, not closed', () => {
  // An unreadable count tells us nothing. Treating it as "at the limit" would
  // silence every notification in the product on a transient database error.
  assert.equal(ceilingVerdict(null,      true, 10), 'proceed')
  assert.equal(ceilingVerdict(undefined, true, 10), 'proceed')
  assert.equal(ceilingVerdict(9999,      true, 10), 'proceed')
})

test('a missing count with no error is treated as none sent yet', () => {
  assert.equal(ceilingVerdict(null,      false, 10), 'proceed')
  assert.equal(ceilingVerdict(undefined, false, 10), 'proceed')
})

test('a ceiling of one still allows the first send', () => {
  // The behaviour the narrow unique key used to impose by accident.
  assert.equal(ceilingVerdict(0, false, 1), 'proceed')
  assert.equal(ceilingVerdict(1, false, 1), 'hold')
})

// ── insertVerdict: telling "already sent" apart from "gate broken" ─────────

test('a unique violation means it already went out today', () => {
  assert.equal(insertVerdict('23505'), 'already-sent')
})

test('a missing column is a broken gate, not a taken slot', () => {
  // This is the exact drift: 42703 from Postgres, PGRST204 from PostgREST.
  // Reading either as "already sent" would silently stop all mail; reading it
  // as a broken gate makes the caller fail open and log.
  assert.equal(insertVerdict('42703'),    'gate-broken')
  assert.equal(insertVerdict('PGRST204'), 'gate-broken')
})

test('an error with no code at all is a broken gate', () => {
  assert.equal(insertVerdict(undefined), 'gate-broken')
  assert.equal(insertVerdict(null),      'gate-broken')
  assert.equal(insertVerdict(''),        'gate-broken')
})

test('a near-miss code is not mistaken for a unique violation', () => {
  // 23503 is a foreign-key violation — a deleted user, not a duplicate send.
  assert.equal(insertVerdict('23503'), 'gate-broken')
  assert.equal(insertVerdict('23502'), 'gate-broken')
})

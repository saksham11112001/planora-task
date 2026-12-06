/**
 * The thing that goes wrong with "Escape closes the modal" is not the simple
 * case — it is two overlays open at once. A picker on top of a dialog, and one
 * Escape throwing away the half-filled form underneath.
 *
 * Run: npm test
 */
import { test, describe, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  pushEscapeOwner, releaseEscapeOwner, isTopmostEscapeOwner,
  escapeOwnerCount, resetEscapeOwners,
} from '../lib/hooks/escapeStack.ts'

beforeEach(() => resetEscapeOwners())

describe('escapeStack', () => {
  test('a single overlay owns Escape', () => {
    const a = pushEscapeOwner()
    assert.equal(isTopmostEscapeOwner(a), true)
  })

  // The whole reason this is a stack.
  test('with two open, only the top one acts', () => {
    const dialog = pushEscapeOwner()
    const picker = pushEscapeOwner()
    assert.equal(isTopmostEscapeOwner(picker), true)
    assert.equal(isTopmostEscapeOwner(dialog), false,
      'the dialog underneath must not close — that is the half-filled form')
  })

  test('closing the top hands Escape back to the one below', () => {
    const dialog = pushEscapeOwner()
    const picker = pushEscapeOwner()
    releaseEscapeOwner(picker)
    assert.equal(isTopmostEscapeOwner(dialog), true)
  })

  // Overlays do not always close in the order they opened.
  test('releasing out of order does not hand Escape to a dead owner', () => {
    const dialog = pushEscapeOwner()
    const picker = pushEscapeOwner()
    releaseEscapeOwner(dialog)
    assert.equal(isTopmostEscapeOwner(picker), true)
    assert.equal(isTopmostEscapeOwner(dialog), false)
    assert.equal(escapeOwnerCount(), 1)
  })

  test('releasing twice is harmless', () => {
    const a = pushEscapeOwner()
    releaseEscapeOwner(a)
    releaseEscapeOwner(a)
    assert.equal(escapeOwnerCount(), 0)
    assert.equal(isTopmostEscapeOwner(a), false)
  })

  test('a released owner never acts again', () => {
    const a = pushEscapeOwner()
    releaseEscapeOwner(a)
    assert.equal(isTopmostEscapeOwner(a), false, 'a closed overlay must ignore Escape')
  })

  test('nothing is topmost when nothing is open', () => {
    const a = pushEscapeOwner()
    releaseEscapeOwner(a)
    assert.equal(escapeOwnerCount(), 0)
  })

  test('tokens are distinct, so two overlays never share a claim', () => {
    const a = pushEscapeOwner()
    const b = pushEscapeOwner()
    assert.notEqual(a, b)
    assert.notEqual(a.id, b.id)
  })

  test('three deep unwinds one layer at a time', () => {
    const one = pushEscapeOwner()
    const two = pushEscapeOwner()
    const three = pushEscapeOwner()
    assert.equal(isTopmostEscapeOwner(three), true)
    releaseEscapeOwner(three)
    assert.equal(isTopmostEscapeOwner(two), true)
    releaseEscapeOwner(two)
    assert.equal(isTopmostEscapeOwner(one), true)
  })

  test('re-registering after a release puts the overlay back on top', () => {
    const dialog = pushEscapeOwner()
    const picker = pushEscapeOwner()
    releaseEscapeOwner(picker)
    const reopened = pushEscapeOwner()
    assert.equal(isTopmostEscapeOwner(reopened), true)
    assert.equal(isTopmostEscapeOwner(dialog), false)
  })
})

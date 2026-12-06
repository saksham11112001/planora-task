/**
 * The task PATCH whitelist.
 *
 * These tests pin the two defects that made editing feel unreliable: a field
 * the UI sends being missing from the list entirely, and a refused field being
 * dropped without anyone being told.
 *
 * Run: npm test
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import {
  resolveTaskUpdate, refusedFieldsMessage, labelFor,
  MANAGER_FIELDS, OWN_TASK_FIELDS, OTHER_TASK_FIELDS,
} from '../lib/tasks/editableFields.ts'

describe('resolveTaskUpdate', () => {
  test('a manager can move a task to a project', () => {
    // The regression this file exists for: project_id was in no tier, so
    // "Add to project" stripped its only field and answered "Nothing to update".
    const r = resolveTaskUpdate({ project_id: 'p1' }, 'manager')
    assert.deepEqual(r.updates, { project_id: 'p1' })
    assert.deepEqual(r.refused, [])
  })

  test('the person who raised a task can move it too', () => {
    const r = resolveTaskUpdate({ project_id: 'p1' }, 'own')
    assert.deepEqual(r.updates, { project_id: 'p1' })
    assert.deepEqual(r.refused, [])
  })

  test('reports a refused field instead of dropping it in silence', () => {
    const r = resolveTaskUpdate({ title: 'New', frequency: 'weekly_mon' }, 'own')
    assert.deepEqual(r.updates, { title: 'New' })
    assert.deepEqual(r.refused, ['frequency'])
  })

  test('someone else task: status passes, descriptive fields are refused', () => {
    const r = resolveTaskUpdate({ status: 'completed', title: 'Nope' }, 'other')
    assert.deepEqual(r.updates, { status: 'completed' })
    assert.deepEqual(r.refused, ['title'])
  })

  test('an unknown field is refused, not ignored — a typo must not pass quietly', () => {
    const r = resolveTaskUpdate({ titel: 'typo' }, 'manager')
    assert.deepEqual(r.updates, {})
    assert.deepEqual(r.refused, ['titel'])
  })

  test('server-maintained keys and joined relations stay quiet', () => {
    // Several views spread a whole task object into the body. Complaining
    // about these would put a warning over an edit that saved correctly.
    const r = resolveTaskUpdate({
      title: 'Fine',
      id: 't1', org_id: 'o1', created_at: 'x', updated_at: 'y', created_by: 'u1',
      parent_task_id: null, is_archived: false, deleted_at: null,
      assignee: { id: 'u1' }, projects: { name: 'P' }, clients: null,
    }, 'manager')
    assert.deepEqual(r.updates, { title: 'Fine' })
    assert.deepEqual(r.refused, [])
  })

  test('a false or null value is still a value, not an absent field', () => {
    const r = resolveTaskUpdate({ is_billable: false, due_date: null }, 'manager')
    assert.deepEqual(r.updates, { is_billable: false, due_date: null })
  })

  test('tiers only ever narrow', () => {
    for (const f of OWN_TASK_FIELDS)   assert.ok(MANAGER_FIELDS.includes(f as never), `manager missing ${f}`)
    for (const f of OTHER_TASK_FIELDS) assert.ok(OWN_TASK_FIELDS.includes(f as never), `own missing ${f}`)
  })

  test('self-approval and schedule fanout stay out of the own-task tier', () => {
    for (const f of ['approval_status', 'approved_by', 'approved_at',
                     'is_recurring', 'frequency', 'next_occurrence_date', 'sort_order']) {
      assert.ok(!OWN_TASK_FIELDS.includes(f as never), `${f} must not be self-editable`)
    }
  })
})

describe('refusedFieldsMessage', () => {
  test('names one field in the words the user would use', () => {
    assert.equal(
      refusedFieldsMessage(['due_date']),
      'The due date was not saved — you do not have permission to change it on this task.',
    )
  })

  test('joins two, and three, readably', () => {
    assert.match(refusedFieldsMessage(['title', 'due_date']), /title and due date were not saved/)
    assert.match(refusedFieldsMessage(['title', 'due_date', 'frequency']),
      /title, due date and repeat schedule were not saved/)
  })

  test('is empty when nothing was refused, so no toast fires', () => {
    assert.equal(refusedFieldsMessage([]), '')
  })

  test('falls back to a readable name for an unmapped field', () => {
    assert.equal(labelFor('some_new_field'), 'some new field')
    assert.equal(labelFor('reviewer_id'), 'reviewer')
  })
})

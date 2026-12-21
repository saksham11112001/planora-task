import { inngest }           from '../client'
import { createAdminClient } from '@/lib/supabase/admin'
import { nextOccurrence }    from '@/lib/utils/recurringSchedule'
import { todayInCountry }    from '@/lib/locale/countries'
import { localCronTriggers, orgScopeAtLocalTime } from '../orgClock'

/**
 * Runs at 7:00 AM in each org's own timezone.
 * Finds recurring task templates whose next_occurrence_date is today or earlier,
 * spawns a new task instance, then advances next_occurrence_date.
 *
 * One cron trigger per timezone group; the first is 'TZ=Asia/Kolkata 0 7 * * *',
 * the same instant as the '30 1 * * *' UTC expression it replaces. An Indian
 * firm's tasks appear at 7:00 AM as they always have; a Sydney firm's now appear
 * at 7:00 AM Sydney instead of 12:30 PM.
 */
export const recurringSpawn = inngest.createFunction(
  {
    id:          'recurring-spawn',
    name:        'Daily: spawn recurring task instances',
    concurrency: { limit: 1 },
  },
  localCronTriggers(7, 0),

  async ({ step }) => {
    const admin = createAdminClient()

    // Whose 7 AM is it? This function has one trigger per timezone, so most
    // of its runs belong to a zone with no orgs in it and do nothing.
    const scope = await orgScopeAtLocalTime(admin, 7, 0)
    if (!scope) {
      return { skipped: 'no country at 07:00 local', templates_checked: 0, tasks_spawned: 0, capped: false }
    }
    if (scope.onlyOrgIds?.length === 0) {
      return { skipped: `no orgs in ${scope.countries.join(',')}`, templates_checked: 0, tasks_spawned: 0, capped: false }
    }

    // Query bound: the latest calendar date among the countries this firing
    // covers. Each template is then checked against its OWN org's date, so a
    // wider bound can only over-fetch, never spawn early. For a firing that
    // covers India alone this is the same IST date the job always used — the
    // query it issues is unchanged.
    const today = scope.countries
      .map(c => todayInCountry(c))
      .reduce((a, b) => (a > b ? a : b))

    // One step is spent per template below, and Inngest starts refusing work
    // around a thousand, so this stays a bounded slice rather than everything
    // due. Templates are ordered oldest-first so a backlog drains in order
    // instead of the same rows being served every morning.
    const TEMPLATE_LIMIT = 500

    const templates = await step.run('fetch-due-recurring-templates', async () => {
      // The error was previously not even destructured. A failed read handed
      // back null, became [], and the run finished reporting
      // "templates_checked: 0" — indistinguishable from "nothing was due".
      // That is precisely how the CA spawner went ten days creating nothing
      // while looking healthy. Throwing fails the run, which is what the
      // job-failure alert watches.
      let q = admin.from('tasks')
        .select('id, title, priority, assignee_id, approver_id, project_id, client_id, org_id, frequency, next_occurrence_date, approval_required, custom_fields')
        .eq('is_recurring', true)
        .lte('next_occurrence_date', today)
        .neq('is_archived', true)
      // Restricted only when the firing is NOT the default country. Leaving
      // India's query untouched is the strongest guarantee that India's
      // spawning still selects exactly the same rows; the handful of orgs
      // elsewhere are removed by scope.includes() right after.
      if (scope.onlyOrgIds) q = q.in('org_id', scope.onlyOrgIds)

      const { data, error } = await q
        .order('next_occurrence_date', { ascending: true })
        .limit(TEMPLATE_LIMIT)
      if (error) {
        console.error('[recurringSpawn] fetch due templates:', error.message)
        throw new Error(`Could not read due recurring templates: ${error.message}`)
      }
      // NOT filtered here. The cap check below reads this length, and a run
      // that fetched the full 500 then filtered to 400 would report
      // 'capped: false' while leaving work behind. Out-of-scope templates are
      // skipped at the loop instead, and the memoised step value stays the
      // same shape it was before.
      return data ?? []
    })

    // Hitting the cap means there was more due than we took. Silence here is
    // the same lie in a different shape — the overflow would simply never be
    // spawned, with nothing in the result to say so. It is reported below and
    // drains on the next run, because the slice is ordered by due date.
    const capped = templates.length >= TEMPLATE_LIMIT
    if (capped) {
      console.warn(`[recurringSpawn] hit the ${TEMPLATE_LIMIT}-template ceiling — the remainder spawns on the next run`)
    }

    let spawned = 0

    for (const tmpl of templates) {
      // Not this firing's org — it gets its own 7 AM. Skipped before the step
      // so no step is spent, and so India's run does not touch a firm abroad.
      if (!scope.includes(tmpl.org_id as string)) continue

      await step.run(`spawn-${tmpl.id}`, async () => {
        const granularFreq = (tmpl as any).custom_fields?._granular_frequency || tmpl.frequency
        const spawnDate    = tmpl.next_occurrence_date

        // The fetch was bounded by the latest date in this firing, which can
        // be a day ahead of an org further west. Checking each template
        // against its own org's date is what stops a task being created the
        // day before it is due there.
        if (spawnDate > scope.todayFor(tmpl.org_id as string)) return

        // Guard: if an instance already exists for this template + date, skip insert.
        // This makes the step idempotent so Inngest retries don't create duplicates.
        const { data: existing } = await admin.from('tasks')
          .select('id')
          .eq('parent_recurring_id', tmpl.id)
          .eq('due_date', spawnDate)
          .maybeSingle()

        if (!existing) {
          const { error } = await admin.from('tasks').insert({
            org_id:              tmpl.org_id,
            title:               tmpl.title,
            priority:            tmpl.priority,
            status:              'todo',
            assignee_id:         tmpl.assignee_id,
            project_id:          tmpl.project_id,
            client_id:           tmpl.client_id,
            approval_required:   tmpl.approval_required,
            // Carried from the template alongside approval_required. Copying
            // one without the other produced an occurrence that REQUIRES
            // approval with nobody designated to give it, which then falls
            // back to "any manager" — so a template whose approver is a member
            // (a team lead signing off their own reports' work) spawned tasks
            // that same person was not allowed to approve.
            approver_id:         tmpl.approver_id ?? null,
            is_recurring:        false,
            parent_recurring_id: tmpl.id,
            due_date:            spawnDate,
            created_by:          null,
          })
          if (error) {
            console.error(`[recurringSpawn] Failed to spawn task ${tmpl.id}:`, error.message)
            return
          }
          spawned++
        }

        // Always advance next_occurrence_date (idempotent — safe to re-run)
        const nextDate = nextOccurrence(granularFreq, spawnDate)
        await admin.from('tasks')
          .update({ next_occurrence_date: nextDate })
          .eq('id', tmpl.id)
      })
    }

    return { templates_checked: templates.length, tasks_spawned: spawned, capped }
  }
)

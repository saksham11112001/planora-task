/**
 * "Does this compliance task come round once a year?"
 *
 * There is no `frequency` column on `ca_master_tasks`. The Frequency dropdown
 * in CA Compliance › Master Tasks is a generator, not a stored field: it walks
 * the financial year in steps (monthly = 1 month, quarterly = 3, half-yearly =
 * 6, annual = 12) and writes the resulting due dates into the `dates` JSONB,
 * keyed by month.
 *
 * A master-task row covers exactly one financial year — `org_id + code +
 * financial_year` is its unique key — so the number of entries in `dates` is
 * the number of times that task falls due in a year. One entry means annual.
 *
 * Reading the schedule beats reading a stored label: a task edited by hand down
 * to a single date is annual in practice whatever it was first created as, and
 * this says so.
 */

/**
 * True / false when the schedule can be read, null when it cannot.
 *
 * Null is not "no" — it means there was no master task to ask, which happens
 * for CA tasks created by the importer or the client portal. Callers decide
 * what to do with it; `isAnnualComplianceTask` below treats it as not annual,
 * so an unknown task stays on the everyday board rather than being hidden.
 */
export function isAnnualSchedule(dates: unknown): boolean | null {
  if (dates === null || dates === undefined) return null
  if (typeof dates !== 'object' || Array.isArray(dates)) return null
  return Object.keys(dates as Record<string, unknown>).length === 1
}

/**
 * True when a task row is a CA compliance task whose master task falls due once
 * a year. Reads `_ca_annual`, which TasksFetcher derives with the function
 * above — a spawned task carries no cadence of its own.
 */
export function isAnnualComplianceTask(t: unknown): boolean {
  if (!t || typeof t !== 'object') return false
  const task = t as { custom_fields?: { _ca_compliance?: unknown }; _ca_annual?: unknown }
  if (task.custom_fields?._ca_compliance !== true) return false
  // Strict true: null and undefined both mean "unknown", and unknown is not a
  // reason to hide a statutory filing from the board somebody checks daily.
  return task._ca_annual === true
}

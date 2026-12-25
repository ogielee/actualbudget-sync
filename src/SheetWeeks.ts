/**
 * Pure helpers for sheet-sync: which yearly tab to read, and which weekly
 * columns of it to sum. Kept free of I/O so they can be unit-tested.
 *
 * Each year has its own tab, named "Budget <year> v2". Its row 2 holds one
 * column per Monday, plus a "Total" column after each month. A week belongs to
 * the tab (and month) of its Monday, so the week of Mon 2026-12-28 lives in the
 * 2026 tab and keeps budgeting December through Sun 2027-01-03.
 */

export const MS_PER_DAY = 86400000

export type HeaderCell = string | number | null | undefined

export type WeekCol = { colIdx: number; date: Date }

export type WeekSelection = {
  currentWeek: WeekCol
  /** YYYY-MM of the current week's Monday: the Actual month to budget. */
  targetMonth: string
  /** The target month's week columns up to and including the current week. */
  weekCols: WeekCol[]
}

export function toISO(d: Date): string {
  return d.toISOString().slice(0, 10)
}

/** Return YYYY-MM for a date, read in UTC so it doesn't shift by local timezone. */
export function monthKey(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`
}

/** The tab name for a given year. */
export function tabNameForYear(year: number): string {
  return `Budget ${year} v2`
}

/**
 * The tabs that could hold the week containing `today`, most recent first.
 * That week's Monday falls between today-6 and today, so it is in either
 * today's year or — during Jan 1–6 — the previous year.
 */
export function candidateTabNames(today: Date, override?: string): string[] {
  if (override) return [override]
  const weekStartYear = new Date(
    today.getTime() - 6 * MS_PER_DAY,
  ).getUTCFullYear()
  const thisYear = today.getUTCFullYear()
  return thisYear === weekStartYear
    ? [tabNameForYear(thisYear)]
    : [tabNameForYear(thisYear), tabNameForYear(weekStartYear)]
}

/**
 * Parse a week-header cell into a UTC-midnight Date. Google returns
 * UNFORMATTED_VALUE, so real dates come back as serial numbers; dates typed as
 * text come back as ISO strings ("2027-01-04"). Anything else (e.g. "Total")
 * is not a week column.
 */
export function parseHeaderDate(raw: HeaderCell): Date | null {
  if (typeof raw === "number") {
    // Serial 0 = Dec 30 1899; 25569 = days from there to the Unix epoch.
    // Math.round drops float dust.
    return new Date((Math.round(raw) - 25569) * MS_PER_DAY)
  }
  if (typeof raw === "string") {
    const m = raw.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/)
    if (!m) return null
    return new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00Z`)
  }
  return null
}

/**
 * True if any data row (row 3 onward) has a non-zero amount in column
 * `colIdx`. A week column with nothing filled in yet would otherwise sync as
 * $0 for every category and $0 income.
 */
export function weekHasAmounts(
  rows: ReadonlyArray<ReadonlyArray<HeaderCell>>,
  colIdx: number,
): boolean {
  for (let r = 2; r < rows.length; r++) {
    const v = rows[r]?.[colIdx]
    const n =
      typeof v === "number" ? v : typeof v === "string" ? parseFloat(v) : NaN
    if (!isNaN(n) && n !== 0) return true
  }
  return false
}

/**
 * Find the week column containing `today` in a tab's header row (row 2), and
 * the columns to sum for its month. Columns 0–1 are Category / Actual ID.
 * Returns undefined when no Monday-dated column covers today (Mon..Mon+6).
 */
export function selectWeeks(
  headerRow: ReadonlyArray<HeaderCell>,
  today: Date,
): WeekSelection | undefined {
  const pastWeeks: WeekCol[] = []
  for (let c = 2; c < headerRow.length; c++) {
    const d = parseHeaderDate(headerRow[c])
    if (d && d <= today) pastWeeks.push({ colIdx: c, date: d })
  }

  let latest: WeekCol | undefined
  for (const w of pastWeeks) {
    if (!latest || w.date > latest.date) latest = w
  }
  if (!latest || (today.getTime() - latest.date.getTime()) / MS_PER_DAY > 6) {
    return undefined
  }

  const currentWeek = latest
  const targetMonth = monthKey(currentWeek.date)
  const weekCols = pastWeeks.filter(
    (w) => monthKey(w.date) === targetMonth && w.date <= currentWeek.date,
  )
  return { currentWeek, targetMonth, weekCols }
}

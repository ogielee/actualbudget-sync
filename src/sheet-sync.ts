/**
 * sheet-sync: Weekly Google Sheets → Actual Budget sync
 *
 * Reads this year's "Budget <year> v2" tab from Google Sheets (falling back to
 * last year's tab during the first days of January, while December's final
 * week is still current — see SheetWeeks.ts), finds the weekly column
 * whose Monday-dated week contains today, and sets budgets for that column's
 * month — summing that month's weekly columns up to and including the current
 * week.  Anchoring to the week (not the calendar month) means a week that
 * straddles a month boundary keeps refreshing its own month until it ends
 * (e.g. the Jun 29 week stays current, and updates June, through Jul 5).  The
 * operation is idempotent — running it multiple times or editing a past week in
 * the sheet and re-running will produce the same correct result.
 */

import * as api from "@actual-app/api"
import { google } from "googleapis"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import {
  candidateTabNames,
  selectWeeks,
  tabNameForYear,
  toISO,
  weekHasAmounts,
} from "./SheetWeeks.ts"

// ── Config ────────────────────────────────────────────────────────────────────

function loadEnv(path: string): Record<string, string> {
  if (!existsSync(path)) return {}
  return Object.fromEntries(
    readFileSync(path, "utf8")
      .split("\n")
      .filter((l) => l.includes("=") && !l.startsWith("#"))
      .map((l) => {
        const i = l.indexOf("=")
        return [l.slice(0, i).trim(), l.slice(i + 1).trim()]
      }),
  )
}

const ENV_PATH =
  process.env.ENV_FILE ??
  join(process.env.USERPROFILE ?? "~", "akahu-sync", ".env")
const env = { ...loadEnv(ENV_PATH), ...process.env }

const SHEET_ID = env.GOOGLE_SHEETS_ID
// Optional: pin a specific tab instead of picking "Budget <year> v2" by date.
const TAB_OVERRIDE = env.SHEET_TAB_NAME?.trim() || undefined
const ACTUAL_SERVER = env.ACTUAL_SERVER
const ACTUAL_PASSWORD = env.ACTUAL_PASSWORD
const ACTUAL_SYNC_ID = env.ACTUAL_SYNC_ID
const ACTUAL_DATA =
  env.ACTUAL_DATA ?? join(process.env.USERPROFILE ?? "~", "akahu-sync", "data")
const DRY_RUN = process.argv.includes("--dry-run")
// --today=YYYY-MM-DD pretends it is that NZ date (for testing year rollovers;
// pair it with --dry-run).
const TODAY_ARG = process.argv
  .find((a) => a.startsWith("--today="))
  ?.slice("--today=".length)
if (TODAY_ARG && !/^\d{4}-\d{2}-\d{2}$/.test(TODAY_ARG)) {
  console.error(`--today must be YYYY-MM-DD, got "${TODAY_ARG}"`)
  process.exit(1)
}

for (const [k, v] of Object.entries({
  SHEET_ID,
  ACTUAL_SERVER,
  ACTUAL_PASSWORD,
  ACTUAL_SYNC_ID,
})) {
  if (!v) {
    console.error(`Missing required env var: ${k}`)
    process.exit(1)
  }
}

// ── Google Sheets auth ────────────────────────────────────────────────────────

function sheetsClient() {
  if (env.GOOGLE_SERVICE_ACCOUNT_KEY) {
    const auth = new google.auth.GoogleAuth({
      // strip a UTF-8 BOM that Windows tools may prepend to the secret
      credentials: JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_KEY.replace(/^﻿/, "")),
      scopes: ["https://www.googleapis.com/auth/spreadsheets"],
    })
    return google.sheets({ version: "v4", auth })
  }
  const auth = new google.auth.OAuth2(
    env.GOOGLE_OAUTH_CLIENT_ID,
    env.GOOGLE_OAUTH_CLIENT_SECRET,
  )
  auth.setCredentials({ refresh_token: env.GOOGLE_OAUTH_REFRESH_TOKEN })
  return google.sheets({ version: "v4", auth })
}

// ── Main ──────────────────────────────────────────────────────────────────────

type Row = (string | number | null)[]

async function main() {
  // Derive today in NZ time so week columns aren't excluded during the NZ
  // morning hours when GitHub Actions (UTC) is still on the previous date.
  // Parsed as a bare YYYY-MM-DD, so it is UTC midnight of the NZ date.
  const today = new Date(
    TODAY_ARG ??
      new Date().toLocaleDateString("en-CA", { timeZone: "Pacific/Auckland" }),
  )

  console.log(`\n=== Sheet Budget Sync ===`)
  console.log(`Date:  ${toISO(today)}${TODAY_ARG ? " (from --today)" : ""}`)
  if (DRY_RUN) console.log("Mode:  DRY RUN (no changes will be written)")
  console.log()

  // 1. Pick the yearly tab whose week columns contain today.
  //    Row 1 (index 0) = month name spans — ignored
  //    Row 2 (index 1) = headers: Category | Actual ID | date1 | date2 | ...
  const sheets = sheetsClient()
  const meta = await sheets.spreadsheets.get({
    spreadsheetId: SHEET_ID,
    fields: "sheets.properties.title",
  })
  const existingTabs = new Set(
    (meta.data.sheets ?? []).map((s) => s.properties?.title ?? ""),
  )
  const candidates = candidateTabNames(today, TAB_OVERRIDE)

  // Read every candidate tab that exists (at most two), then take the first
  // — most recent year — whose header row has a week containing today.
  const tabs = await Promise.all(
    candidates.map(async (name) => {
      if (!existingTabs.has(name)) return { name, rows: undefined }
      const resp = await sheets.spreadsheets.values.get({
        spreadsheetId: SHEET_ID,
        range: `'${name}'`,
        valueRenderOption: "UNFORMATTED_VALUE",
      })
      return { name, rows: (resp.data.values as Row[]) ?? [] }
    }),
  )

  let tabName: string | undefined
  let rows: Row[] = []
  let selection: ReturnType<typeof selectWeeks>
  for (const tab of tabs) {
    if (!tab.rows) {
      console.log(`Tab "${tab.name}": not found`)
      continue
    }
    const found =
      tab.rows.length >= 3 ? selectWeeks(tab.rows[1] ?? [], today) : undefined
    console.log(
      `Tab "${tab.name}": ${found ? "contains today's week" : "no week column for today"}`,
    )
    if (found) {
      tabName = tab.name
      rows = tab.rows
      selection = found
      break
    }
  }

  // Fail loudly (so the Actions run goes red and emails) rather than skipping:
  // a missing or undated tab would otherwise silently stop budgeting.
  if (!tabName || !selection) {
    console.error(
      `\nNo week column containing ${toISO(today)} in tab(s): ${candidates.map((n) => `"${n}"`).join(", ")}.` +
        `\nCreate the tab (copy last year's, then set row 2 to this year's Mondays) or set SHEET_TAB_NAME.`,
    )
    process.exit(1)
  }

  // Budget is written to the month the current week's Monday belongs to, summing
  // that month's weekly columns up to and including the current week.
  const { currentWeek, targetMonth, weekCols } = selection

  console.log()
  console.log(`Tab:          ${tabName}`)
  console.log(`Target month: ${targetMonth}`)
  console.log(
    `Current week: ${toISO(currentWeek.date)} (contains today ${toISO(today)})`,
  )
  console.log(
    `Week columns to sum: ${weekCols.map((w) => toISO(w.date)).join(", ")}`,
  )
  console.log()

  // A blank current week (e.g. a new year's tab not filled in yet) would set
  // every category to the month-to-date sum without this week — for the first
  // week of a month, $0 everywhere — and hold all money for next month. Refuse,
  // and fail so the Actions run goes red, rather than overwrite real budgets.
  if (!weekHasAmounts(rows, currentWeek.colIdx)) {
    console.error(
      `The ${toISO(currentWeek.date)} column in "${tabName}" has no amounts filled in.` +
        `\nNothing was written to Actual. Fill in that week's budget and re-run.`,
    )
    process.exit(1)
  }

  // Early heads-up for next year: warn in December if its tab doesn't exist
  // yet (shown as an annotation on the GitHub Actions run).
  const nextYearTab = tabNameForYear(today.getUTCFullYear() + 1)
  if (
    !TAB_OVERRIDE &&
    today.getUTCMonth() === 11 &&
    !existingTabs.has(nextYearTab)
  ) {
    console.log(
      `::warning::Tab "${nextYearTab}" doesn't exist yet. Create it before the first Monday of January or the sheet sync will fail.`,
    )
    console.log()
  }

  // 3. Connect to Actual Budget and build category name → id map
  console.log("Connecting to Actual Budget...")
  await api.init({
    serverURL: ACTUAL_SERVER!,
    password: ACTUAL_PASSWORD!,
    dataDir: ACTUAL_DATA,
  })
  await api.downloadBudget(ACTUAL_SYNC_ID!)

  const categories = await api.getCategories()
  // Actual Budget category names have frequency suffixes like "(W)", "(M)", "(Q)", "(Y)".
  // Strip them so "Mortgage (W)" matches the sheet row "Mortgage".
  const categoryByName = new Map(
    categories.map((c: { id: string; name: string }) => [
      c.name
        .trim()
        .replace(/\s*\([A-Z]\)$/i, "")
        .toLowerCase(),
      c.id,
    ]),
  )

  // 4. Build per-category sums; match sheet rows to Actual categories by name.
  //    Also capture the INCOME TOTAL row for the hold-for-next-month logic.
  type CategoryAmount = { actualId: string; name: string; amountCents: number }
  const updates: CategoryAmount[] = []
  let incomeTotalCents = 0
  let incomeRowFound = false

  for (let r = 2; r < rows.length; r++) {
    const row = rows[r] ?? []
    const name = String(row[0] ?? "").trim()
    if (!name) continue

    if (name.toLowerCase() === "income total") {
      let sum = 0
      for (const wc of weekCols) {
        const val = row[wc.colIdx]
        if (typeof val === "number") sum += val
        else if (typeof val === "string") {
          const n = parseFloat(val)
          if (!isNaN(n)) sum += n
        }
      }
      incomeTotalCents = Math.round(sum * 100)
      incomeRowFound = true
      continue
    }

    const actualId = categoryByName.get(name.toLowerCase())
    if (!actualId) continue // group header or unrecognised row — skip silently

    let sum = 0
    for (const wc of weekCols) {
      const val = row[wc.colIdx]
      if (typeof val === "number") sum += val
      else if (typeof val === "string") {
        const n = parseFloat(val)
        if (!isNaN(n)) sum += n
      }
    }

    updates.push({ actualId, name, amountCents: Math.round(sum * 100) })
  }

  if (updates.length === 0) {
    console.log(
      "No sheet rows matched any Actual Budget category. Nothing to sync.",
    )
    await api.shutdown()
    process.exit(0)
  }

  console.log(`Categories to sync (${updates.length}):`)
  for (const u of updates) {
    console.log(`  ${u.name.padEnd(35)} $${(u.amountCents / 100).toFixed(2)}`)
  }
  console.log()

  const month = targetMonth // "2026-06" format expected by api.setBudget

  if (DRY_RUN) {
    console.log("DRY RUN — skipping category budget writes.")
  } else {
    const results = await Promise.allSettled(
      updates.map((u) => api.setBudgetAmount(month, u.actualId, u.amountCents)),
    )

    let applied = 0
    let errors = 0
    for (let i = 0; i < results.length; i++) {
      const r = results[i]!
      const u = updates[i]!
      if (r.status === "fulfilled") {
        console.log(`  ✓ ${u.name}: $${(u.amountCents / 100).toFixed(2)}`)
        applied++
      } else {
        console.error(`  ✗ ${u.name}: ${(r.reason as Error).message}`)
        errors++
      }
    }

    if (errors > 0) {
      await api.sync()
      await api.shutdown()
      console.log(`\nDone. ${applied} budgets updated, ${errors} errors.`)
      process.exit(1)
    }

    console.log(`\n${applied} budgets updated.`)
  }

  // ── Hold for next month ────────────────────────────────────────────────────
  console.log(`\n=== Hold for Next Month ===`)

  if (!incomeRowFound) {
    console.log(
      "  INCOME TOTAL row not found in sheet — skipping hold adjustment.",
    )
  } else {
    const budgetMonth = await api.getBudgetMonth(month)
    const forNextMonth: number = budgetMonth.forNextMonth
    const toBudget: number = budgetMonth.toBudget
    // available = forNextMonth + toBudget is invariant under hold shifts:
    // resetBudgetHold moves forNextMonth → toBudget; holdBudgetForNextMonth
    // moves it back. The sum never changes, making the logic idempotent.
    const available = forNextMonth + toBudget

    console.log(
      `  Income total (month to date): $${(incomeTotalCents / 100).toFixed(2)}`,
    )
    console.log(
      `  Held for next month:          $${(forNextMonth / 100).toFixed(2)}`,
    )
    console.log(
      `  To budget:                    $${(toBudget / 100).toFixed(2)}`,
    )
    console.log(
      `  Available (held + toBudget):  $${(available / 100).toFixed(2)}`,
    )

    if (available >= incomeTotalCents) {
      const newHold = available - incomeTotalCents
      if (!DRY_RUN) {
        // Reset first so toBudget has the full available pool before we re-hold.
        // Without this, holdBudgetForNextMonth may return false when toBudget
        // is negative (over-budget after category writes).
        await api.resetBudgetHold(month)
        if (newHold > 0) {
          await api.holdBudgetForNextMonth(month, newHold)
        }
      }
      console.log(
        `  ${DRY_RUN ? "[DRY RUN] Would release" : "Released"} $${(incomeTotalCents / 100).toFixed(2)} to current month (now over-budget by this amount)`,
      )
      console.log(
        `  ${DRY_RUN ? "[DRY RUN] Would re-hold" : "Re-held "}  $${(newHold / 100).toFixed(2)} for next month`,
      )
    } else {
      if (!DRY_RUN && available > 0) {
        await api.holdBudgetForNextMonth(month, available)
      }
      console.log(
        `  ${DRY_RUN ? "[DRY RUN] Would hold" : "Held"} full available $${(available / 100).toFixed(2)} for next month (less than income total $${(incomeTotalCents / 100).toFixed(2)})`,
      )
    }
  }

  if (!DRY_RUN) {
    await api.sync()
  }
  await api.shutdown()

  console.log(`\nDone.`)
}

main().catch((err) => {
  console.error("Fatal:", err)
  process.exit(1)
})

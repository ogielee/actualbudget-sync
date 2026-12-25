import { describe, expect, it } from "vitest"
import {
  candidateTabNames,
  parseHeaderDate,
  selectWeeks,
  toISO,
  weekHasAmounts,
  type HeaderCell,
} from "./SheetWeeks.ts"

describe("weekHasAmounts", () => {
  const rows: HeaderCell[][] = [
    ["", "", "January 2027"],
    ["Category", "Actual ID", 46391, 46398],
    ["Fixed Spending", "", 0, 0], // formula rows read 0 when inputs are blank
    ["Mortgage", "", "", 725],
    ["Power", "", null, "12.50"],
  ]

  it("is false for a column that is blank or all zero", () => {
    expect(weekHasAmounts(rows, 2)).toBe(false)
  })

  it("is true once any row has an amount", () => {
    expect(weekHasAmounts(rows, 3)).toBe(true)
  })

  it("ignores the header rows", () => {
    expect(weekHasAmounts(rows.slice(0, 2), 2)).toBe(false)
  })
})

const day = (iso: string) => new Date(`${iso}T00:00:00Z`)
const serial = (iso: string) => day(iso).getTime() / 86400000 + 25569

/**
 * Build a header row like the real tabs: Category | Actual ID | weeks…, with a
 * "Total" column after each month's Mondays.
 */
function headerRow(firstMonday: string, weeks: number, asText = false) {
  const row: HeaderCell[] = ["Category", "Actual ID"]
  let d = day(firstMonday)
  for (let i = 0; i < weeks; i++) {
    row.push(asText ? toISO(d) : serial(toISO(d)))
    const next = new Date(d.getTime() + 7 * 86400000)
    if (next.getUTCMonth() !== d.getUTCMonth()) row.push("Total")
    d = next
  }
  return row
}

const tab2026 = headerRow("2026-01-05", 52) // last Monday 2026-12-28
const tab2027 = headerRow("2027-01-04", 52) // last Monday 2027-12-27

const summary = (today: string, row: HeaderCell[]) => {
  const s = selectWeeks(row, day(today))
  return (
    s && {
      current: toISO(s.currentWeek.date),
      month: s.targetMonth,
      weeks: s.weekCols.map((w) => toISO(w.date)),
    }
  )
}

describe("candidateTabNames", () => {
  it("uses only the current year's tab outside the first days of January", () => {
    expect(candidateTabNames(day("2026-12-28"))).toEqual(["Budget 2026 v2"])
    expect(candidateTabNames(day("2027-01-07"))).toEqual(["Budget 2027 v2"])
    expect(candidateTabNames(day("2027-06-15"))).toEqual(["Budget 2027 v2"])
  })

  it("also checks last year's tab while a December week can still be current", () => {
    expect(candidateTabNames(day("2027-01-01"))).toEqual([
      "Budget 2027 v2",
      "Budget 2026 v2",
    ])
    expect(candidateTabNames(day("2027-01-06"))).toEqual([
      "Budget 2027 v2",
      "Budget 2026 v2",
    ])
  })

  it("honours an explicit override", () => {
    expect(candidateTabNames(day("2027-01-02"), "My Tab")).toEqual(["My Tab"])
  })
})

describe("parseHeaderDate", () => {
  it("reads serial numbers and ISO text as the same UTC date", () => {
    expect(toISO(parseHeaderDate(serial("2027-01-04"))!)).toBe("2027-01-04")
    expect(toISO(parseHeaderDate("2027-01-04")!)).toBe("2027-01-04")
  })

  it("ignores Total and blank cells", () => {
    expect(parseHeaderDate("Total")).toBeNull()
    expect(parseHeaderDate("")).toBeNull()
    expect(parseHeaderDate(null)).toBeNull()
  })
})

describe("selectWeeks", () => {
  it("budgets December from the last 2026 week, including Jan 1–3", () => {
    const expected = {
      current: "2026-12-28",
      month: "2026-12",
      weeks: ["2026-12-07", "2026-12-14", "2026-12-21", "2026-12-28"],
    }
    expect(summary("2026-12-28", tab2026)).toEqual(expected)
    expect(summary("2027-01-02", tab2026)).toEqual(expected)
    expect(summary("2027-01-03", tab2026)).toEqual(expected)
  })

  it("finds no current week in the 2027 tab before Jan 4", () => {
    expect(summary("2027-01-03", tab2027)).toBeUndefined()
  })

  it("starts January 2027 on Mon Jan 4 in the 2027 tab", () => {
    expect(summary("2027-01-04", tab2027)).toEqual({
      current: "2027-01-04",
      month: "2027-01",
      weeks: ["2027-01-04"],
    })
    expect(summary("2027-01-04", tab2026)).toBeUndefined()
  })

  it("keeps a straddling week on its Monday's month (May 31 2027 week)", () => {
    expect(summary("2027-06-02", tab2027)).toEqual({
      current: "2027-05-31",
      month: "2027-05",
      weeks: [
        "2027-05-03",
        "2027-05-10",
        "2027-05-17",
        "2027-05-24",
        "2027-05-31",
      ],
    })
  })

  it("works with header dates stored as text", () => {
    expect(summary("2027-02-10", headerRow("2027-01-04", 52, true))).toEqual({
      current: "2027-02-08",
      month: "2027-02",
      weeks: ["2027-02-01", "2027-02-08"],
    })
  })
})

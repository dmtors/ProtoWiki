/**
 * Filling in rows after a search: each citing article's annual views, and the
 * edit that added the citation. Views are one request per article; the date
 * can take a dozen (it searches the page history), so both run after the
 * search rather than slowing it, a few at a time, in the order given.
 *
 * Interrupted rows stay `undefined` — not "unknown" — so the next run (e.g.
 * "Search all Wikipedias") picks them up again.
 */
import { createLimiter, type CitedByInfo } from './citations'

export interface EnrichableRow {
  views?: number | null
  citedBy?: CitedByInfo | null
  viewsFailed?: boolean
  citedByFailed?: boolean
}

/** Views are quick; dates walk page histories, so fewer run at once. */
const VIEWS_AT_ONCE = 4
const DATES_AT_ONCE = 3

/** "Loading annual views (120 of 200) and dates (35 of 200)…" — each moves on its own. */
export function detailsProgress(rows: EnrichableRow[], noun: string): string {
  const views = rows.filter((row) => row.views !== undefined).length
  const dates = rows.filter((row) => row.citedBy !== undefined).length
  const parts = [
    views < rows.length ? `annual views (${views} of ${rows.length})` : null,
    dates < rows.length ? `dates (${dates} of ${rows.length})` : null,
  ].filter(Boolean)
  return parts.length ? `Loading ${parts.join(' and ')} for these ${noun}…` : ''
}

export async function enrichRows<R extends EnrichableRow>(
  rows: R[],
  lookups: {
    views: (row: R, signal: AbortSignal) => Promise<number | null>
    citedBy: (row: R, signal: AbortSignal) => Promise<CitedByInfo | null>
  },
  signal: AbortSignal,
): Promise<void> {
  const views = createLimiter(VIEWS_AT_ONCE)
  const dates = createLimiter(DATES_AT_ONCE)
  const skipIfAborted = <T>(task: () => Promise<T>) => () => (signal.aborted ? Promise.resolve(undefined) : task())

  await Promise.all(
    rows.flatMap((row) => [
      row.views === undefined
        ? views(
            skipIfAborted(() =>
              lookups.views(row, signal).then(
                (value) => void (row.views = value),
                () => {
                  if (signal.aborted) return
                  row.views = null
                  row.viewsFailed = true
                },
              ),
            ),
          )
        : null,
      row.citedBy === undefined
        ? dates(
            skipIfAborted(() =>
              lookups.citedBy(row, signal).then(
                (value) => void (row.citedBy = value),
                () => {
                  if (signal.aborted) return
                  row.citedBy = null
                  row.citedByFailed = true
                },
              ),
            ),
          )
        : null,
    ]),
  )
}

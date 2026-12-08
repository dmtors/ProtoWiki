/** Shareable "Cited on Wikipedia" summary — shared by the badge, dialog, embed route, and image export. */
import { cdxIconChart, cdxIconLanguage, cdxIconReferences } from '@wikimedia/codex-icons'
import type { Icon } from '@wikimedia/codex-icons'

export type SummarySize = 'compact' | 'detailed'

export const SUMMARY_SIZES: { value: SummarySize; label: string }[] = [
  { value: 'compact', label: 'Compact' },
  { value: 'detailed', label: 'Detailed' },
]

/** What was checked: one source (Reference tab), a publisher, or an author. */
export type SummaryKind = 'source' | 'publisher' | 'author'

export interface CitationSummary {
  /** Defaults to `source`. */
  kind?: SummaryKind
  /** Source URL the check was run for; a publisher's site; an author's ORCID iD URL. */
  source: string
  /** Publisher or author name, shown in place of the URL. */
  name?: string
  citations: number
  languages: number
  /** Total annual views, or `null` when unknown. */
  visits: number | null
}

/** Labels for the badge's citations and views, per kind. */
function statLabels(summary: CitationSummary) {
  const n = summary.citations
  switch (summary.kind) {
    // A publisher's count is the search's estimate of citing articles, so it's rounded.
    case 'publisher':
      return { citations: plural(`About ${roughNumber.format(n)}`, n, 'citing article'), visits: 'views of the top articles' }
    default:
      return { citations: plural(n.toLocaleString('en'), n, 'citation'), visits: null }
  }
}

/** Rough, rounded totals: 12,609 → "13K", 1,234,567 → "1.2M". */
const roughNumber = new Intl.NumberFormat('en', { notation: 'compact', maximumSignificantDigits: 2 })

const plural = (count: string | number, n: number, noun: string) => `${count} ${noun}${n === 1 ? '' : 's'}`

/** Compact badge suffix: "15x" — omitted when there's a single citation. */
export function compactCount(summary: CitationSummary): string {
  return summary.citations > 1 ? `${summary.citations.toLocaleString('en')}x` : ''
}

/**
 * Detailed badge stats. Citations always; languages only when more than one;
 * views once known — so the badge only states what adds information.
 */
export function summaryStats(summary: CitationSummary): { key: string; icon: Icon; label: string }[] {
  const stats = [
    {
      key: 'citations',
      icon: cdxIconReferences,
      label: statLabels(summary).citations,
    },
  ]
  if (summary.languages > 1) {
    stats.push({ key: 'languages', icon: cdxIconLanguage, label: plural(summary.languages, summary.languages, 'language') })
  }
  if (typeof summary.visits === 'number') {
    const visits = roughNumber.format(summary.visits)
    const label = statLabels(summary).visits
    stats.push({ key: 'visits', icon: cdxIconChart, label: label ? `${visits} ${label}` : plural(visits, summary.visits, 'view') })
  }
  return stats
}

/** Where the full check for a summary lives: its tab, with what was checked. */
export function checkerQuery(summary: CitationSummary): Record<string, string> {
  const query: Record<string, string> = { url: summary.source }
  if (summary.kind === 'publisher' || summary.kind === 'author') query.tab = summary.kind
  return query
}

/** Query params for the embed route — the numbers travel in the URL, so embeds load instantly. */
export function summaryToQuery(
  summary: CitationSummary,
  size: SummarySize,
  options: { showSource?: boolean } = {},
): Record<string, string> {
  const query: Record<string, string> = {
    size,
    url: summary.source,
    citations: String(summary.citations),
    languages: String(summary.languages),
  }
  if (typeof summary.visits === 'number') query.visits = String(summary.visits)
  if (summary.kind && summary.kind !== 'source') query.kind = summary.kind
  if (summary.name) query.name = summary.name
  if (options.showSource && size === 'detailed') query.source = '1'
  return query
}

export function summaryFromQuery(query: Record<string, unknown>): {
  summary: CitationSummary
  size: SummarySize
  /** Detailed only: list the source URL under the title. */
  showSource: boolean
} {
  const int = (value: unknown) => {
    const n = Number.parseInt(String(value ?? ''), 10)
    return Number.isFinite(n) && n >= 0 ? n : null
  }
  return {
    showSource: query.source === '1',
    size: query.size === 'compact' ? 'compact' : 'detailed',
    summary: {
      kind: query.kind === 'publisher' || query.kind === 'author' ? query.kind : 'source',
      name: typeof query.name === 'string' && query.name ? query.name : undefined,
      source: typeof query.url === 'string' ? query.url : '',
      citations: int(query.citations) ?? 0,
      languages: int(query.languages) ?? 0,
      visits: int(query.visits),
    },
  }
}

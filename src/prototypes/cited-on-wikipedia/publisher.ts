/**
 * Wikipedia articles that cite a publisher (a domain).
 *
 * Big publishers are cited in hundreds of thousands of articles, so listing
 * every link (`exturlusage`) is out of reach. Instead, per wiki:
 * 1. Search `insource:"domain"`, most-linked articles first — the hit count
 *    estimates how many articles cite the domain, and the top hits are the
 *    articles most readers reach.
 * 2. `prop=extlinks` on those hits confirms each one really links to the
 *    domain, and counts how many of its links do. It rides on the search
 *    request, so most wikis cost one.
 * Annual views and when the latest link was added load afterwards, row by row.
 */
import { actionApi, runPool, type CitedByInfo, type Wiki } from './citations'

export interface PublisherRow {
  key: string
  lang: string
  language: string
  host: string
  title: string
  /** This article's links to the publisher's domain (and its subdomains). */
  links: string[]
  /** Views over the last 12 months; `undefined` while loading, `null` when unavailable. */
  views?: number | null
  /** The edit adding the latest of `links`; `undefined` while loading, `null` when unknown. */
  citedBy?: CitedByInfo | null
  viewsFailed?: boolean
  citedByFailed?: boolean
}

/** Articles checked per wiki — the most-linked ones. */
export const ARTICLES_PER_WIKI = 50

/**
 * Searches in flight at once. Wikipedia's search engine allows each visitor
 * only a few concurrent searches and answers "too busy" past that.
 */
const SEARCH_CONCURRENCY = 3

type PageLinks = { title: string; index?: number; extlinks?: { url: string }[] }

/**
 * One request per wiki: the search hits (`generator=search`, most-linked
 * first), the estimated hit count and each hit's links to `*.domain`. Only an
 * article with hundreds of links to the domain pages on (its remaining links).
 */
async function searchWiki(wiki: Wiki, domain: string, signal: AbortSignal) {
  const { lang, host, name } = wiki
  const byTitle = new Map<string, { index: number; links: string[] }>()
  let total = 0
  let cont: Record<string, string> = {}
  for (let page = 0; page < 5; page++) {
    const data = await actionApi(
      host,
      {
        action: 'query',
        generator: 'search',
        gsrsearch: `insource:"${domain}"`,
        gsrnamespace: '0',
        gsrlimit: String(ARTICLES_PER_WIKI),
        gsrsort: 'incoming_links_desc',
        gsrprop: '',
        gsrinfo: 'totalhits',
        prop: 'extlinks',
        elquery: `*.${domain}`,
        ellimit: 'max',
        ...cont,
      },
      signal,
    )
    total = data.query?.searchinfo?.totalhits ?? total
    for (const result of (data.query?.pages ?? []) as PageLinks[]) {
      const entry = byTitle.get(result.title) ?? { index: result.index ?? byTitle.size, links: [] }
      for (const { url } of result.extlinks ?? []) if (!entry.links.includes(url)) entry.links.push(url)
      byTitle.set(result.title, entry)
    }
    // Follow only link continuations (an article with hundreds of links to the
    // domain). Passed back whole, the API keeps the same hits until their links are done.
    const next = (data.continue ?? {}) as Record<string, string>
    if (!next.elcontinue) break
    cont = next
  }

  // Search order (most-linked first); drop hits that only mention the domain in text.
  const rows: PublisherRow[] = [...byTitle]
    .filter(([, entry]) => entry.links.length)
    .sort(([, a], [, b]) => a.index - b.index)
    .map(([title, entry]) => ({ key: `${lang}:${title}`, lang, language: name, host, title, links: entry.links }))
  return { rows, total: total || rows.length }
}

/**
 * Search `wikis` in order; `onFound` gets each wiki's confirmed rows and its
 * estimated total of citing articles, `onSearched` reports progress.
 */
export async function findPublisherCitations(
  wikis: Wiki[],
  domain: string,
  signal: AbortSignal,
  onFound: (rows: PublisherRow[], total: number) => void,
  onSearched: (ok: boolean, wiki: Wiki) => void,
): Promise<void> {
  await runPool(
    wikis,
    SEARCH_CONCURRENCY,
    async (wiki) => {
      let ok = false
      try {
        const { rows, total } = await searchWiki(wiki, domain, signal)
        ok = true
        if (!signal.aborted && rows.length) onFound(rows, total)
      } finally {
        if (!signal.aborted) onSearched(ok, wiki)
      }
    },
    signal,
  )
}

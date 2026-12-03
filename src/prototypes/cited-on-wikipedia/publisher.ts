/**
 * Wikipedia articles that cite a publisher (a domain).
 *
 * Big publishers are cited in hundreds of thousands of articles, so listing
 * every link (`exturlusage`) is out of reach. Instead, per wiki:
 * 1. Search `insource:"domain"`, most-linked articles first — the hit count
 *    estimates how many articles cite the domain, and the top hits are the
 *    articles most readers reach.
 * 2. `prop=extlinks` on those hits confirms each one really links to the
 *    domain, and counts how many of its links do; `prop=pageviews` adds recent
 *    views for some. Both ride on the search request, so most wikis cost one;
 *    the remaining views load afterwards (`fetchViews`).
 */
import { actionApi, runPool, type Wiki } from './citations'

export interface PublisherRow {
  key: string
  lang: string
  language: string
  host: string
  title: string
  /** This article's links to the publisher's domain (and its subdomains). */
  links: string[]
  /** Views over the last `VIEW_DAYS` days; `undefined` while loading, `null` when unavailable. */
  views?: number | null
}

/** Days of views the Action API reports per article (its maximum). */
export const VIEW_DAYS = 60

/** Articles checked per wiki — the most-linked ones. */
export const ARTICLES_PER_WIKI = 50

/**
 * Searches in flight at once. Wikipedia's search engine allows each visitor
 * only a few concurrent searches and answers "too busy" past that.
 */
const SEARCH_CONCURRENCY = 3

/** Sum of daily views; days without data count as none. */
const sumViews = (days: Record<string, number | null>) =>
  Object.values(days).reduce<number>((sum, v) => sum + (typeof v === 'number' ? v : 0), 0)

/**
 * Views over the last `VIEW_DAYS` days for up to 50 articles on one wiki —
 * for the rows whose views didn't come with the search. Several requests:
 * the API answers ~10 articles at a time.
 */
export async function fetchViews(host: string, titles: string[], signal: AbortSignal): Promise<Map<string, number | null>> {
  const views = new Map<string, number | null>()
  let cont: Record<string, string> = {}
  for (let page = 0; page < 10; page++) {
    const data = await actionApi(
      host,
      { action: 'query', prop: 'pageviews', pvipdays: String(VIEW_DAYS), titles: titles.join('|'), ...cont },
      signal,
    )
    for (const result of (data.query?.pages ?? []) as { title: string; pageviews?: Record<string, number | null> }[]) {
      if (result.pageviews) views.set(result.title, sumViews(result.pageviews))
    }
    if (!data.continue) break
    cont = data.continue
  }
  for (const title of titles) if (!views.has(title)) views.set(title, null)
  return views
}

type PageLinks = { title: string; index?: number; extlinks?: { url: string }[]; pageviews?: Record<string, number | null> }

/**
 * One request per wiki: the search hits (`generator=search`, most-linked
 * first), the estimated hit count, each hit's links to `*.domain` and its
 * daily views for the last 60 days. Only an article with hundreds of links to
 * the domain pages on (its remaining links).
 */
async function searchWiki(wiki: Wiki, domain: string, signal: AbortSignal) {
  const { lang, host, name } = wiki
  const byTitle = new Map<string, { index: number; links: string[]; views?: number | null }>()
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
        prop: 'extlinks|pageviews',
        elquery: `*.${domain}`,
        ellimit: 'max',
        pvipdays: String(VIEW_DAYS),
        ...cont,
      },
      signal,
    )
    total = data.query?.searchinfo?.totalhits ?? total
    for (const result of (data.query?.pages ?? []) as PageLinks[]) {
      const entry = byTitle.get(result.title) ?? { index: result.index ?? byTitle.size, links: [], views: undefined }
      for (const { url } of result.extlinks ?? []) if (!entry.links.includes(url)) entry.links.push(url)
      if (result.pageviews) entry.views = sumViews(result.pageviews)
      byTitle.set(result.title, entry)
    }
    // Follow only link continuations (an article with hundreds of links to the
    // domain). Views arrive ~10 articles per request, so the rest load after
    // the search (`fetchViews`) instead of holding every wiki's results back.
    // Passed back whole, the API keeps the same hits until their links are done.
    const next = (data.continue ?? {}) as Record<string, string>
    if (!next.elcontinue) break
    cont = next
  }

  // Search order (most-linked first); drop hits that only mention the domain in text.
  const rows: PublisherRow[] = [...byTitle]
    .filter(([, entry]) => entry.links.length)
    .sort(([, a], [, b]) => a.index - b.index)
    .map(([title, entry]) => ({ key: `${lang}:${title}`, lang, language: name, host, title, links: entry.links, views: entry.views }))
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

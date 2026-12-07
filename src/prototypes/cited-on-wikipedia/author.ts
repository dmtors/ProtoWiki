/**
 * Wikipedia references written by one author, from any publisher.
 *
 * No index records who wrote a cited source, so this works in two passes:
 * 1. Find candidate articles per wiki — a name search (references render as
 *    "Chang, Kenneth", which the search index sees), plus searches for the
 *    DOIs of their works (an ORCID holder's, and the source being checked).
 * 2. Read each candidate's wikitext and keep the citations whose author
 *    fields match the name, or that cite one of the works' DOIs — in a
 *    template or as plain text.
 *
 * Name matches can't tell two people with the same name apart, so each row
 * records how it matched — the table shows it, and readers can flag mistakes.
 */
import { actionApi, PRIORITY_LANGS, runPool, type CitedByInfo, type Wiki } from './citations'
import type { AuthorWork, SourceAuthor } from './sources'
import {
  formatName,
  givenTokens,
  matchName,
  normDoi,
  parseTemplates,
  referenceOf,
  templateAuthors,
  norm,
  type AuthorReference,
  type PersonName,
} from './templates'

export type { AuthorReference }

/**
 * How a reference was tied to the author, strongest first:
 * `orcid` — its DOI is one of the ORCID holder's works;
 * `name` — same family and given name;
 * `initials` — same family name and first initial only.
 */
export type MatchBasis = 'orcid' | 'name' | 'initials'

export interface AuthorRow {
  key: string
  lang: string
  language: string
  host: string
  /** The Wikipedia article. */
  title: string
  reference: AuthorReference
  /** The author's name as the reference gives it, e.g. "Chang, K.". */
  citedAs: string
  basis: MatchBasis
  /** Article views over the last year; `undefined` while loading, `null` when unavailable. */
  views?: number | null
  /** The edit that added the reference; `undefined` while loading, `null` when unknown. */
  citedBy?: CitedByInfo | null
  /** `cite_note-…` id of the reference in the article, once looked up. */
  anchor?: string | null
  viewsFailed?: boolean
  citedByFailed?: boolean
}

/** Candidate articles read per wiki, from each kind of search. */
export const ARTICLES_PER_WIKI = 50

/**
 * Searches in flight at once. Wikipedia's search engine allows each visitor
 * only a few concurrent searches and answers "too busy" past that.
 */
const SEARCH_CONCURRENCY = 3
/** Articles whose wikitext is fetched per request. */
const WIKITEXT_BATCH = 10
/** `srsearch` is capped at 300 characters — leave room for quoting. */
const MAX_QUERY_LENGTH = 280

/** Works searched by DOI on every wiki, not only the largest. */
const DOIS_ON_EVERY_WIKI = 16

const BASIS_RANK: Record<MatchBasis, number> = { orcid: 0, name: 1, initials: 2 }

/** The author's references in one article's wikitext. */
function referencesByAuthor(
  wikitext: string,
  author: SourceAuthor,
  dois: Map<string, AuthorWork>,
): { reference: AuthorReference; citedAs: string; basis: MatchBasis }[] {
  const found = new Map<string, { reference: AuthorReference; citedAs: string; basis: MatchBasis }>()
  for (const params of parseTemplates(wikitext)) {
    const reference = referenceOf(params)
    if (!reference) continue
    const names = templateAuthors(params)
    let best: { name: PersonName; basis: MatchBasis } | null = null
    for (const name of names) {
      const basis = matchName(name, author)
      if (basis && (!best || BASIS_RANK[basis] < BASIS_RANK[best.basis])) best = { name, basis }
    }
    const doiWork = reference.doi ? dois.get(reference.doi) : undefined
    if (!best && !doiWork) continue
    const basis: MatchBasis = doiWork ? 'orcid' : best!.basis
    const key = reference.doi ?? reference.url ?? norm(reference.title)
    const previous = found.get(key)
    if (previous && BASIS_RANK[previous.basis] <= BASIS_RANK[basis]) continue
    found.set(key, { reference, citedAs: best ? formatName(best.name) : author.name, basis })
  }

  // Works cited as plain text or a bare link, outside any template — e.g.
  // "* Gutiérrez De la Torre, S. E. (2021). … https://doi.org/10.3998/…".
  const lower = wikitext.toLowerCase()
  const matched = new Set([...found.values()].map(({ reference }) => reference.doi).filter(Boolean))
  for (const [doi, work] of dois) {
    if (matched.has(doi) || !containsDoi(lower, doi)) continue
    found.set(doi, {
      reference: { title: work.title, url: `https://doi.org/${work.doi}`, doi, publisher: null, date: null },
      citedAs: author.name,
      basis: 'orcid',
    })
  }
  return [...found.values()]
}

/** Whether lower-cased wikitext mentions a DOI as a whole (not as the start of a longer one). */
function containsDoi(lowerText: string, doi: string): boolean {
  let at = lowerText.indexOf(doi)
  while (at !== -1) {
    // A longer DOI continues with a word character, "/" or "-", or "." then
    // more of it; a sentence's full stop doesn't.
    const rest = lowerText.slice(at + doi.length, at + doi.length + 2)
    if (!/^[\w/-]|^\.[\w/-]/.test(rest)) return true
    at = lowerText.indexOf(doi, at + 1)
  }
  return false
}

// ---------- search ----------

/**
 * Name search: "Kenneth Chang" or "Chang, Kenneth" (the family name's last word
 * then the first given name, so "Gutiérrez de la Torre, Silvia" matches too);
 * just "Honniball C" when only initials are known.
 */
function nameQuery(author: SourceAuthor): string {
  const given = givenTokens(author.first)
  const clean = (s: string) => s.replace(/"/g, '')
  if (given[0]?.length > 1) {
    const firstGiven = clean(author.first).split(/\s+/)[0]
    return `"${clean(author.first)} ${clean(author.last)}" OR "${clean(author.last)} ${firstGiven}"`
  }
  return given[0] ? `"${clean(author.last)} ${given[0]}"` : `"${clean(author.last)}"`
}

/** Search terms joined with OR, packed into as few queries as the length cap allows. */
function packQueries(terms: string[]): string[] {
  const queries: string[] = []
  let current = ''
  for (const term of terms) {
    const next = current ? `${current} OR ${term}` : term
    if (next.length > MAX_QUERY_LENGTH && current) {
      queries.push(current)
      current = term
    } else {
      current = next
    }
  }
  if (current) queries.push(current)
  return queries
}

type PageContent = { title: string; revisions?: { slots?: { main?: { content?: string } } }[] }

const contentOf = (page: PageContent) => page.revisions?.[0]?.slots?.main?.content

/**
 * Search hits *and* their wikitext in one request (`generator=search` +
 * `prop=revisions`) — one request per wiki instead of a search plus several
 * wikitext batches. Hits whose content didn't fit the response are fetched after.
 */
async function searchWithWikitext(host: string, query: string, signal: AbortSignal): Promise<Map<string, string>> {
  const data = await actionApi(
    host,
    {
      action: 'query',
      generator: 'search',
      gsrsearch: query,
      gsrnamespace: '0',
      gsrlimit: String(ARTICLES_PER_WIKI),
      gsrprop: '',
      prop: 'revisions',
      rvprop: 'content',
      rvslots: 'main',
    },
    signal,
  )
  const texts = new Map<string, string>()
  const missing: string[] = []
  for (const page of (data.query?.pages ?? []) as PageContent[]) {
    const content = contentOf(page)
    if (typeof content === 'string') texts.set(page.title, content)
    else missing.push(page.title)
  }
  for (let i = 0; i < missing.length; i += WIKITEXT_BATCH) {
    const more = await actionApi(
      host,
      { action: 'query', prop: 'revisions', rvprop: 'content', rvslots: 'main', titles: missing.slice(i, i + WIKITEXT_BATCH).join('|') },
      signal,
    )
    for (const page of (more.query?.pages ?? []) as PageContent[]) {
      const content = contentOf(page)
      if (typeof content === 'string') texts.set(page.title, content)
    }
  }
  return texts
}

async function searchWiki(
  wiki: Wiki,
  author: SourceAuthor,
  works: AuthorWork[],
  signal: AbortSignal,
): Promise<AuthorRow[]> {
  const { lang, host, name } = wiki
  // Every wiki searches the first few works by DOI (the checked source and
  // the most-cited); the largest wikis search them all. Most wikis cost two
  // requests: the name, and the DOIs.
  const searched = PRIORITY_LANGS.includes(lang) ? works : works.slice(0, DOIS_ON_EVERY_WIKI)
  // Plain phrases, not `insource:` — search ANDs `insource:` terms even when
  // joined with OR, so a packed query would need every DOI at once. A cited
  // DOI shows in the article's text too, so the phrase finds it.
  const doiTerms = searched.map((work) => `"${work.doi.replace(/"/g, '')}"`)
  const texts = new Map<string, string>()
  // The name gets its own query, so a much-cited DOI can't crowd its hits out.
  for (const query of [nameQuery(author), ...packQueries(doiTerms)]) {
    for (const [title, wikitext] of await searchWithWikitext(host, query, signal)) texts.set(title, wikitext)
  }

  const dois = new Map(works.map((work) => [normDoi(work.doi), work]))
  const rows: AuthorRow[] = []
  for (const [title, wikitext] of texts) {
    for (const { reference, citedAs, basis } of referencesByAuthor(wikitext, author, dois)) {
      const refKey = reference.doi ?? reference.url ?? reference.title
      rows.push({ key: `${lang}:${title}:${refKey}`, lang, language: name, host, title, reference, citedAs, basis })
    }
  }
  return rows
}

/**
 * Search `wikis` in order; `onFound` gets each wiki's matching references,
 * `onSearched` reports progress (`ok: false` when the wiki errored).
 */
export async function findAuthorCitations(
  wikis: Wiki[],
  author: SourceAuthor,
  works: AuthorWork[],
  signal: AbortSignal,
  onFound: (rows: AuthorRow[]) => void,
  onSearched: (ok: boolean, wiki: Wiki) => void,
): Promise<void> {
  await runPool(
    wikis,
    SEARCH_CONCURRENCY,
    async (wiki) => {
      let ok = false
      try {
        const rows = await searchWiki(wiki, author, works, signal)
        ok = true
        if (!signal.aborted && rows.length) onFound(rows)
      } finally {
        if (!signal.aborted) onSearched(ok, wiki)
      }
    },
    signal,
  )
}

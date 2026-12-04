/**
 * Who published a source, and who wrote it.
 *
 * - Citoid (the citation service behind Wikipedia's "Cite" button) turns any
 *   URL or DOI into Zotero metadata: title, publication name, authors.
 * - OpenAlex adds ORCID iDs for scholarly works (by DOI), and lists an ORCID
 *   holder's works — so their citations can be found by DOI, not just by name.
 * - When neither names an author (Citoid can't read every site), the page
 *   itself may (if its site lets the browser read it), or the site's WordPress
 *   API, or Wikipedia's own citations of it: editors fill in `last=` / `first=`.
 */
import { actionApi, normalizeUrl, pacedFetch, parseSourceInput } from './citations'
import { first, norm, parseTemplates, PUBLISHER, splitName, templateAuthors, TITLE, URL_KEYS, type PersonName } from './templates'

export { splitName, type PersonName }

export interface SourceAuthor extends PersonName {
  /** Display form, e.g. "Kenneth Chang". */
  name: string
  /** Bare iD, e.g. "0000-0001-8717-2291". */
  orcid: string | null
}

export interface SourceMetadata {
  title: string | null
  /** Publication or website name, e.g. "The New York Times". */
  publisher: string | null
  authors: SourceAuthor[]
  /** Where the authors came from — shown so readers know how far to trust the name. */
  authorSource: 'openalex' | 'citoid' | 'site' | 'wikipedia' | null
  doi: string | null
}

export interface AuthorWork {
  doi: string
  title: string
}

export interface OrcidAuthor {
  author: SourceAuthor
  /** Works with a DOI (most recent first), capped — what gets searched for. */
  works: AuthorWork[]
  /** Every work OpenAlex lists for the iD, with or without a DOI. */
  worksCount: number
}

const ORCID = /(\d{4}-\d{4}-\d{4}-\d{3}[\dX])/i

/** The bare iD from "https://orcid.org/0000-…", "orcid.org/0000-…" or "0000-…"; else null. */
export function parseOrcid(input: string): string | null {
  const trimmed = input.trim()
  const match =
    trimmed.match(/^(?:https?:\/\/)?(?:www\.)?orcid\.org\/(\d{4}-\d{4}-\d{4}-\d{3}[\dX])\/?$/i) ??
    trimmed.match(/^(\d{4}-\d{4}-\d{4}-\d{3}[\dX])$/i)
  return match ? match[1].toUpperCase() : null
}

/**
 * The publisher's domain for a URL: host without "www." or mobile/AMP prefixes
 * (www.nytimes.com, m.nytimes.com → nytimes.com). Subdomains that name a
 * section of a site (science.nasa.gov) are kept.
 */
export function publisherDomain(url: string): string | null {
  try {
    const parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`)
    if (!parsed.hostname.includes('.')) return null
    return parsed.hostname.toLowerCase().replace(/^(www\d?|m|mobile|amp)\./, '')
  } catch {
    return null
  }
}

const displayName = (name: PersonName) => [name.first, name.last].filter(Boolean).join(' ')

const bareOrcid = (url: string | null | undefined) => url?.match(ORCID)?.[1].toUpperCase() ?? null

/** Citoid metadata for a URL (or a doi.org link). */
async function fetchCitoid(url: string, signal: AbortSignal) {
  const response = await pacedFetch(
    `https://en.wikipedia.org/api/rest_v1/data/citation/mediawiki/${encodeURIComponent(url)}`,
    signal,
  )
  if (!response.ok) throw new Error(`Couldn't read this source's details (HTTP ${response.status})`)
  const [item] = (await response.json()) as {
    title?: string
    publicationTitle?: string
    websiteTitle?: string
    publisher?: string
    DOI?: string
    author?: [string, string][]
  }[]
  return item
}

/** OpenAlex authorships for a DOI — names with ORCID iDs where known. */
async function fetchOpenAlexAuthors(doi: string, signal: AbortSignal): Promise<SourceAuthor[] | null> {
  const response = await fetch(`https://api.openalex.org/works/doi:${encodeURIComponent(doi)}?select=authorships`, { signal })
  if (!response.ok) return null
  const data = (await response.json()) as {
    authorships?: { author: { display_name: string; orcid: string | null } }[]
  }
  return (data.authorships ?? []).map(({ author }) => ({
    ...splitName(author.display_name),
    name: author.display_name,
    orcid: bareOrcid(author.orcid),
  }))
}

/** Wikis whose citations of a URL are read for its author, in order, when Citoid has none. */
const CITED_BY_LANGS = ['en', 'de', 'fr', 'es', 'it', 'pt', 'ja', 'ru']

/** A URL without its query string or fragment, for matching citations of the same page. */
const bareUrl = (url: string) => normalizeUrl(url)?.replace(/\?.*$/, '') ?? null

type CitedBy = { authors: PersonName[]; publisher: string | null }

/** Authors and publisher from the cite templates in `pages` whose URL or title matches. */
function readCitations(pages: unknown[], matches: (params: Record<string, string>) => boolean, found: CitedBy): boolean {
  for (const page of pages as { revisions?: { slots?: { main?: { content?: string } } }[] }[]) {
    const wikitext = page.revisions?.[0]?.slots?.main?.content
    if (typeof wikitext !== 'string') continue
    for (const params of parseTemplates(wikitext)) {
      if (!matches(params)) continue
      found.publisher ??= first(params, PUBLISHER)
      const authors = templateAuthors(params).filter((name) => name.last && looksLikePerson(displayName(name), found.publisher))
      if (authors.length) {
        found.authors = authors
        return true
      }
    }
  }
  return false
}

/** The title as a citation would give it: without a trailing " - NASA" / " | The Guardian". */
const bareTitle = (title: string) => title.replace(/\s+[-–—|:]\s+[^-–—|:]{2,40}$/, '').trim()

/**
 * Authors and publication name from how Wikipedia articles cite this source —
 * e.g. `{{cite web |last=Chmielewski |first=Kenny |website=Encyclopedia
 * Britannica |url=…}}`. First the articles linking to the URL itself
 * (`generator=exturlusage`, one request per wiki tried), then — on English
 * Wikipedia — citations with the same title on the same site, which catches
 * the page cited at another address (AMP, archived, older URL).
 */
async function citedOnWikipedia(url: string, title: string | null, signal: AbortSignal): Promise<CitedBy> {
  const found: CitedBy = { authors: [], publisher: null }
  const source = parseSourceInput(url)
  if (!source || source.domainOnly) return found
  const target = bareUrl(url)
  const sameUrl = (params: Record<string, string>) =>
    URL_KEYS.some((key) => params[key] && bareUrl(params[key]) === target)
  const pageQuery = { prop: 'revisions', rvprop: 'content', rvslots: 'main' }

  // All wikis at once; the first in `CITED_BY_LANGS` order that names an author wins.
  const answers = await Promise.all(
    CITED_BY_LANGS.map((lang) =>
      actionApi(
        `${lang}.wikipedia.org`,
        // The URL as typed (with or without "www.") — how most citations store it.
        { action: 'query', generator: 'exturlusage', geuquery: source.target, geunamespace: '0', geulimit: '5', ...pageQuery },
        signal,
      ).catch(() => null),
    ),
  )
  for (const data of answers) if (readCitations(data?.query?.pages ?? [], sameUrl, found)) return found

  const cited = title ? bareTitle(title) : ''
  const domain = publisherDomain(url)
  if (cited.length >= 12 && domain) {
    const wanted = norm(cited)
    const sameWork = (params: Record<string, string>) => {
      const citedTitle = first(params, TITLE)
      if (!citedTitle || norm(plainTitle(citedTitle)) !== wanted) return false
      return URL_KEYS.some((key) => params[key]?.toLowerCase().includes(domain))
    }
    const data = await actionApi(
      'en.wikipedia.org',
      {
        action: 'query',
        generator: 'search',
        gsrsearch: `insource:"${cited.replace(/"/g, '')}"`,
        gsrnamespace: '0',
        gsrlimit: '5',
        gsrprop: '',
        ...pageQuery,
      },
      signal,
    ).catch(() => null)
    readCitations(data?.query?.pages ?? [], sameWork, found)
  }
  return found
}

/** Wiki markup out of a cited title: links, italics, HTML entities. */
const plainTitle = (title: string) =>
  title
    .replace(/\[\[(?:[^|\]]*\|)?([^\]]*)\]\]/g, '$1')
    .replace(/'{2,}/g, '')
    .replace(/&[a-z]+;|&#\d+;/gi, ' ')

/**
 * Words that mark a byline as an organisation or a desk, not a person:
 * "NPR", "Reuters Staff", "Pennsylvania State University", "BBC News".
 */
const NOT_A_PERSON =
  /\b(news|staff|reuters|associated press|afp|press|agency|agencies|university|college|institute|editors?|editorial|team|desk|wire|bureau|correspondents?|reporters?|contributors?|newsroom|magazine|journal|society|association|foundation|department|ministry|government|council|centre|center|laboratory|nasa|bbc|cnn|npr)\b/i

/** Whether a byline names a person — not the site, a desk or a newsroom. */
function looksLikePerson(name: string, publisher: string | null): boolean {
  const clean = name.trim()
  if (!clean || clean.length > 60 || /[@/:]|\d/.test(clean)) return false
  if (publisher && norm(clean) === norm(publisher)) return false
  if (NOT_A_PERSON.test(clean)) return false
  // "D.R." initials are a byline too; otherwise two or more words.
  return clean.split(/\s+/).length >= 2 || /^(\p{Lu}\.\s?){2,}$/u.test(clean)
}

/** "By Jane Doe and John Roe" → ["Jane Doe", "John Roe"]. */
function splitByline(byline: string): string[] {
  return byline
    .replace(/^\s*by\s+/i, '')
    .split(/\s*(?:,|;|\band\b|&)\s*/i)
    .map((name) => name.trim())
    .filter(Boolean)
}

/** How long to wait on a publisher's site before giving up on it. */
const SITE_TIMEOUT_MS = 5000

const siteSignal = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(SITE_TIMEOUT_MS)])

const decodeEntities = (text: string) =>
  text
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&#x27;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))

const metaContent = (html: string, names: string[]) => {
  const values: string[] = []
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const key = tag.match(/\b(?:name|property|itemprop)\s*=\s*["']([^"']+)["']/i)?.[1]?.toLowerCase()
    if (!key || !names.includes(key)) continue
    const content = tag.match(/\bcontent\s*=\s*"([^"]*)"|\bcontent\s*=\s*'([^']*)'/i)
    const value = content?.[1] ?? content?.[2]
    if (value) values.push(decodeEntities(value).trim())
  }
  return values
}

type LinkedData = { '@type'?: string | string[]; '@graph'?: LinkedData[]; name?: string; author?: unknown; creator?: unknown; publisher?: unknown }

/** Authors and publisher named in the page's schema.org data (JSON-LD), people only. */
function linkedDataNames(html: string): { authors: string[]; publisher: string | null } {
  const authors: string[] = []
  let publisher: string | null = null
  const types = (node: { '@type'?: string | string[] }) => [node['@type'] ?? []].flat()
  const visit = (node: unknown) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(visit)
    const item = node as LinkedData
    if (item['@graph']) visit(item['@graph'])
    const isArticle = types(item).some((type) => /Article|Posting|Report|WebPage|CreativeWork|BlogPosting/.test(type))
    if (isArticle || item.author) {
      for (const person of [item.author ?? item.creator ?? []].flat() as (string | LinkedData)[]) {
        if (typeof person === 'string') authors.push(person)
        else if (person?.name && !types(person).includes('Organization')) authors.push(person.name)
      }
      const by = item.publisher as LinkedData | undefined
      if (by && typeof by === 'object' && by.name) publisher ??= by.name
    }
  }
  for (const [, json] of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      visit(JSON.parse(json))
    } catch {
      // Malformed JSON-LD is common; skip it.
    }
  }
  return { authors, publisher }
}

/**
 * Authors and site name from the page itself, when its server lets other
 * sites read it (CORS) — The Independent, CNN, ESPN, NPR and others do. The
 * byline comes from structured data: schema.org JSON-LD, then the meta tags
 * news sites and reference managers read (`author`, `parsely-author`,
 * `citation_author`, `dc.creator`…). Fails fast when the site doesn't allow it.
 */
async function readPage(url: string, signal: AbortSignal): Promise<{ authors: string[]; publisher: string | null }> {
  const response = await fetch(url, { signal: siteSignal(signal), credentials: 'omit' })
  if (!response.ok || !response.headers.get('content-type')?.includes('html')) return { authors: [], publisher: null }
  // The <head> and the article header hold the byline; skip the rest of a long page.
  const html = (await response.text()).slice(0, 400_000)
  const linked = linkedDataNames(html)
  const meta = [
    ...metaContent(html, ['author', 'parsely-author', 'sailthru.author', 'citation_author', 'dc.creator', 'dcterms.creator', 'byl', 'cxenseparse:author']),
    // `article:author` is often a profile URL rather than a name; those are dropped later.
    ...metaContent(html, ['article:author']),
  ]
  const authors = (linked.authors.length ? linked.authors : meta.flatMap(splitByline)).map((name) => decodeEntities(name).trim())
  const publisher = metaContent(html, ['og:site_name', 'application-name', 'citation_journal_title'])[0] ?? linked.publisher
  return { authors, publisher }
}

type WordPressPost = {
  link?: string
  parsely?: { meta?: { author?: { name?: string }[]; publisher?: { name?: string } } }
  yoast_head_json?: { author?: string; og_site_name?: string; schema?: { '@graph'?: LinkedData[] } }
}

/**
 * Authors and site name from the site's WordPress API, when it runs on
 * WordPress (nasa.gov, techcrunch.com and many news sites do) — readable even
 * where the page itself isn't. The Parse.ly and Yoast SEO plugins expose the
 * byline on `/wp-json/`; one request, found by the URL's last path segment.
 */
async function fetchWordPress(url: string, signal: AbortSignal): Promise<{ authors: string[]; publisher: string | null }> {
  const none = { authors: [], publisher: null }
  const parsed = new URL(url)
  const slug = parsed.pathname.split('/').filter(Boolean).pop()?.replace(/\.html?$/i, '')
  if (!slug || !/^[\w-]+$/.test(slug)) return none
  const fields = 'link,parsely.meta.author,parsely.meta.publisher,yoast_head_json.author,yoast_head_json.og_site_name,yoast_head_json.schema'
  const response = await fetch(`${parsed.origin}/wp-json/wp/v2/posts?slug=${encodeURIComponent(slug)}&_fields=${fields}`, {
    signal: siteSignal(signal),
    credentials: 'omit',
  })
  if (!response.ok || !response.headers.get('content-type')?.includes('json')) return none
  const posts = (await response.json()) as WordPressPost[]
  const post = Array.isArray(posts) ? posts[0] : null
  if (!post) return none
  const yoast = post.yoast_head_json
  const candidates = [
    (post.parsely?.meta?.author ?? []).map((person) => person.name ?? ''),
    yoast?.schema ? linkedDataNames(`<script type="application/ld+json">${JSON.stringify(yoast.schema)}</script>`).authors : [],
    yoast?.author ? splitByline(yoast.author) : [],
  ]
  return {
    authors: candidates.find((names) => names.some(Boolean)) ?? [],
    publisher: post.parsely?.meta?.publisher?.name ?? yoast?.og_site_name ?? null,
  }
}

/** "www.britannica.com" — a hostname, not a publication's name. */
const isHostname = (name: string | null) => !name || /^[\w-]+(\.[\w-]+)+$/.test(name)

/** People only, each once, as `SourceAuthor`s. */
function toAuthors(names: string[], publisher: string | null): SourceAuthor[] {
  const seen = new Set<string>()
  return names
    .map((name) => name.replace(/\s+/g, ' ').trim())
    .filter((name) => looksLikePerson(name, publisher) && !seen.has(norm(name)) && seen.add(norm(name)))
    .map((name) => ({ ...splitName(name), name, orcid: null }))
}

const quietly = <T,>(promise: Promise<T>, fallback: T, signal: AbortSignal) =>
  promise.catch((err) => {
    if (signal.aborted) throw err
    return fallback
  })

/**
 * Title, publisher and authors of a source. Authors come from, in order:
 * 1. OpenAlex, when the source has a DOI (they carry ORCID iDs);
 * 2. Citoid;
 * 3. the page itself, when the site lets the browser read it;
 * 4. the site's WordPress API;
 * 5. how Wikipedia articles cite the source.
 * 3–5 run together, only when 1–2 name no person. Organisation bylines
 * ("NPR", "Reuters Staff") are dropped at every step.
 */
export async function fetchSourceMetadata(url: string, doi: string | null, signal: AbortSignal): Promise<SourceMetadata> {
  const [citoid, openAlexAuthors] = await Promise.all([
    quietly(fetchCitoid(url, signal), null, signal),
    doi ? fetchOpenAlexAuthors(doi, signal).catch(() => null) : Promise.resolve(null),
  ])
  let publisher = citoid?.publicationTitle ?? citoid?.websiteTitle ?? citoid?.publisher ?? null
  const citoidAuthors = toAuthors(
    (citoid?.author ?? []).map(([given, family]) => displayName({ first: given ?? '', last: family ?? '' })),
    publisher,
  )

  let authors: SourceAuthor[] = openAlexAuthors?.length ? openAlexAuthors : citoidAuthors
  let authorSource: SourceMetadata['authorSource'] = openAlexAuthors?.length ? 'openalex' : citoidAuthors.length ? 'citoid' : null

  if (!authors.length || isHostname(publisher)) {
    const none = { authors: [] as string[], publisher: null as string | null }
    const isWeb = /^https?:\/\//i.test(url)
    const [page, site, cited] = await Promise.all([
      isWeb ? quietly(readPage(url, signal), none, signal) : none,
      isWeb ? quietly(fetchWordPress(url, signal), none, signal) : none,
      citedOnWikipedia(url, citoid?.title ?? null, signal),
    ])
    if (isHostname(publisher)) publisher = [page.publisher, site.publisher, cited.publisher].find((name) => !isHostname(name)) ?? publisher
    if (!authors.length) {
      const fromPage = toAuthors(page.authors, publisher)
      const fromSite = toAuthors(site.authors, publisher)
      const fromWikipedia = toAuthors(cited.authors.map(displayName), publisher)
      if (fromPage.length) [authors, authorSource] = [fromPage, 'site']
      else if (fromSite.length) [authors, authorSource] = [fromSite, 'site']
      else if (fromWikipedia.length) [authors, authorSource] = [fromWikipedia, 'wikipedia']
    }
  }

  return { title: citoid?.title ?? null, publisher, authors, authorSource, doi: doi ?? citoid?.DOI ?? null }
}

/** Works (with DOIs) searched per ORCID — each costs search requests on every wiki checked. */
export const MAX_AUTHOR_WORKS = 40

type OrcidWorkGroup = {
  'external-ids'?: { 'external-id'?: { 'external-id-type': string; 'external-id-value': string }[] }
  'work-summary'?: { title?: { title?: { value?: string } } }[]
}

/** DOIs the person listed on their ORCID record itself — some aren't in OpenAlex. */
async function fetchOrcidRecordWorks(orcid: string, signal: AbortSignal): Promise<AuthorWork[]> {
  const response = await fetch(`https://pub.orcid.org/v3.0/${orcid}/works`, { signal, headers: { Accept: 'application/json' } })
  if (!response.ok) return []
  const { group = [] } = (await response.json()) as { group?: OrcidWorkGroup[] }
  return group.flatMap((entry) => {
    const doi = entry['external-ids']?.['external-id']?.find((id) => id['external-id-type'] === 'doi')?.['external-id-value']
    if (!doi) return []
    return [{ doi: doi.replace(/^https?:\/\/(dx\.)?doi\.org\//i, ''), title: entry['work-summary']?.[0]?.title?.title?.value ?? doi }]
  })
}

/**
 * The ORCID holder's name and works: their most-cited works from OpenAlex
 * (the ones Wikipedia most likely cites — not just the newest), plus any DOIs
 * on their ORCID record that OpenAlex doesn't connect to them.
 */
export async function fetchOrcidAuthor(orcid: string, signal: AbortSignal): Promise<OrcidAuthor> {
  const [authorResponse, worksResponse, recordWorks] = await Promise.all([
    fetch(`https://api.openalex.org/authors/orcid:${orcid}?select=display_name,works_count`, { signal }),
    fetch(
      `https://api.openalex.org/works?filter=author.orcid:${orcid},has_doi:true&sort=cited_by_count:desc&per-page=${MAX_AUTHOR_WORKS}&select=doi,title`,
      { signal },
    ),
    fetchOrcidRecordWorks(orcid, signal).catch(() => [] as AuthorWork[]),
  ])
  if (authorResponse.status === 404) throw new Error(`No author found for ORCID iD ${orcid}`)
  if (!authorResponse.ok) throw new Error(`Couldn't look up ORCID iD ${orcid} (HTTP ${authorResponse.status})`)
  const author = (await authorResponse.json()) as { display_name: string; works_count: number }
  const openAlexWorks = worksResponse.ok
    ? ((await worksResponse.json()) as { results: { doi: string | null; title: string | null }[] }).results
        .filter((work) => work.doi)
        .map((work) => ({ doi: work.doi!.replace(/^https?:\/\/doi\.org\//i, ''), title: work.title ?? work.doi! }))
    : []
  return {
    author: { ...splitName(author.display_name), name: author.display_name, orcid },
    // Leave room for record-only DOIs even when OpenAlex fills the list.
    works: mergeWorks(openAlexWorks.slice(0, 30), recordWorks, openAlexWorks.slice(30)).slice(0, MAX_AUTHOR_WORKS),
    worksCount: author.works_count,
  }
}

/** Works from several lists, each DOI once, in the order first seen. */
export function mergeWorks(...lists: AuthorWork[][]): AuthorWork[] {
  const seen = new Set<string>()
  return lists.flat().filter((work) => {
    const key = work.doi.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

const metadataCache = new Map<string, Promise<SourceMetadata>>()
const orcidCache = new Map<string, Promise<OrcidAuthor>>()

/** `fetchSourceMetadata`, once per URL per visit — the Publisher and Author tabs share it. */
export function sourceMetadata(url: string, doi: string | null): Promise<SourceMetadata> {
  let pending = metadataCache.get(url)
  if (!pending) {
    pending = fetchSourceMetadata(url, doi, new AbortController().signal)
    pending.catch(() => metadataCache.delete(url))
    metadataCache.set(url, pending)
  }
  return pending
}

/** `fetchOrcidAuthor`, once per iD per visit. */
export function orcidAuthor(orcid: string): Promise<OrcidAuthor> {
  let pending = orcidCache.get(orcid)
  if (!pending) {
    pending = fetchOrcidAuthor(orcid, new AbortController().signal)
    pending.catch(() => orcidCache.delete(orcid))
    orcidCache.set(orcid, pending)
  }
  return pending
}

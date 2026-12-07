/**
 * Find an author or a publisher by name on Wikidata — so a reader with a
 * name, not an ORCID iD or a URL, can still start a search, and tell people
 * with similar names apart by their descriptions.
 *
 * Two searches in parallel, then one lookup of the hits' statements:
 * 1. `wbsearchentities` — label and alias prefixes, ranked as you type.
 * 2. Full-text search for people with an ORCID iD (`haswbstatement:P496`), which
 *    also finds "Silvia Gutiérrez" under "Silvia E. Gutiérrez De la Torre".
 * Kept: people with an ORCID iD (→ Author tab) and anything else with an
 * official website (P856 → its domain, for the Publisher tab).
 */
import { actionApi } from './citations'
import { publisherDomain } from './sources'
import { norm } from './templates'

export interface WikidataMatch {
  /** Item ID, e.g. "Q107598000". */
  id: string
  label: string
  description: string | null
  kind: 'author' | 'publisher'
  /** What to search: the ORCID iD's URL, or the publisher's domain. */
  value: string
  /** "ORCID 0000-0001-8717-2291" or "elpais.com". */
  detail: string
}

const HOST = 'www.wikidata.org'
/** Suggestions shown at most. */
const MAX_MATCHES = 8

type Snak = { mainsnak?: { datavalue?: { value?: unknown } } }
type Entity = {
  labels?: Record<string, { value: string }>
  descriptions?: Record<string, { value: string }>
  claims?: Record<string, Snak[]>
}

const firstValue = (entity: Entity, property: string) =>
  entity.claims?.[property]?.map((claim) => claim.mainsnak?.datavalue?.value).find((value) => value !== undefined)

/**
 * Does every typed word start a word of the name? Full-text search also finds
 * people whose description merely mentions the words ("journalist at El País").
 */
const nameMatches = (label: string, query: string) => {
  const words = norm(label).split(/[\s-]+/)
  return norm(query).split(/[\s-]+/).every((typed) => words.some((word) => word.startsWith(typed)))
}

const isHuman = (entity: Entity) =>
  (entity.claims?.P31 ?? []).some((claim) => (claim.mainsnak?.datavalue?.value as { id?: string } | undefined)?.id === 'Q5')

/** People with an ORCID iD and publishers with a website whose name matches `query`. */
export async function searchWikidata(query: string, signal: AbortSignal): Promise<WikidataMatch[]> {
  const text = query.trim()
  if (text.length < 3) return []
  // A trailing wildcard so a half-typed surname still matches ("Gutié" → "Gutiérrez").
  const words = text.replace(/["*]/g, '')
  const [prefixHits, peopleHits] = await Promise.all([
    actionApi(
      HOST,
      { action: 'wbsearchentities', search: text, language: 'en', uselang: 'en', type: 'item', limit: '10' },
      signal,
    ).then((data) => ((data.search ?? []) as { id: string }[]).map((hit) => hit.id)),
    actionApi(
      HOST,
      { action: 'query', list: 'search', srsearch: `${words}* haswbstatement:P496`, srlimit: '6', srprop: '' },
      signal,
    ).then((data) => ((data.query?.search ?? []) as { title: string }[]).map((hit) => hit.title)),
  ])
  const ids = [...new Set([...prefixHits, ...peopleHits])]
  if (!ids.length) return []

  const data = await actionApi(
    HOST,
    { action: 'wbgetentities', ids: ids.join('|'), props: 'labels|descriptions|claims', languages: 'en', languagefallback: '1' },
    signal,
  )
  const entities = (data.entities ?? {}) as Record<string, Entity>
  const matches: WikidataMatch[] = []
  for (const id of ids) {
    const entity = entities[id]
    if (!entity) continue
    const label = entity.labels?.en?.value ?? Object.values(entity.labels ?? {})[0]?.value ?? id
    const description = entity.descriptions?.en?.value ?? Object.values(entity.descriptions ?? {})[0]?.value ?? null
    const orcid = firstValue(entity, 'P496')
    if (!prefixHits.includes(id) && !nameMatches(label, text)) continue
    if (typeof orcid === 'string') {
      matches.push({ id, label, description, kind: 'author', value: `https://orcid.org/${orcid}`, detail: `ORCID ${orcid}` })
      continue
    }
    // A person's homepage isn't a publisher; without an ORCID iD they can't be searched as an author.
    const website = firstValue(entity, 'P856')
    const domain = typeof website === 'string' && !isHuman(entity) ? publisherDomain(website) : null
    if (domain) matches.push({ id, label, description, kind: 'publisher', value: domain, detail: domain })
  }
  return matches.slice(0, MAX_MATCHES)
}

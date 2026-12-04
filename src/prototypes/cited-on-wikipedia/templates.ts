/**
 * Reading citation templates out of wikitext — `{{cite news |last=Chang
 * |first=Kenneth |title=… |work=The New York Times}}` and their equivalents on
 * other large wikis — and matching the names in them.
 */

export interface PersonName {
  /** Given name(s) as published — may be initials ("C. I."). */
  first: string
  last: string
}

/** Split "Kenneth Chang" or "Chang, Kenneth" into first / last. */
export function splitName(full: string): PersonName {
  const clean = full.replace(/\s+/g, ' ').trim()
  if (clean.includes(',')) {
    const [last, ...rest] = clean.split(',')
    return { first: rest.join(',').trim(), last: last.trim() }
  }
  const parts = clean.split(' ')
  return { first: parts.slice(0, -1).join(' '), last: parts[parts.length - 1] ?? '' }
}

export interface AuthorReference {
  title: string
  url: string | null
  doi: string | null
  /** Publication or website, e.g. "The New York Times". */
  publisher: string | null
  date: string | null
}

/** Every template's parameters (`{{name |key=value …}}`), nested ones included. */
export function parseTemplates(wikitext: string): Record<string, string>[] {
  const text = wikitext.replace(/<!--[\s\S]*?-->/g, '')
  const templates: Record<string, string>[] = []
  const starts: number[] = []
  for (let i = 0; i < text.length - 1; i++) {
    if (text[i] === '{' && text[i + 1] === '{') {
      starts.push(i)
      i++
    } else if (text[i] === '}' && text[i + 1] === '}' && starts.length) {
      const start = starts.pop()!
      templates.push(templateParams(text.slice(start + 2, i)))
      i++
    }
  }
  return templates
}

/** Split a template body on its top-level pipes into `key → value` (positional parameters dropped). */
function templateParams(body: string): Record<string, string> {
  const parts: string[] = []
  let depth = 0
  let current = ''
  for (let i = 0; i < body.length; i++) {
    const pair = body.slice(i, i + 2)
    if (pair === '{{' || pair === '[[') {
      depth++
      current += pair
      i++
    } else if ((pair === '}}' || pair === ']]') && depth > 0) {
      depth--
      current += pair
      i++
    } else if (body[i] === '|' && depth === 0) {
      parts.push(current)
      current = ''
    } else {
      current += body[i]
    }
  }
  parts.push(current)

  const params: Record<string, string> = { '': parts[0].trim().toLowerCase() }
  for (const part of parts.slice(1)) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    const value = plainText(part.slice(eq + 1))
    if (value) params[part.slice(0, eq).trim().toLowerCase()] = value
  }
  return params
}

/** Wikitext value → plain text: links to their labels, templates and markup removed. */
function plainText(value: string): string {
  return value
    .replace(/\{\{[^{}]*\}\}/g, '')
    .replace(/\[\[(?:[^|\]]*\|)?([^\]]*)\]\]/g, '$1')
    .replace(/\[(?:https?:)?\/\/\S+\s+([^\]]*)\]/g, '$1')
    .replace(/'{2,}/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Parameter names across the largest wikis' citation templates. */
const LAST = /^(?:last|surname|author-last|last-author|nom|apellidos?|cognome|nachname)(\d*)$/
const FIRST = /^(?:first|given|author-first|first-author|prénom|prenom|nombre|nome|vorname)(\d*)$/
const AUTHOR = /^(?:author|authors|autor|autore|autori|autores|autoren|auteur|auteurs)(\d*)$/
export const TITLE = ['title', 'titel', 'titre', 'título', 'titolo', 'chapter']
export const URL_KEYS = ['url', 'chapter-url', 'archive-url']
export const PUBLISHER = [
  'work', 'website', 'newspaper', 'journal', 'magazine', 'periodical', 'agency', 'publisher',
  'werk', 'sammelwerk', 'zeitschrift', 'hrsg', 'périodique', 'éditeur', 'editorial', 'publicación',
  'periódico', 'sito', 'editore', 'rivista', 'pubblicazione',
]
const DATE = ['date', 'year', 'datum', 'jahr', 'date de publication', 'année', 'fecha', 'año', 'data', 'anno']

export const first = (params: Record<string, string>, keys: string[]) => keys.map((k) => params[k]).find(Boolean) ?? null

/** Names in one template's author fields. */
export function templateAuthors(params: Record<string, string>): PersonName[] {
  const names: PersonName[] = []
  for (const [key, value] of Object.entries(params)) {
    const last = key.match(LAST)
    if (last) {
      const given = Object.entries(params).find(([k]) => k.match(FIRST)?.[1] === last[1])?.[1] ?? ''
      names.push({ first: given, last: value })
      continue
    }
    if (AUTHOR.test(key)) {
      // "authors=" can hold several: "Kenneth Chang; Dennis Overbye" or "… and …".
      for (const one of value.split(/\s*;\s*|\s+(?:and|und|et|y|e)\s+/)) if (one) names.push(splitName(one))
      continue
    }
    if (key === 'vauthors') {
      // Vancouver style: "Chang K, Smith JA".
      for (const one of value.split(/\s*,\s*/)) {
        const tokens = one.trim().split(/\s+/)
        if (tokens.length > 1) names.push({ last: tokens.slice(0, -1).join(' '), first: tokens[tokens.length - 1] })
      }
    }
  }
  return names
}

export const norm = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()

/** Given-name tokens; Vancouver initials ("JA") become one token per letter. */
export function givenTokens(given: string): string[] {
  return given
    .replace(/\./g, ' ')
    .split(/[\s-]+/)
    .filter(Boolean)
    .flatMap((token) => (/^\p{Lu}{2,3}$/u.test(token) ? [...token] : [token]))
    .map(norm)
}

/**
 * Is the cited family name the author's? Display names don't say where the
 * family name starts ("Silvia Eunice Gutiérrez De la Torre"), so any trailing
 * run of the name's words counts ("Torre", "Gutiérrez De la Torre"), as does a
 * single later word ("Gutiérrez").
 */
function familyNameMatches(citedLast: string, author: PersonName): boolean {
  const last = norm(citedLast)
  if (!last) return false
  if (last === norm(author.last)) return true
  const words = norm(`${author.first} ${author.last}`).split(' ')
  for (let i = 1; i < words.length; i++) if (words.slice(i).join(' ') === last) return true
  return words.indexOf(last) > 0
}

/** Does a cited name refer to the author? */
export function matchName(cited: PersonName, author: PersonName): 'name' | 'initials' | null {
  if (!familyNameMatches(cited.last, author)) return null
  const ours = givenTokens(author.first)
  const theirs = givenTokens(cited.first)
  const [a, b] = [ours[0], theirs[0]]
  if (!a || !b || a[0] !== b[0]) return null
  // Middle names or initials both sides give must agree: "John W. Welch" is
  // not "John J. Welch". One side leaving them out is fine ("John Welch").
  for (let i = 1; i < Math.min(ours.length, theirs.length); i++) {
    const [x, y] = [ours[i], theirs[i]]
    if (x[0] !== y[0] || (x.length > 1 && y.length > 1 && x !== y)) return null
  }
  if (a.length > 1 && b.length > 1) return a === b ? 'name' : null
  return 'initials'
}

export const formatName = ({ first, last }: PersonName) => (first ? `${last}, ${first}` : last)

export const normDoi = (doi: string) => doi.trim().toLowerCase().replace(/^https?:\/\/(dx\.)?doi\.org\//, '')

/** The DOI in a doi.org link, if it is one. */
const doiFromUrl = (url: string | null) => {
  const match = url?.match(/^https?:\/\/(?:dx\.)?doi\.org\/(10\.\S+)$/i)
  if (!match) return null
  try {
    return normDoi(decodeURIComponent(match[1]))
  } catch {
    return normDoi(match[1])
  }
}

export function referenceOf(params: Record<string, string>): AuthorReference | null {
  const title = first(params, TITLE)
  if (!title) return null
  return {
    title,
    url: first(params, URL_KEYS),
    // A doi.org link in `url=` names the DOI as surely as `doi=`.
    doi: params.doi ? normDoi(params.doi) : doiFromUrl(first(params, URL_KEYS)),
    publisher: first(params, PUBLISHER),
    date: first(params, DATE),
  }
}


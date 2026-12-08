<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import {
  CdxButton,
  CdxField,
  CdxIcon,
  CdxMessage,
  CdxProgressBar,
  CdxLookup,
  CdxTab,
  CdxTable,
  CdxTabs,
  CdxToggleSwitch,
} from '@wikimedia/codex'
import { TableRowIdentifier } from '@wikimedia/codex'
import type { MenuItemData, TableColumn, TableSort } from '@wikimedia/codex'
import {
  cdxIconChart,
  cdxIconCollapse,
  cdxIconExpand,
  cdxIconLanguage,
  cdxIconLink,
  cdxIconReferences,
} from '@wikimedia/codex-icons'

import PlainWrapper from '@/components/PlainWrapper.vue'

import {
  createLimiter,
  fetchAnnualViews,
  fetchCitedBy,
  fetchReferenceAnchor,
  fetchWikidataIds,
  fetchWikipedias,
  findCitations,
  isRateLimited,
  MAJOR_LANGS,
  MAX_RESULTS,
  parseSourceInput,
  type Citation,
  type CitedByInfo,
  setBackground,
  type SourceQuery,
  type Wiki,
} from './citations'
import { loadCachedCheck, saveCachedCheck } from './resultsCache'
import LanguageFilter, { type LanguageOption } from './LanguageFilter.vue'
import ShareSummaryDialog from './ShareSummaryDialog.vue'
import SummaryBadge from './SummaryBadge.vue'
import PendingCell from './PendingCell.vue'
import type { CitationSummary } from './summary'
import AuthorResults from './AuthorResults.vue'
import PublisherResults from './PublisherResults.vue'
import { parseOrcid, sourceMetadata } from './sources'
import { searchWikidata, type WikidataMatch } from './wikidata'

definePage({
  meta: {
    title: 'Cited on Wikipedia',
    description: 'Use this tool to check how a reference has been used on Wikipedia.',
    category: 'prototype',
    platform: 'web',
  },
})

const input = ref('')
const inputError = ref<string | null>(null)

/**
 * What was last submitted — every tab reads it, so editing the field doesn't
 * change results until "Check". Each submission starts every tab's search at
 * once; the open tab's requests go first (see `setBackground`).
 */
const submitted = ref('')
/** An ORCID iD was submitted: only the Author tab applies. */
const submittedOrcid = computed(() => parseOrcid(submitted.value))

type Tab = 'reference' | 'publisher' | 'author'
const TABS: Tab[] = ['reference', 'publisher', 'author']
const activeTab = ref<Tab>('reference')

function submit() {
  // The field shows a picked suggestion's name; check what it stands for.
  const typed = input.value.trim()
  const value = picked.value && typed === picked.value.label ? picked.value.value : typed
  if (parseOrcid(value)) {
    activeTab.value = 'author'
  } else if (!parseSourceInput(value)) {
    inputError.value = suggestions.value.length
      ? 'Pick an author or publisher from the suggestions, or enter a URL, DOI or ORCID iD.'
      : 'Enter a URL, DOI or ORCID iD, or type a name and pick an author or publisher from the suggestions.'
    return
  }
  inputError.value = null
  suggestions.value = []
  submitted.value = value
}

// ---------- name search (Wikidata) ----------

/** Authors (with an ORCID iD) and publishers (with a website) matching a typed name. */
const suggestions = ref<WikidataMatch[]>([])
const selectedSuggestion = ref<string | null>(null)
/** The suggestion last picked — its name stays in the field, so Check reruns it. */
const picked = ref<WikidataMatch | null>(null)
let suggestAbort: AbortController | null = null
let suggestTimer: ReturnType<typeof setTimeout> | undefined

/** Only names get suggestions — a URL, DOI or ORCID iD is checked as it is. */
const looksLikeName = (value: string) =>
  value.trim().length >= 3 && !/[/:.]|^\d{4}-|^10\./.test(value.trim())

function onType(value: string) {
  input.value = value
  if (picked.value && value === picked.value.label) return
  picked.value = null
  inputError.value = null
  selectedSuggestion.value = null
  clearTimeout(suggestTimer)
  suggestAbort?.abort()
  if (!looksLikeName(value)) {
    suggestions.value = []
    return
  }
  suggestTimer = setTimeout(() => {
    suggestAbort = new AbortController()
    const { signal } = suggestAbort
    searchWikidata(value, signal)
      .then((found) => {
        if (!signal.aborted) suggestions.value = found
      })
      .catch(() => {
        if (!signal.aborted) suggestions.value = []
      })
  }, 300)
}

const suggestionItems = computed<MenuItemData[]>(() =>
  suggestions.value.map((match) => ({
    value: match.id,
    label: match.label,
    description: [match.kind === 'author' ? 'Author' : 'Publisher', match.detail, match.description]
      .filter(Boolean)
      .join(' · '),
  })),
)

/**
 * Enter checks what's typed — unless it picked a highlighted suggestion,
 * which checks that instead (the lookup handles it first).
 */
function onEnter() {
  setTimeout(() => {
    if (!selectedSuggestion.value) submit()
  })
}

/** Picking a suggestion checks it straight away, on the tab it's for. */
function onPick(id: string | null) {
  selectedSuggestion.value = id
  const match = suggestions.value.find((item) => item.id === id)
  if (!match) return
  picked.value = match
  input.value = match.label
  activeTab.value = match.kind === 'author' ? 'author' : 'publisher'
  submit()
}

const publisherBusy = ref(false)
const authorBusy = ref(false)
/** "Publisher (searching)" while a search runs, so a hidden tab's progress shows. */
const tabLabel = (label: string, searching: boolean) => (searching ? `${label} (searching)` : label)

/** Submission the Reference tab last ran for. */
let referenceCheckedFor = ''
watch([activeTab, submitted], () => {
  // A check keeps running while another tab is open, yielding to that tab's requests.
  if (abort) setBackground(abort.signal, activeTab.value !== 'reference')
  // Every submission starts the check, whichever tab is open.
  if (!submitted.value || submittedOrcid.value) return
  if (referenceCheckedFor === submitted.value) return
  referenceCheckedFor = submitted.value
  void check()
})

type Phase = 'idle' | 'searching' | 'enriching' | 'done' | 'error'
const phase = ref<Phase>('idle')
const errorMessage = ref<string | null>(null)
const rows = ref<Citation[]>([])
const truncated = ref(false)
/** Citing articles found across all wikis — can exceed the rows shown (caps). */
const totalFound = ref(0)

/** Most rows shown from any one wiki, so a big wiki can't crowd out other languages. */
const MAX_PER_WIKI = 50

/** "Exact URL only": match the URL itself, not other links to the same work (DOI). */
const exactUrlOnly = ref(false)
/** Whether the results on screen came from a DOI match. */
const checkedByDoi = ref(false)

/**
 * The DOI of the URL on screen when it doesn't contain one, from looking the
 * URL up (Citoid) — e.g. a publisher's chapter page whose DOI only shows on it.
 */
const lookedUpDoi = ref<{ source: string; doi: string } | null>(null)

/** DOI of the URL being typed (in it, or looked up) — the toggle only matters when there is one. */
const inputDoi = computed(
  () => parseSourceInput(input.value)?.doi ?? (lookedUpDoi.value?.source === input.value ? lookedUpDoi.value.doi : null),
)

/** How long the Reference tab waits for a URL's DOI before searching the URL alone. */
const DOI_LOOKUP_TIMEOUT_MS = 6000

/** The DOI behind a URL that doesn't contain one; shared with the other tabs' lookup. */
async function lookUpDoi(url: string, signal: AbortSignal): Promise<string | null> {
  const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), DOI_LOOKUP_TIMEOUT_MS))
  const doi = await Promise.race([sourceMetadata(url, null).then((m) => m.doi).catch(() => null), timeout])
  if (signal.aborted) return null
  if (doi) lookedUpDoi.value = { source: url, doi }
  return doi
}

// Flipping the toggle re-runs the check for the URL on screen.
watch(exactUrlOnly, () => {
  if (rows.value.length || phase.value === 'done') void check()
})
const enriched = ref(0)
const wikisTotal = ref(0)
const wikisSearched = ref(0)
/** Wikis whose search errored even after retries — their citations may be missing. */
const wikisFailed = ref(0)

let abort: AbortController | null = null

/** Polled while a check runs, so the status can say when Wikimedia is holding us back. */
const rateLimited = ref(false)
const rateLimitTimer = setInterval(() => (rateLimited.value = isRateLimited()), 500)

onBeforeUnmount(() => {
  abort?.abort()
  clearInterval(rateLimitTimer)
})

// `?url=…` (e.g. from a shared badge) pre-fills the field and runs the check.
const route = useRoute()
onMounted(() => {
  const tab = route.query.tab
  if (typeof tab === 'string' && TABS.includes(tab as Tab)) activeTab.value = tab as Tab
  const url = route.query.url
  if (typeof url === 'string' && url.trim()) {
    input.value = url
    submit()
  }
})

/** When the shown results came from a previous check (set on cache hit). */
const cachedAt = ref<number | null>(null)

/** Tag rows (all from one wiki) with their Wikidata item, so same-topic articles group. */
async function assignWikidataIds(wikiRows: Citation[], signal: AbortSignal) {
  try {
    const ids = await fetchWikidataIds(wikiRows[0].host, wikiRows.map((r) => r.title), signal)
    for (const row of wikiRows) row.qid = ids.get(row.title) ?? null
  } catch {
    // Ungrouped is still correct — each row just stands alone.
    for (const row of wikiRows) row.qid ??= null
  }
}

/** Load annual views and the citing edit for one row (a reactive proxy). The anchor loads on hover. */
async function enrichRow(row: Citation, signal: AbortSignal) {
  await Promise.all([
    fetchAnnualViews(row, signal)
      .then((views) => (row.views = views))
      .catch(() => {
        row.views = null
        row.viewsFailed = !signal.aborted
      }),
    fetchCitedBy(row, signal)
      .then((citedBy) => (row.citedBy = citedBy))
      .catch(() => {
        row.citedBy = null
        row.citedByFailed = !signal.aborted
      }),
  ])
  if (!signal.aborted) enriched.value++
}

/**
 * Resolve the `cite_note-…` anchor on hover/focus, so the link usually targets
 * the reference by the time it's clicked — one page fetch per row the reader
 * actually points at, instead of one per row upfront.
 */
const anchorRequested = new Set<string>()

function prefetchAnchor(row: Citation) {
  if (typeof row.anchor === 'string' || anchorRequested.has(row.key)) return
  anchorRequested.add(row.key) // The plain article link works while this loads.
  fetchReferenceAnchor(row, new AbortController().signal)
    .then((anchor) => (row.anchor = anchor))
    .catch(() => anchorRequested.delete(row.key))
}

/** Every Wikipedia was searched, not just the `MAJOR_LANGS` ones. */
const searchedAll = ref(false)
const allWikisCount = ref(0)
/** The check on screen, for "Search all Wikipedias" to add to. */
let checkedQuery: { source: SourceQuery; cacheKey: string } | null = null

async function check(options: { refresh?: boolean } = {}) {
  const source = parseSourceInput(submitted.value)
  if (!source) return
  checkedSource.value = submitted.value

  abort?.abort()
  abort = new AbortController()
  setBackground(abort.signal, activeTab.value !== 'reference')
  const { signal } = abort

  rows.value = []
  truncated.value = false
  totalFound.value = 0
  enriched.value = 0
  wikisSearched.value = 0
  wikisFailed.value = 0
  wikisTotal.value = 0
  searchedAll.value = false
  errorMessage.value = null
  cachedAt.value = null
  expanded.value = new Set()
  languageFilter.value = []

  // No DOI in the URL? Its page may name one: look it up, so citations of the
  // same work by DOI are found too (the URL's own links still are).
  if (!source.doi && !source.domainOnly) {
    phase.value = 'searching'
    const doi = await lookUpDoi(submitted.value.trim(), signal)
    if (signal.aborted) return
    if (doi) {
      source.doi = doi
      source.doiLookedUp = true
    }
  }
  // Match the work by its DOI unless "Exact URL only" is on.
  source.byDoi = Boolean(source.doi) && !exactUrlOnly.value
  checkedByDoi.value = source.byDoi

  const cacheKey = source.byDoi
    ? `doi:${source.doiLookedUp ? `${source.normalized}+` : ''}${source.doi!.toLowerCase()}`
    : `${source.domainOnly ? 'domain:' : ''}${source.normalized}`
  checkedQuery = { source, cacheKey }
  const cached = options.refresh ? null : loadCachedCheck(cacheKey)
  if (cached) {
    rows.value = cached.rows
    truncated.value = cached.truncated
    totalFound.value = cached.totalFound ?? cached.rows.length
    wikisTotal.value = cached.wikisTotal
    wikisSearched.value = cached.wikisTotal
    enriched.value = cached.rows.length
    // Entries saved before tiered searching covered every wiki.
    searchedAll.value = cached.searchedAll ?? true
    cachedAt.value = cached.savedAt
    phase.value = 'done'
    allWikisCount.value = (await fetchWikipedias()).length
    return
  }

  phase.value = 'searching'
  try {
    const wikis = await fetchWikipedias()
    if (signal.aborted) return
    allWikisCount.value = wikis.length
    // The largest Wikipedias first — a few dozen requests instead of ~350.
    await sweep(
      wikis.filter((wiki) => MAJOR_LANGS.includes(wiki.lang)),
      signal,
    )
  } catch (err) {
    if (signal.aborted) return
    errorMessage.value = err instanceof Error ? err.message : String(err)
    phase.value = 'error'
  }
}

/** The long tail: every Wikipedia not searched yet, added to the results on screen. */
async function searchRemaining() {
  if (!checkedQuery) return
  abort?.abort()
  abort = new AbortController()
  setBackground(abort.signal, activeTab.value !== 'reference')
  const { signal } = abort
  cachedAt.value = null
  searchedAll.value = true
  try {
    const wikis = (await fetchWikipedias()).filter((wiki) => !MAJOR_LANGS.includes(wiki.lang))
    if (signal.aborted) return
    await sweep(wikis, signal, { adding: true })
  } catch (err) {
    if (signal.aborted) return
    errorMessage.value = err instanceof Error ? err.message : String(err)
    phase.value = 'error'
  }
}

/** Search `wikis`, enrich what's found, and save the finished check. */
async function sweep(wikis: Wiki[], signal: AbortSignal, options: { adding?: boolean } = {}) {
  const { source, cacheKey } = checkedQuery!
  phase.value = 'searching'
  wikisSearched.value = options.adding ? wikisTotal.value : 0
  wikisTotal.value = (options.adding ? wikisTotal.value : 0) + wikis.length
  wikisFailed.value = 0

  // Rows start enriching as soon as they're found, while other wikis are still being searched.
  const enrich = createLimiter(3)
  const enriching: Promise<void>[] = []

  await findCitations(
    wikis,
    source,
    signal,
    (hits, total) => {
      totalFound.value += total
      // Cap each wiki as well as the total, so one big wiki (a DOI cited in
      // hundreds of English articles) can't crowd out every other language.
      const room = Math.max(Math.min(MAX_PER_WIKI, MAX_RESULTS - rows.value.length), 0)
      if (total > room) truncated.value = true
      const added = hits.slice(0, room)
      if (!added.length) return
      rows.value.push(...added)
      // Reactive proxies, so background updates re-render their row.
      const proxies = rows.value.slice(-added.length)
      // One wiki's hits per call — one request for all their Wikidata IDs.
      enriching.push(assignWikidataIds(proxies, signal))
      for (const row of proxies) {
        enriching.push(enrich(() => enrichRow(row, signal)))
      }
    },
    (ok) => {
      wikisSearched.value++
      if (!ok) wikisFailed.value++
    },
  )
  if (signal.aborted) return

  phase.value = 'enriching'
  await Promise.all(enriching)
  if (signal.aborted) return
  phase.value = 'done'

  // Only cache complete, error-free checks — a partial result would stick for a day.
  const clean = !wikisFailed.value && rows.value.every((r) => !r.viewsFailed && !r.citedByFailed)
  if (clean) {
    saveCachedCheck(cacheKey, {
      wikisTotal: wikisTotal.value,
      truncated: truncated.value,
      totalFound: totalFound.value,
      searchedAll: searchedAll.value,
      rows: rows.value,
    })
  }
}

const timeFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })

function articleHref(row: Citation): string {
  const base = `https://${row.host}/wiki/${encodeURIComponent(row.title.replace(/ /g, '_'))}`
  return row.anchor ? `${base}#${row.anchor}` : base
}

/**
 * Fixed widths (any `width` switches CdxTable to `table-layout: fixed`), so
 * expanding a group never reflows the columns. Language fits "Vietnamese + 1 more"
 * on one line; views and cited-on fit their headers (with sort icon) and values
 * on one line; Article takes the rest.
 */
const columns: TableColumn[] = [
  { id: 'article', label: 'Article', allowSort: true },
  { id: 'language', label: 'Language', allowSort: true, width: '11rem' },
  { id: 'views', label: 'Annual views', textAlign: 'number', allowSort: true, width: '9.5rem' },
  { id: 'citedOn', label: 'Cited on', allowSort: true, width: '10rem' },
]

/** "2025-05-30" — year first, so it reads in sort order. UTC, as page histories are. */
const citedOnDate = (iso: string) => new Date(iso).toISOString().slice(0, 10)

const diffHref = (host: string, revid: number) => `https://${host}/w/index.php?diff=${revid}`

/** Most recently cited first by default. CdxTable only emits the sort state; the data is sorted here. */
const sort = ref<TableSort>({ citedOn: 'desc' })

/** Single-column sort: keep only the column whose order just changed. */
function onSort(next: TableSort) {
  const changed = Object.keys(next).find((column) => next[column] !== sort.value[column])
  sort.value = changed ? { [changed]: next[changed] } : next
}

/**
 * Same-topic articles in different languages, grouped by Wikidata item. The
 * most-visited language leads; rows without an item (or still loading one)
 * stand alone.
 */
interface TopicGroup {
  key: string
  rows: Citation[]
}

/**
 * Browser language codes that differ from their Wikipedia's subdomain
 * (the browser gives e.g. "nb-NO" for Norwegian Bokmål; its Wikipedia is no.wikipedia.org).
 */
const BROWSER_TO_WIKI: Record<string, string> = { nb: 'no', nn: 'nn', iw: 'he', in: 'id', ji: 'yi', fil: 'tl', 'zh-yue': 'zh-yue' }

/**
 * The reader's Wikipedias, most preferred first. A page can't see which wiki
 * someone uses, but the browser shares its preferred languages, e.g.
 * ["en-GB", "en"] → ["en"], ["ja", "en-US"] → ["ja", "en"].
 */
const readerLangs = (() => {
  const langs: string[] = []
  for (const tag of navigator.languages?.length ? navigator.languages : [navigator.language]) {
    const lower = tag.toLowerCase()
    const base = lower.split('-')[0]
    for (const code of [BROWSER_TO_WIKI[lower], BROWSER_TO_WIKI[base], lower, base]) {
      if (code && !langs.includes(code)) langs.push(code)
    }
  }
  return langs
})()

const readerRank = (lang: string) => {
  const i = readerLangs.indexOf(lang)
  return i === -1 ? Infinity : i
}

/** Group order: the reader's own language(s) first, then most-viewed. */
const byReaderThenVisits = (a: Citation, b: Citation) =>
  readerRank(a.lang) - readerRank(b.lang) ||
  (typeof b.views === 'number' ? b.views : -1) - (typeof a.views === 'number' ? a.views : -1)

/** Language codes to include; empty = all (the default). Filters the table only. */
const languageFilter = ref<string[]>([])

/** Languages present in the results, most-cited first — the filter's options. */
const languageOptions = computed<LanguageOption[]>(() => {
  const byLang = new Map<string, LanguageOption>()
  for (const row of rows.value) {
    const option = byLang.get(row.lang)
    if (option) option.citations++
    else byLang.set(row.lang, { value: row.lang, label: row.language, citations: 1 })
  }
  return [...byLang.values()].sort((a, b) => b.citations - a.citations || a.label.localeCompare(b.label))
})

/** Rows the table shows — filtered before grouping, so groups hold only included languages. */
const visibleRows = computed(() => {
  if (!languageFilter.value.length) return rows.value
  const include = new Set(languageFilter.value)
  return rows.value.filter((row) => include.has(row.lang))
})

const filterNote = computed(() => {
  if (!languageFilter.value.length) return null
  const shown = visibleRows.value.length
  const languages = languageFilter.value.length
  return `Showing ${shown} of ${rows.value.length} citations, from ${languages} of ${languageOptions.value.length} Wikipedias.`
})

const groups = computed<TopicGroup[]>(() => {
  const byKey = new Map<string, Citation[]>()
  for (const row of visibleRows.value) {
    const key = row.qid ?? row.key
    const members = byKey.get(key)
    if (members) members.push(row)
    else byKey.set(key, [row])
  }
  return [...byKey].map(([key, members]) => ({ key, rows: [...members].sort(byReaderThenVisits) }))
})

/** Topic groups currently showing their other languages. */
const expanded = ref(new Set<string>())

function toggleGroup(key: string) {
  const next = new Set(expanded.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  expanded.value = next
}

/**
 * Views for a whole group: the sum across its languages. `undefined`
 * while any are still loading (so the total never shows half-counted); `null`
 * when none are available.
 */
function groupViews(group: TopicGroup): number | null | undefined {
  if (group.rows.some((row) => row.views === undefined)) return undefined
  const known = group.rows.filter((row) => typeof row.views === 'number')
  return known.length ? known.reduce((sum, row) => sum + (row.views as number), 0) : null
}

/** A citing edit, with the wiki it was made on (for its diff link). */
type CitedOn = { info: CitedByInfo; host: string }

/**
 * Most recent citation in a group — the latest time any of its languages added
 * the source, matching the default "most recently cited" sort. `undefined`
 * while any are loading; `null` when none are known.
 */
function groupCitedOn(group: TopicGroup): CitedOn | null | undefined {
  if (group.rows.some((row) => row.citedBy === undefined)) return undefined
  let latest: CitedOn | null = null
  for (const row of group.rows) {
    if (!row.citedBy) continue
    if (!latest || Date.parse(row.citedBy.timestamp) > Date.parse(latest.info.timestamp)) {
      latest = { info: row.citedBy, host: row.host }
    }
  }
  return latest
}

function userHref(host: string, user: string): string {
  // IP editors have no user page — link their contributions instead.
  const isIp = /^[\d.]+$|:/.test(user)
  const page = isIp ? `Special:Contributions/${user}` : `User:${user}`
  return `https://${host}/wiki/${encodeURIComponent(page.replace(/ /g, '_'))}`
}

type TableRow = {
  [TableRowIdentifier]: string
  article: string
  language: string
  /** Shown value: the group total on a collapsed group's row, else this language's own. */
  views: number | null | undefined
  /** Sort key: always the group total, so expanding a group never moves it. */
  groupViews: number | null | undefined
  /** Shown value: the group's latest citation when collapsed, else this language's own. */
  citedOn: CitedOn | null | undefined
  /** Sort key: always the group's latest, so expanding a group never moves it. */
  groupCitedOn: CitedOn | null | undefined
  row: Citation
  groupKey: string
  /** `main` = the group's lead language; `child` = another language, shown when expanded. */
  kind: 'main' | 'child'
  /** Other languages in the group (main rows only) — drives the toggle. */
  others: number
  /** Main row standing in for its whole group (it has other languages, and they're hidden). */
  representsGroup: boolean
}

const toTableRow = (row: Citation, group: TopicGroup, kind: TableRow['kind']): TableRow => {
  const others = kind === 'main' ? group.rows.length - 1 : 0
  const representsGroup = others > 0 && !expanded.value.has(group.key)
  const total = groupViews(group)
  const latest = groupCitedOn(group)
  const own: CitedOn | null | undefined = row.citedBy ? { info: row.citedBy, host: row.host } : row.citedBy
  return {
    // Stable identity, so rows keep their DOM (and hover/focus) as the order changes.
    [TableRowIdentifier]: row.key,
    article: row.title,
    language: row.language,
    views: representsGroup ? total : row.views,
    groupViews: total,
    citedOn: representsGroup ? latest : own,
    groupCitedOn: latest,
    row,
    groupKey: group.key,
    kind,
    others,
    representsGroup,
  }
}

/** Comparable value per column; `null` (loading / unavailable) always sorts last. */
function sortValue(item: TableRow, column: string): string | number | null {
  if (column === 'article') return item.article
  if (column === 'language') return item.language
  if (column === 'views') return item.groupViews ?? null
  if (column === 'citedOn') return item.groupCitedOn ? Date.parse(item.groupCitedOn.info.timestamp) : null
  return null
}

/** Groups sort by their lead row; an expanded group's other languages follow it, most-visited first. */
const tableData = computed(() => {
  const mains = groups.value.map((group) => ({ group, item: toTableRow(group.rows[0], group, 'main') }))

  const [column, order] = Object.entries(sort.value)[0] ?? []
  if (column && order && order !== 'none') {
    const direction = order === 'asc' ? 1 : -1
    mains.sort((a, b) => {
      const x = sortValue(a.item, column)
      const y = sortValue(b.item, column)
      if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1
      const result = typeof x === 'string' ? x.localeCompare(y as string) : x - (y as number)
      return result * direction
    })
  }

  return mains.flatMap(({ group, item }) =>
    expanded.value.has(group.key)
      ? [item, ...group.rows.slice(1).map((row) => toTableRow(row, group, 'child'))]
      : [item],
  )
})

const wikiCount = computed(() => new Set(rows.value.map((row) => row.lang)).size)

/** Rough, rounded totals: 12,609 → "13K", 291,344 → "290K", 1,234,567 → "1.2M". */
const roughNumber = new Intl.NumberFormat('en', { notation: 'compact', maximumSignificantDigits: 2 })

/** Sum of the views loaded so far — grows while rows are still loading. */
const totalVisits = computed(() =>
  rows.value.reduce((sum, row) => sum + (typeof row.views === 'number' ? row.views : 0), 0),
)

const plural = (label: string | number, count: number, noun: string) => `${label} ${noun}${count === 1 ? '' : 's'}`

/**
 * Stats beside the "Cited on Wikipedia" badge, above the table. Languages =
 * distinct wikis; views once any have loaded.
 */
const summaryStats = computed(() => {
  const citations = rows.value.length
  const languages = wikiCount.value
  const stats = [
    { key: 'citations', icon: cdxIconReferences, label: plural(citations.toLocaleString('en'), citations, 'citation') },
  ]
  stats.push({ key: 'languages', icon: cdxIconLanguage, label: plural(languages, languages, 'language') })
  if (rows.value.some((row) => typeof row.views === 'number')) {
    const views = totalVisits.value
    stats.push({ key: 'views', icon: cdxIconChart, label: plural(roughNumber.format(views), views, 'annual view') })
  }
  return stats
})

const busy = computed(() => phase.value === 'searching' || phase.value === 'enriching')

const shareOpen = ref(false)

/** Source URL of the results on screen — set when a check starts. */
const checkedSource = ref('')

/** What the Share summary badge reports — the same numbers as the summary row. */
const summary = computed<CitationSummary | null>(() => {
  if (!rows.value.length) return null
  const hasVisits = rows.value.some((row) => typeof row.views === 'number')
  return {
    source: checkedSource.value,
    citations: rows.value.length,
    languages: wikiCount.value,
    visits: hasVisits ? totalVisits.value : null,
  }
})

const statusText = computed(() => {
  if (rateLimited.value) return 'Wikipedia is limiting how fast this page can search. Waiting to continue…'
  const details = rows.value.length ? ` · Loaded details for ${enriched.value} of ${rows.value.length}` : ''
  if (phase.value === 'searching') {
    if (!wikisTotal.value) return 'Loading the list of Wikipedias…'
    const which = searchedAll.value ? 'Wikipedias' : 'largest Wikipedias'
    return `Searched ${wikisSearched.value} of ${wikisTotal.value} ${which}${details}…`
  }
  if (phase.value === 'enriching') return `Loading details (${enriched.value} of ${rows.value.length})…`
  return ''
})
</script>

<template>
  <PlainWrapper heading="Cited on Wikipedia" class="cited">
    <p>Use this tool to check how a reference has been used on Wikipedia.</p>

    <CdxField :status="inputError ? 'error' : 'default'" :messages="{ error: inputError ?? '' }">
      <template #label>Source URL, DOI, ORCID iD, or a name</template>
      <template #description>Type an author's or publisher's name to pick them from Wikidata.</template>
      <div class="cited__search" @keydown.enter="onEnter">
        <CdxLookup
          :selected="selectedSuggestion"
          :input-value="input"
          :menu-items="suggestionItems"
          :menu-config="{ visibleItemLimit: 6 }"
          :start-icon="cdxIconLink"
          class="cited__search-input"
          placeholder="https://www.example.com/article"
          aria-label="Source URL, DOI, ORCID iD, or a name"
          @update:input-value="onType"
          @update:selected="onPick"
        />
        <CdxButton class="cited__search-button" @click="submit()">Check</CdxButton>
      </div>
    </CdxField>

    <!-- Only meaningful when the URL carries a DOI: then other links to the same work count too. -->
    <div v-if="inputDoi && (!submitted || activeTab === 'reference')" class="cited__match">
      <CdxToggleSwitch v-model="exactUrlOnly">
        Exact URL only
        <!-- One description for both states, so the switch doesn't jump when toggled. -->
        <template #description>
          Count only articles that link to this exact URL, not other citations of the same work by its DOI
          ({{ inputDoi }}), such as doi.org links and citation templates.
        </template>
      </CdxToggleSwitch>
    </div>

    <CdxTabs v-if="submitted" v-model:active="activeTab" class="cited__tabs">
      <CdxTab name="reference" :label="tabLabel('Reference', busy)" :disabled="Boolean(submittedOrcid)">
        <div v-if="busy" class="cited__status" role="status">
          <CdxProgressBar inline :aria-label="statusText" />
          <small>{{ statusText }}</small>
        </div>

        <CdxMessage v-if="phase === 'error'" type="error" :allow-user-dismiss="false" class="cited__message">
          Couldn't complete the check: {{ errorMessage }}
        </CdxMessage>

        <CdxMessage
          v-else-if="phase !== 'searching' && phase !== 'idle' && !rows.length"
          :allow-user-dismiss="false"
          class="cited__message"
        >
          This URL isn't cited in any article across
          {{ searchedAll ? `${wikisTotal}` : `the ${wikisTotal} largest` }} Wikipedias.
          <CdxButton v-if="!searchedAll" weight="quiet" action="progressive" size="small" @click="searchRemaining">
            Search all {{ allWikisCount }} Wikipedias
          </CdxButton>
        </CdxMessage>

        <template v-if="rows.length">
          <div v-if="summary" class="cited__summary">
            <SummaryBadge :summary="summary" size="compact" :show-count="false" />
            <ul class="cited__summary-stats">
              <li v-for="stat in summaryStats" :key="stat.key" class="cited__summary-stat">
                <CdxIcon :icon="stat.icon" size="small" />
                {{ stat.label }}
              </li>
            </ul>
          </div>

          <p v-if="filterNote" class="cited__filter-note">
            <small>{{ filterNote }}</small>
            <CdxButton weight="quiet" action="progressive" size="small" @click="languageFilter = []">
              Show all languages
            </CdxButton>
          </p>

          <CdxTable
            :sort="sort"
            @update:sort="onSort"
            class="cited__table"
            caption="Citations"
            :columns="columns"
            :data="tableData"
          >
            <template #header>
              <div class="cited__table-actions">
                <LanguageFilter v-model="languageFilter" :options="languageOptions" :disabled="busy" />
                <CdxButton action="progressive" weight="primary" :disabled="busy" @click="shareOpen = true">
                  Share summary
                </CdxButton>
              </div>
            </template>

            <template #item-article="{ row }">
              <div class="cited__article" :class="`cited__article--${row.kind}`">
                <CdxButton
                  v-if="row.others"
                  weight="quiet"
                  size="small"
                  class="cited__toggle"
                  :aria-expanded="expanded.has(row.groupKey)"
                  :aria-label="`${expanded.has(row.groupKey) ? 'Hide' : 'Show'} ${row.others} other language${row.others === 1 ? '' : 's'}`"
                  @click="toggleGroup(row.groupKey)"
                >
                  <CdxIcon :icon="expanded.has(row.groupKey) ? cdxIconCollapse : cdxIconExpand" size="small" />
                </CdxButton>
                <a
                  :href="articleHref(row.row)"
                  target="_blank"
                  rel="noopener"
                  @pointerenter="prefetchAnchor(row.row)"
                  @focus="prefetchAnchor(row.row)"
                >
                  {{ row.article }}
                </a>
              </div>
            </template>

            <template #item-language="{ row }">
              {{ row.language }}
              <!-- Collapsed: the row stands for the whole group. Expanded: just this language. -->
              <span v-if="row.representsGroup" class="cited__pending">+{{ row.others }} more</span>
            </template>

            <template #item-views="{ row }">
              <PendingCell v-if="row.views === undefined" label="Loading views" />
              <span v-else-if="!row.representsGroup && row.row.viewsFailed" class="cited__pending">Couldn't load</span>
              <span v-else-if="row.views === null" class="cited__pending">—</span>
              <template v-else>{{ row.views.toLocaleString('en') }}</template>
            </template>

            <template #item-citedOn="{ row }">
              <PendingCell v-if="row.citedOn === undefined" label="Loading when it was cited" />
              <span v-else-if="!row.representsGroup && row.row.citedByFailed" class="cited__pending">
                Couldn't load
              </span>
              <span v-else-if="row.citedOn === null" class="cited__pending">Unknown</span>
              <!-- "2025-05-30 by Alice": the date links to the edit, the name to the editor. -->
              <span v-else class="cited__cited-on">
                <a :href="diffHref(row.citedOn.host, row.citedOn.info.revid)" target="_blank" rel="noopener">{{
                  citedOnDate(row.citedOn.info.timestamp)
                }}</a>
                <span class="cited__by">
                  by
                  <a
                    class="cited__editor"
                    :href="userHref(row.citedOn.host, row.citedOn.info.user)"
                    target="_blank"
                    rel="noopener"
                    >{{ row.citedOn.info.user }}</a
                  >
                </span>
              </span>
            </template>
          </CdxTable>

          <p v-if="truncated" class="cited__note">
            <small>
              Showing {{ rows.length }} of {{ totalFound.toLocaleString('en') }} citing articles (at most
              {{ MAX_PER_WIKI }} per language).
            </small>
          </p>

          <p v-if="!busy && (cachedAt || !searchedAll)" class="cited__note cited__cached">
            <small v-if="!searchedAll">From the {{ wikisTotal }} largest Wikipedias.</small>
            <small v-if="cachedAt">Saved results from {{ timeFormat.format(new Date(cachedAt)) }}.</small>
            <CdxButton v-if="!searchedAll" weight="quiet" action="progressive" size="small" @click="searchRemaining">
              Search all {{ allWikisCount }} Wikipedias
            </CdxButton>
            <CdxButton v-if="cachedAt" weight="quiet" action="progressive" size="small" @click="check({ refresh: true })">
              Check again
            </CdxButton>
          </p>
        </template>

        <CdxMessage
          v-if="!busy && wikisFailed"
          type="warning"
          :allow-user-dismiss="false"
          class="cited__message"
        >
          {{ wikisFailed }} of {{ wikisTotal }} Wikipedias couldn't be searched, so some citations may be
          missing. Try checking again in a minute.
        </CdxMessage>
      </CdxTab>

      <CdxTab name="publisher" :label="tabLabel('Publisher', publisherBusy)" :disabled="Boolean(submittedOrcid)">
        <PublisherResults :source="submittedOrcid ? '' : submitted" :active="activeTab === 'publisher'" @busy="publisherBusy = $event" />
      </CdxTab>

      <CdxTab name="author" :label="tabLabel('Author', authorBusy)">
        <AuthorResults :source="submitted" :active="activeTab === 'author'" @busy="authorBusy = $event" />
      </CdxTab>
    </CdxTabs>

    <ShareSummaryDialog v-if="summary" v-model:open="shareOpen" :summary="summary" />
  </PlainWrapper>
</template>

<style scoped>
/* Same 16px stacking as CdxField gives the field above it. */
/* Wider than PlainWrapper's 45rem reading column: the results tables need the room. */
.cited {
  max-width: 72rem;
}

.cited__search {
  display: flex;
}

.cited__search-input {
  flex: 1;
  min-width: 0;
}

/* Joined to the field, like CdxSearchInput's button. */
.cited__search-input :deep(.cdx-text-input__input) {
  border-start-end-radius: 0;
  border-end-end-radius: 0;
}

.cited__search-button {
  border-start-start-radius: 0;
  border-end-start-radius: 0;
  margin-inline-start: -1px;
}

.cited__match {
  margin-top: var(--spacing-100);
}

.cited__tabs {
  margin-top: var(--spacing-150);
}

.cited__status {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-25);
  margin-top: var(--spacing-100);
  color: var(--color-subtle);
}

.cited__message,
.cited__table {
  margin-top: var(--spacing-150);
}

/* Badge, then stats styled like the shareable badge's signals; wraps on narrow screens. */
.cited__summary {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--spacing-50) var(--spacing-100);
  margin-top: var(--spacing-150);
}

/*
 * Smaller pill than the shareable Compact badge: Figure caption text (all four
 * tokens) to match the stats beside it, and the "W" at the stats' small icon size.
 */
.cited__summary :deep(.summary-badge__label) {
  font-family: var(--font-family-base);
  font-size: var(--font-size-small);
  font-weight: var(--font-weight-normal);
  line-height: var(--line-height-small);
}

.cited__summary :deep(.summary-badge--compact .summary-badge__mark) {
  /* CdxIcon's default (medium) size also sets an 18px minimum. */
  min-width: 0;
  min-height: 0;
  width: var(--font-size-medium);
  height: var(--font-size-medium);
}

.cited__summary-stats {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--spacing-50) var(--spacing-100);
  margin: 0;
  padding: 0;
  list-style: none;
}

/* Figure caption text style — all four tokens. */
.cited__summary-stat {
  display: inline-flex;
  align-items: center;
  gap: var(--spacing-25);
  margin: 0;
  font-family: var(--font-family-base);
  font-size: var(--font-size-small);
  font-weight: var(--font-weight-normal);
  line-height: var(--line-height-small);
  color: var(--color-base);
  white-space: nowrap;
}

/* Keep "Share summary" top right: the caption wraps beside it instead of pushing it below. */
.cited__table :deep(.cdx-table__header) {
  flex-wrap: nowrap;
  align-items: flex-start;
}

.cited__table :deep(.cdx-table__header__caption) {
  flex: 1;
  min-width: 0;
}

.cited__table :deep(.cdx-table__header__content) {
  flex-shrink: 0;
}

/* Heading 4 instead of CdxTable's default Heading 3 caption — all four tokens. */
.cited__table :deep(.cdx-table__header__caption) {
  font-family: var(--font-family-base);
  font-size: var(--font-size-large);
  font-weight: var(--font-weight-bold);
  line-height: var(--line-height-large);
}

.cited__pending {
  color: var(--color-subtle);
}

/*
 * Every article title starts in the same column: main rows reserve the toggle's
 * width (button or not), and other-language rows start at the same point.
 */
.cited__article {
  --cited-toggle-size: var(--min-size-interactive-pointer--small, 24px);

  display: flex;
  align-items: center;
  gap: var(--spacing-25);
  min-height: var(--cited-toggle-size);
}

.cited__article--main {
  padding-inline-start: calc(var(--cited-toggle-size) + var(--spacing-25));
}

.cited__article--main:has(.cited__toggle) {
  padding-inline-start: 0;
}

/* Other languages line up with their group's lead title, not indented past it. */
.cited__article--child {
  padding-inline-start: calc(var(--cited-toggle-size) + var(--spacing-25));
}

.cited__toggle {
  flex-shrink: 0;
}

/* Date on the first line, "by name" on the second — the same shape in every row. */
.cited__cited-on {
  display: flex;
  flex-direction: column;
}

/* Names stay whole when they fit; only names longer than the column (e.g. IPv6) break. */
.cited__editor {
  word-break: keep-all;
  overflow-wrap: anywhere;
}

.cited__note {
  margin-top: var(--spacing-50);
  color: var(--color-subtle);
}

.cited__table-actions {
  display: flex;
  align-items: center;
  gap: var(--spacing-50);
}

.cited__filter-note {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--spacing-50);
  margin: var(--spacing-100) 0 0;
  color: var(--color-subtle);
}

/* The note sits right above the table — tighten the table's usual top margin. */
.cited__filter-note + .cited__table {
  margin-top: var(--spacing-50);
}

.cited__cached {
  flex-wrap: wrap;
  display: flex;
  align-items: center;
  gap: var(--spacing-50);
}
</style>

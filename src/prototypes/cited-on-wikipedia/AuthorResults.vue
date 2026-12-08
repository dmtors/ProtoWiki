<script setup lang="ts">
/**
 * Author tab: references by the checked source's author — from any publisher —
 * and the Wikipedia articles that cite them. The author comes from the source's
 * citation details (with an ORCID iD for many scholarly works), from an ORCID
 * iD typed into the search, or from a name the reader types. Searches the
 * largest Wikipedias first, then the rest on request.
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import {
  CdxButton,
  CdxField,
  CdxIcon,
  CdxInfoChip,
  CdxMessage,
  CdxProgressBar,
  CdxSearchInput,
  CdxSelect,
  CdxTable,
  CdxTooltip as vTooltip,
} from '@wikimedia/codex'
import { TableRowIdentifier } from '@wikimedia/codex'
import { cdxIconCollapse, cdxIconExpand } from '@wikimedia/codex-icons'
import type { MenuItemData, TableColumn, TableSort } from '@wikimedia/codex'

import {
  fetchAnnualViews,
  fetchCitedBy,
  fetchCitedByAll,
  fetchReferenceAnchor,
  fetchWikipedias,
  isRateLimited,
  MAJOR_LANGS,
  MAX_RESULTS,
  parseSourceInput,
  setBackground,
  type Citation,
  type CitedByInfo,
  type Wiki,
} from './citations'
import { ARTICLES_PER_WIKI, findAuthorCitations, type AuthorRow, type MatchBasis } from './author'
import { loadCachedResult, saveCachedResult } from './resultsCache'
import {
  orcidAuthor,
  parseOrcid,
  mergeWorks,
  sourceMetadata,
  splitName,
  type AuthorWork,
  type SourceAuthor,
  type SourceMetadata,
} from './sources'
import { useFlags, type FlagReason } from './flags'
import FlagDialog from './FlagDialog.vue'
import RowActions from './RowActions.vue'
import PendingCell from './PendingCell.vue'
import { norm } from './templates'
import { detailsProgress, enrichRows } from './enrich'
import type { CitationSummary } from './summary'
import ShareSummaryDialog from './ShareSummaryDialog.vue'

const props = defineProps<{
  /** The submitted source URL or ORCID iD. */
  source: string
  active: boolean
}>()
/** Whether a search is running — the page marks the tab while it's hidden. */
const emit = defineEmits<{ busy: [busy: boolean] }>()

type Phase = 'idle' | 'identifying' | 'searching' | 'done' | 'error'
const phase = ref<Phase>('idle')
const errorMessage = ref<string | null>(null)
/** Authors of the checked source — the picker's options. */
const authors = ref<SourceAuthor[]>([])
/** Where `authors` came from; `manual` = typed by the reader. */
const authorSource = ref<SourceMetadata['authorSource'] | 'orcid' | 'manual'>(null)
const selectedIndex = ref(0)
const author = computed<SourceAuthor | null>(() => authors.value[selectedIndex.value] ?? null)
/** The selected author's works with DOIs (ORCID holders only). */
const works = ref<AuthorWork[]>([])
/** The source being checked, when it has a DOI — always among the works searched for its authors. */
const sourceWork = ref<AuthorWork | null>(null)
const rows = ref<AuthorRow[]>([])
const truncated = ref(false)
/** Every Wikipedia was searched, not just the largest. */
const searchedAll = ref(false)
const allWikisCount = ref(0)
const wikisTotal = ref(0)
const wikisSearched = ref(0)
const wikisFailed = ref(0)
/** Wikis whose search still errored after retries — offered for another try. */
const failedWikis = ref<Wiki[]>([])
/** When the results on screen were saved, if they came from the cache. */
const cachedAt = ref<number | null>(null)

/** "Search a different name" field. */
const nameFieldOpen = ref(false)
const typedName = ref('')

interface CachedAuthor {
  works: AuthorWork[]
  rows: AuthorRow[]
  truncated: boolean
  searchedAll: boolean
}

let abort: AbortController | null = null
let identifiedFor = ''

const rateLimited = ref(false)
const rateLimitTimer = setInterval(() => (rateLimited.value = props.active && isRateLimited()), 500)
onBeforeUnmount(() => {
  abort?.abort()
  clearInterval(rateLimitTimer)
})

/** Find the source's authors, then search for the first one. */
async function identify(source: string) {
  identifiedFor = source
  abort?.abort()
  abort = new AbortController()
  setBackground(abort.signal, !props.active)
  const { signal } = abort
  authors.value = []
  authorSource.value = null
  sourceWork.value = null
  rows.value = []
  errorMessage.value = null
  nameFieldOpen.value = false
  phase.value = 'identifying'

  try {
    const orcid = parseOrcid(source)
    if (orcid) {
      authors.value = [(await orcidAuthor(orcid)).author]
      authorSource.value = 'orcid'
    } else {
      const parsed = parseSourceInput(source)
      const metadata = await sourceMetadata(source.trim(), parsed?.doi ?? null)
      authors.value = metadata.authors
      authorSource.value = metadata.authorSource
      if (metadata.doi) sourceWork.value = { doi: metadata.doi, title: metadata.title ?? metadata.doi }
    }
    if (signal.aborted) return
    if (!authors.value.length) {
      // Not an error the reader can't get past: they can type the name.
      nameFieldOpen.value = true
      phase.value = 'idle'
      return
    }
    selectedIndex.value = 0
    void search()
  } catch (err) {
    if (signal.aborted) return
    errorMessage.value = err instanceof Error ? err.message : String(err)
    phase.value = 'error'
  }
}

/** Picking another author re-runs the search for them. */
function selectAuthor(index: number) {
  if (index === selectedIndex.value) return
  selectedIndex.value = index
  void search()
}

/** Search for a name the reader typed, in place of the source's authors. */
function searchTypedName() {
  const name = typedName.value.trim()
  if (!splitName(name).last) return
  authors.value = [{ ...splitName(name), name, orcid: null }]
  authorSource.value = 'manual'
  // A typed name may be someone else entirely; don't tie the source's DOI to them.
  sourceWork.value = null
  selectedIndex.value = 0
  nameFieldOpen.value = false
  void search()
}

// v3: rows carry views and the edit that cited them.
const cacheKey = (target: SourceAuthor) =>
  `author:v3:${target.orcid ?? target.name.toLowerCase()}:${sourceWork.value?.doi.toLowerCase() ?? ''}`

async function search(options: { refresh?: boolean } = {}) {
  const target = author.value
  if (!target) return
  abort?.abort()
  abort = new AbortController()
  setBackground(abort.signal, !props.active)
  const { signal } = abort

  rows.value = []
  works.value = []
  truncated.value = false
  searchedAll.value = false
  errorMessage.value = null
  cachedAt.value = null

  const cached = options.refresh ? null : loadCachedResult<CachedAuthor>(cacheKey(target))
  if (cached) {
    works.value = cached.works
    rows.value = cached.rows
    truncated.value = cached.truncated
    searchedAll.value = cached.searchedAll
    cachedAt.value = cached.savedAt
    allWikisCount.value = (await fetchWikipedias()).length
    phase.value = 'done'
    return
  }

  phase.value = 'searching'
  wikisTotal.value = 0
  try {
    // An ORCID iD lets us match the author's works by DOI, not just by name.
    const [found, wikis] = await Promise.all([
      target.orcid ? orcidAuthor(target.orcid).then((a) => a.works).catch(() => []) : Promise.resolve([]),
      fetchWikipedias(),
    ])
    if (signal.aborted) return
    // The checked source first: it's by this author whatever their other works are.
    works.value = mergeWorks(sourceWork.value ? [sourceWork.value] : [], found)
    allWikisCount.value = wikis.length
    await searchWikis(
      target,
      wikis.filter((wiki) => MAJOR_LANGS.includes(wiki.lang)),
      signal,
    )
  } catch (err) {
    if (signal.aborted) return
    errorMessage.value = err instanceof Error ? err.message : String(err)
    phase.value = 'error'
  }
}

/** The long tail: every Wikipedia not searched yet. Adds to the results on screen. */
async function searchRemaining() {
  const target = author.value
  if (!target) return
  abort?.abort()
  abort = new AbortController()
  setBackground(abort.signal, !props.active)
  const wikis = (await fetchWikipedias()).filter((wiki) => !MAJOR_LANGS.includes(wiki.lang))
  cachedAt.value = null
  searchedAll.value = true
  await searchWikis(target, wikis, abort.signal)
}

async function searchWikis(target: SourceAuthor, wikis: Wiki[], signal: AbortSignal) {
  phase.value = 'searching'
  wikisTotal.value = wikis.length
  wikisSearched.value = 0
  wikisFailed.value = 0
  failedWikis.value = []
  try {
    await findAuthorCitations(
      wikis,
      target,
      works.value,
      signal,
      (found) => {
        const room = Math.max(MAX_RESULTS - rows.value.length, 0)
        if (found.length > room) truncated.value = true
        const added = found.slice(0, room)
        if (!added.length) return
        rows.value.push(...added)
      },
      (ok, wiki) => {
        wikisSearched.value++
        if (ok) return
        wikisFailed.value++
        failedWikis.value.push(wiki)
      },
    )
    if (signal.aborted) return
    // Results are complete; views and dates fill in their cells without holding the table back.
    phase.value = 'done'
    await loadDetails(signal)
    if (signal.aborted) return
    // Only complete, error-free searches are kept — a partial one would stick for a day.
    if (!wikisFailed.value && rows.value.every((row) => !row.viewsFailed && !row.citedByFailed)) {
      saveCachedResult<CachedAuthor>(cacheKey(target), {
        works: works.value,
        rows: rows.value,
        truncated: truncated.value,
        searchedAll: searchedAll.value,
      })
    }
  } catch (err) {
    if (signal.aborted) return
    errorMessage.value = err instanceof Error ? err.message : String(err)
    phase.value = 'error'
  }
}

/** Search again just the wikis that failed; their results add to what's on screen. */
async function retryFailed() {
  const wikis = failedWikis.value.slice()
  if (!wikis.length || !author.value) return
  abort?.abort()
  abort = new AbortController()
  setBackground(abort.signal, !props.active)
  cachedAt.value = null
  await searchWikis(author.value!, wikis, abort.signal)
}

// ---------- views, cited-on date, link to the reference ----------

/** The row as the Reference tab's lookups expect it: the reference's link, or its DOI. */
function asCitation(row: AuthorRow): Citation | null {
  const doi = row.reference.doi ?? undefined
  const url = row.reference.url ?? (doi ? `https://doi.org/${doi}` : null)
  if (!url) return null
  return { key: row.key, lang: row.lang, language: row.language, host: row.host, title: row.title, url, doi }
}

/** One views request per article, however many of the author's references it cites. */
const viewsByArticle = new Map<string, Promise<number | null>>()

/** Annual views of the citing article — one request per article, however many references it has. */
function articleViews(row: AuthorRow, signal: AbortSignal): Promise<number | null> {
  const articleKey = `${row.host}:${row.title}`
  if (!viewsByArticle.has(articleKey)) {
    viewsByArticle.set(
      articleKey,
      fetchAnnualViews(row, signal).catch((err) => {
        viewsByArticle.delete(articleKey)
        throw err
      }),
    )
  }
  return viewsByArticle.get(articleKey)!
}

/**
 * The edit that added the reference: found by its link or DOI — or, for a
 * reference with neither (a book, say), by its title.
 */
function referenceCitedBy(row: AuthorRow, signal: AbortSignal): Promise<CitedByInfo | null> {
  const citation = asCitation(row)
  return citation ? fetchCitedBy(citation, signal) : fetchCitedByAll(row.host, row.title, [row.reference.title], signal)
}

/** Views and dates for every row still missing them — most-read articles first, as the table sorts. */
const loadingDetails = ref(false)
async function loadDetails(signal: AbortSignal) {
  loadingDetails.value = true
  try {
    await enrichRows(rows.value, { views: articleViews, citedBy: referenceCitedBy }, signal)
  } finally {
    if (!signal.aborted) loadingDetails.value = false
  }
}
const detailsText = computed(() => detailsProgress(rows.value, 'citations'))
/** While Wikipedia holds requests back, say so — otherwise the counts seem stuck. */
const detailsStatus = computed(() =>
  rateLimited.value
    ? `${detailsText.value.replace(/…$/, '')}. Wikipedia is limiting how fast this page can load, so this is slower for a moment…`
    : detailsText.value,
)

/**
 * Resolve the `cite_note-…` anchor on hover/focus, so the article link usually
 * lands on the reference itself by the time it's clicked.
 */
const anchorRequested = new Set<string>()
function prefetchAnchor(row: AuthorRow) {
  const citation = asCitation(row)
  if (!citation || typeof row.anchor === 'string' || anchorRequested.has(row.key)) return
  anchorRequested.add(row.key)
  fetchReferenceAnchor(citation, new AbortController().signal)
    .then((anchor) => (row.anchor = anchor))
    .catch(() => anchorRequested.delete(row.key))
}

const busy = computed(() => phase.value === 'identifying' || phase.value === 'searching')
watch(busy, (value) => emit('busy', value), { immediate: true })

const statusText = computed(() => {
  if (rateLimited.value) return 'Wikipedia is limiting how fast this page can search. Waiting to continue…'
  if (phase.value === 'identifying') return 'Looking up the author…'
  if (phase.value === 'searching') {
    if (!wikisTotal.value) return 'Loading the list of Wikipedias…'
    return searchedAll.value
      ? `Searched ${wikisSearched.value} of ${wikisTotal.value} more Wikipedias…`
      : `Searched ${wikisSearched.value} of the ${wikisTotal.value} largest Wikipedias…`
  }
  return ''
})

const timeFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })

/** How the author was identified, for the line under their name. */
const sourceNote = computed(() => {
  if (authorSource.value === 'openalex' && author.value?.orcid) return "ORCID iD from this source's record in OpenAlex"
  if (authorSource.value === 'site') return "Name from the publisher's website"
  if (authorSource.value === 'wikipedia') return 'Name from how Wikipedia articles cite this source'
  if (authorSource.value === 'manual') return 'Name you entered'
  return null
})

const authorItems = computed<MenuItemData[]>(() =>
  authors.value.map((a, index) => ({
    value: index,
    label: a.name,
    description: a.orcid ? `ORCID ${a.orcid}` : undefined,
  })),
)

const plural = (count: number, noun: string) => `${noun}${count === 1 ? '' : 's'}`
const referenceCount = computed(() => groups.value.length)
const articleCount = computed(() => new Set(rows.value.map((row) => `${row.lang}:${row.title}`)).size)

// ---------- table ----------

const BASIS: Record<MatchBasis, { label: string; status: 'success' | 'notice' | 'warning'; rank: number; hint: string }> = {
  orcid: { label: 'DOI', status: 'success', rank: 0, hint: "The reference's DOI is one of this author's works." },
  name: { label: 'Same name', status: 'notice', rank: 1, hint: 'The reference credits someone with the same name. It may be a different person.' },
  initials: { label: 'Same initials', status: 'warning', rank: 2, hint: 'The reference credits someone with the same family name and initial. It may be a different person.' },
}

const UNKNOWN_HINT = "Couldn't find the edit that added it: the reference may be built by a template."

const { flags, flag, unflag } = useFlags()
const flagId = (row: AuthorRow) => `author:${author.value?.orcid ?? author.value?.name}:${row.key}`

const columns: TableColumn[] = [
  { id: 'reference', label: 'Reference', allowSort: true },
  { id: 'article', label: 'Wikipedia article', allowSort: true, width: '10rem' },
  { id: 'language', label: 'Language', allowSort: true, width: '7.5rem' },
  { id: 'views', label: 'Annual views', textAlign: 'number', allowSort: true, width: '8rem' },
  { id: 'citedOn', label: 'Cited on', allowSort: true, width: '8.5rem' },
  { id: 'actions', label: '', width: '3rem' },
]

/** Most-read articles first — where the author's work reaches the most readers. */
const sort = ref<TableSort>({ views: 'desc' })
function onSort(next: TableSort) {
  const changed = Object.keys(next).find((column) => next[column] !== sort.value[column])
  sort.value = changed ? { [changed]: next[changed] } : next
}

/**
 * One work, cited in one or more articles. Works and articles are many-to-many,
 * so the table lists each work once and opens it to show where it's cited.
 */
interface WorkGroup {
  key: string
  rows: AuthorRow[]
}

/** The same work is the same DOI — or, without one, the same title. */
const workKey = (row: AuthorRow) => row.reference.doi ?? `title:${norm(row.reference.title)}`

const groups = computed<WorkGroup[]>(() => {
  const byKey = new Map<string, AuthorRow[]>()
  for (const row of rows.value) {
    const key = workKey(row)
    byKey.set(key, [...(byKey.get(key) ?? []), row])
  }
  return [...byKey].map(([key, members]) => ({ key, rows: members }))
})

/** Works currently showing the articles that cite them. */
const expanded = ref(new Set<string>())
function toggleGroup(key: string) {
  const next = new Set(expanded.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  expanded.value = next
}

/** A work's annual views: its articles' views added up, once each. Loading while any is. */
function totalViews(members: AuthorRow[]): number | null | undefined {
  const perArticle = new Map(members.map((row) => [`${row.host}:${row.title}`, row]))
  let total: number | null = null
  for (const row of perArticle.values()) {
    if (row.views === undefined && !row.viewsFailed) return undefined
    if (typeof row.views === 'number') total = (total ?? 0) + row.views
  }
  return total
}

/** The latest time the work was cited — as the Reference tab shows for a topic. */
function latestCitation(members: AuthorRow[]): AuthorRow['citedBy'] {
  if (members.some((row) => row.citedBy === undefined && !row.citedByFailed)) return undefined
  const known = members.map((row) => row.citedBy).filter((cited): cited is NonNullable<typeof cited> => Boolean(cited))
  return known.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))[0] ?? null
}

/** Most-viewed first, unknowns last. */
const byViews = (a: AuthorRow, b: AuthorRow) => (b.views ?? -1) - (a.views ?? -1)

const tableData = computed(() => {
  const items = groups.value.map((group) => {
    const lead = group.rows.length === 1 ? group.rows[0] : [...group.rows].sort(byViews)[0]
    const languages = new Set(group.rows.map((row) => row.language))
    // Name-only matches say so, with how the reference names the author.
    const nameMatch = group.rows.find((row) => row.basis !== 'orcid') ?? null
    const flagged = group.rows.filter((row) => flags.value[flagId(row)]).length
    return {
      [TableRowIdentifier]: `work:${group.key}`,
      kind: group.rows.length === 1 ? ('single' as const) : ('group' as const),
      groupKey: group.key,
      count: group.rows.length,
      reference: lead.reference.title,
      article: group.rows.length === 1 ? lead.title : `${group.rows.length} articles`,
      language: languages.size === 1 ? lead.language : `${languages.size} languages`,
      views: totalViews(group.rows),
      citedOn: latestCitation(group.rows),
      nameMatch,
      basis: nameMatch ? BASIS[nameMatch.basis] : BASIS.orcid,
      flagged,
      row: lead,
      members: group.rows,
      flag: group.rows.length === 1 ? flags.value[flagId(lead)] ?? null : null,
    }
  })

  const [column, order] = Object.entries(sort.value)[0] ?? []
  if (column && order && order !== 'none') {
    const direction = order === 'asc' ? 1 : -1
    // Numbers and dates sort with unknowns last, whichever direction.
    const numeric = (item: (typeof items)[number]) =>
      column === 'views' ? item.views ?? null : column === 'citedOn' && item.citedOn ? Date.parse(item.citedOn.timestamp) : null
    items.sort((a, b) => {
      if (column === 'views' || column === 'citedOn') {
        const [x, y] = [numeric(a), numeric(b)]
        if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1
        return (x - y) * direction
      }
      return String(a[column as 'reference']).localeCompare(String(b[column as 'reference'])) * direction
    })
  }

  // An open work is followed by the articles citing it, most-read first.
  return items.flatMap((item) => {
    if (item.kind !== 'group' || !expanded.value.has(item.groupKey)) return [item]
    const children = [...item.members].sort(byViews).map((row) => ({
      ...item,
      [TableRowIdentifier]: `cite:${row.key}`,
      kind: 'child' as const,
      article: row.title,
      language: row.language,
      views: row.views,
      citedOn: row.citedBy,
      row,
      flag: flags.value[flagId(row)] ?? null,
    }))
    return [item, ...children]
  })
})

const articleHref = (row: AuthorRow) => {
  const base = `https://${row.host}/wiki/${encodeURIComponent(row.title.replace(/ /g, '_'))}`
  return row.anchor ? `${base}#${row.anchor}` : base
}

/** "2025-05-30" — year first, so it reads in sort order. UTC, as page histories are. */
const citedOnDate = (iso: string) => new Date(iso).toISOString().slice(0, 10)
const diffHref = (host: string, revid: number) => `https://${host}/w/index.php?diff=${revid}`
function userHref(host: string, user: string): string {
  // IP editors have no user page — link their contributions instead.
  const isIp = /^[\d.]+$|:/.test(user)
  const page = isIp ? `Special:Contributions/${user}` : `User:${user}`
  return `https://${host}/wiki/${encodeURIComponent(page.replace(/ /g, '_'))}`
}
const referenceHref = (row: AuthorRow) =>
  row.reference.url ?? (row.reference.doi ? `https://doi.org/${row.reference.doi}` : null)

// ---------- share ----------

const shareOpen = ref(false)
/** Annual views of the citing articles, each counted once. */
const allViews = computed(() => {
  const perArticle = new Map(rows.value.map((row) => [`${row.host}:${row.title}`, row.views]))
  return [...perArticle.values()].reduce<number>((sum, views) => sum + (views ?? 0), 0)
})
/** What the Share summary badge reports: citations, their languages, and their articles' views. */
const summary = computed<CitationSummary | null>(() =>
  rows.value.length && author.value
    ? {
        kind: 'author',
        source: author.value.orcid ? `https://orcid.org/${author.value.orcid}` : props.source,
        name: author.value.name,
        citations: rows.value.length,
        languages: new Set(rows.value.map((row) => row.lang)).size,
        visits: allViews.value || null,
      }
    : null,
)

const flaggedCount = computed(() => rows.value.filter((row) => flags.value[flagId(row)]).length)
/** Rows tied to the author by name alone — they may be someone else with the same name. */
const nameOnlyCount = computed(() => rows.value.filter((row) => row.basis !== 'orcid').length)

// ---------- flagging ----------

const reasons: FlagReason[] = [
  {
    value: 'different-person',
    label: 'A different person with the same name',
    description: 'The reference is by someone else who shares this name.',
  },
  { value: 'not-an-author', label: "This person isn't an author of the reference" },
  { value: 'wrong-reference', label: 'Wrong reference or Wikipedia article' },
  { value: 'other', label: 'Something else' },
]

const flagging = ref<AuthorRow | null>(null)
const flagOpen = ref(false)
function startFlag(row: AuthorRow) {
  flagging.value = row
  flagOpen.value = true
}
const flagSubject = computed(() =>
  flagging.value ? `“${flagging.value.reference.title}” by ${flagging.value.citedAs}, on “${flagging.value.title}”` : '',
)

// Every submission starts the search, whichever tab is open.
watch(
  () => [props.active, props.source] as const,
  ([active, source]) => {
    if (source && source !== identifiedFor) void identify(source)
    // A search keeps running while another tab is open, yielding to that tab's requests.
    if (abort) setBackground(abort.signal, !active)
  },
  { immediate: true },
)
</script>

<template>
  <div class="author">
    <div v-if="author" class="author__header">
      <p class="author__eyebrow">Author</p>
      <h3 class="author__name">{{ author.name }}</h3>
      <p class="author__meta">
        <template v-if="author.orcid">
          ORCID iD
          <a :href="`https://orcid.org/${author.orcid}`" target="_blank" rel="noopener">{{ author.orcid }}</a>
          <template v-if="works.length">
            · Searching for {{ works.length }} of their {{ plural(works.length, 'work') }} by DOI, and for their name
          </template>
        </template>
        <template v-else>
          No ORCID iD found — searching for their name<template v-if="works.length"> and this source's DOI</template>
        </template>
        <template v-if="sourceNote"> · {{ sourceNote }}</template>
      </p>

      <CdxField v-if="authors.length > 1" class="author__picker">
        <template #label>Author of this source</template>
        <CdxSelect
          :selected="selectedIndex"
          :menu-items="authorItems"
          :disabled="phase === 'identifying'"
          @update:selected="selectAuthor"
        />
      </CdxField>

      <CdxButton
        v-if="!nameFieldOpen && phase !== 'identifying'"
        weight="quiet"
        action="progressive"
        size="small"
        class="author__other-name"
        @click="nameFieldOpen = true"
      >
        Search a different name
      </CdxButton>
    </div>

    <CdxMessage
      v-if="!author && nameFieldOpen"
      :allow-user-dismiss="false"
      class="author__message"
    >
      Couldn't find an author for this source. Enter their name, or check their ORCID iD in the search above.
    </CdxMessage>

    <CdxField v-if="nameFieldOpen" class="author__name-field">
      <template #label>Author's name</template>
      <CdxSearchInput
        v-model="typedName"
        use-button
        button-label="Search"
        placeholder="e.g. Kenneth Chang"
        @submit-click="searchTypedName"
      />
    </CdxField>

    <div v-if="busy" class="author__status" role="status">
      <CdxProgressBar inline :aria-label="statusText" />
      <small>{{ statusText }}</small>
    </div>

    <CdxMessage v-if="phase === 'error'" type="error" :allow-user-dismiss="false" class="author__message">
      {{ errorMessage }}
    </CdxMessage>

    <CdxMessage
      v-else-if="phase === 'done' && !rows.length"
      :allow-user-dismiss="false"
      class="author__message"
    >
      No references by {{ author?.name }} were found on the
      {{ searchedAll ? `${allWikisCount}` : `${MAJOR_LANGS.length} largest` }} Wikipedias.
      <CdxButton v-if="!searchedAll" weight="quiet" action="progressive" size="small" @click="searchRemaining">
        Search all {{ allWikisCount }} Wikipedias
      </CdxButton>
    </CdxMessage>

    <template v-if="rows.length">
      <CdxMessage v-if="nameOnlyCount" type="warning" :allow-user-dismiss="false" class="author__message">
        <template v-if="nameOnlyCount === rows.length">
          These references are matched by name only<template v-if="works.length">: none cites one of the
          {{ works.length }} works searched by DOI</template>. Some may be by a different person with the same name.
        </template>
        <template v-else>
          {{ nameOnlyCount }} of these references {{ nameOnlyCount === 1 ? 'is' : 'are' }} matched by name only, so
          {{ nameOnlyCount === 1 ? 'it' : 'they' }} may be by a different person with the same name.
        </template>
        Flag any that look wrong.
      </CdxMessage>

      <!-- Views and dates arrive after the search: a moving bar, so it never looks frozen. -->
      <div v-if="loadingDetails && detailsText" class="author__status author__details" role="status">
        <CdxProgressBar inline :aria-label="detailsStatus" />
        <small>{{ detailsStatus }}</small>
      </div>

      <CdxTable
        class="author__table"
        :caption="`${referenceCount} ${plural(referenceCount, 'reference')} by ${author?.name}, cited in ${articleCount} Wikipedia ${plural(articleCount, 'article')}`"
        :columns="columns"
        :data="tableData"
        :sort="sort"
        @update:sort="onSort"
      >
        <template #header>
          <CdxButton action="progressive" weight="primary" :disabled="busy" @click="shareOpen = true">
            Share summary
          </CdxButton>
        </template>

        <template #item-reference="{ row }">
          <!-- An open work's articles leave the work's cell empty; the work is just above. -->
          <template v-if="row.kind !== 'child'">
            <div class="author__work" :class="{ 'author__work--single': row.kind === 'single' }">
              <CdxButton
                v-if="row.kind === 'group'"
                weight="quiet"
                size="small"
                class="author__toggle"
                :aria-expanded="expanded.has(row.groupKey)"
                :aria-label="`${expanded.has(row.groupKey) ? 'Hide' : 'Show'} the ${row.count} articles citing ${row.reference}`"
                @click="toggleGroup(row.groupKey)"
              >
                <CdxIcon :icon="expanded.has(row.groupKey) ? cdxIconCollapse : cdxIconExpand" size="small" />
              </CdxButton>
              <div>
                <a v-if="referenceHref(row.row)" :href="referenceHref(row.row)!" target="_blank" rel="noopener">
                  {{ row.reference }}
                </a>
                <template v-else>{{ row.reference }}</template>
                <div v-if="row.row.reference.publisher || row.row.reference.date" class="author__subtle">
                  {{ [row.row.reference.publisher, row.row.reference.date].filter(Boolean).join(' · ') }}
                </div>
                <!-- Only matches that rest on the name say how they matched: those are the ones to check. -->
                <div v-if="row.nameMatch || row.flagged" class="author__chips">
                  <span v-if="row.nameMatch" class="author__tip">
                    <CdxInfoChip v-tooltip="row.basis.hint" :status="row.basis.status">
                      {{ row.basis.label }}: cited as {{ row.nameMatch.citedAs }}
                    </CdxInfoChip>
                  </span>
                  <CdxInfoChip v-if="row.flagged" status="warning">
                    {{ row.kind === 'group' ? `${row.flagged} flagged` : 'Flagged' }}
                  </CdxInfoChip>
                </div>
              </div>
            </div>
          </template>
          <span v-else />
        </template>

        <template #item-article="{ row }">
          <button
            v-if="row.kind === 'group'"
            type="button"
            class="author__count"
            :aria-expanded="expanded.has(row.groupKey)"
            @click="toggleGroup(row.groupKey)"
          >
            {{ row.article }}
          </button>
          <a
            v-else
            :href="articleHref(row.row)"
            target="_blank"
            rel="noopener"
            @pointerenter="prefetchAnchor(row.row)"
            @focus="prefetchAnchor(row.row)"
          >
            {{ row.article }}
          </a>
        </template>

        <template #item-views="{ row }">
          <PendingCell v-if="row.views === undefined" label="Loading views" />
          <span v-else-if="row.kind !== 'group' && row.row.viewsFailed" class="author__subtle">Couldn't load</span>
          <span v-else-if="row.views === null" class="author__subtle">—</span>
          <template v-else>{{ row.views.toLocaleString('en') }}</template>
        </template>

        <template #item-citedOn="{ row }">
          <PendingCell v-if="row.citedOn === undefined" label="Loading when it was cited" />
          <span v-else-if="row.kind !== 'group' && row.row.citedByFailed" class="author__subtle">Couldn't load</span>
          <!-- Tooltips live in a wrapper of their own: Codex adds the tooltip beside the element. -->
          <span v-else-if="row.citedOn === null" class="author__tip">
            <span v-tooltip="UNKNOWN_HINT" class="author__subtle">Unknown</span>
          </span>
          <!-- "2025-05-30 by Alice": the date links to the edit, the name to the editor. -->
          <span v-else>
            <a :href="diffHref(row.row.host, row.citedOn.revid)" target="_blank" rel="noopener">{{
              citedOnDate(row.citedOn.timestamp)
            }}</a>
            <span class="author__subtle">
              by
              <a :href="userHref(row.row.host, row.citedOn.user)" target="_blank" rel="noopener">{{ row.citedOn.user }}</a>
            </span>
          </span>
        </template>

        <template #item-actions="{ row }">
          <!-- Flags are per article citing the work: open a work to flag one. -->
          <RowActions
            v-if="row.kind !== 'group'"
            :flagged="Boolean(row.flag)"
            :label="`${row.reference}, on ${row.article}`"
            @flag="startFlag(row.row)"
            @unflag="unflag(flagId(row.row))"
          />
        </template>
      </CdxTable>

      <p class="author__note">
        <small>
          From the {{ ARTICLES_PER_WIKI }} best search matches per language{{
            searchedAll ? '' : ` on the ${MAJOR_LANGS.length} largest Wikipedias`
          }}<template v-if="truncated">, stopping at {{ rows.length }} rows</template>.
          <template v-if="flaggedCount">
            You flagged {{ flaggedCount }} {{ plural(flaggedCount, 'row') }}; flags are saved in this browser only.
          </template>
        </small>
      </p>

      <p v-if="!busy && (!searchedAll || cachedAt)" class="author__note author__more">
        <small v-if="cachedAt">Saved results from {{ timeFormat.format(new Date(cachedAt)) }}.</small>
        <CdxButton v-if="!searchedAll" weight="quiet" action="progressive" size="small" @click="searchRemaining">
          Search all {{ allWikisCount }} Wikipedias
        </CdxButton>
        <CdxButton v-if="cachedAt" weight="quiet" action="progressive" size="small" @click="search({ refresh: true })">
          Check again
        </CdxButton>
      </p>
    </template>

    <CdxMessage v-if="!busy && wikisFailed" type="warning" :allow-user-dismiss="false" class="author__message">
      {{ wikisFailed }} of {{ wikisTotal }} Wikipedias didn't answer (Wikipedia was busy), so some references may be missing.
      <CdxButton weight="quiet" action="progressive" size="small" @click="retryFailed">Try them again</CdxButton>
    </CdxMessage>

    <ShareSummaryDialog v-if="summary" v-model:open="shareOpen" :summary="summary" />

    <FlagDialog
      v-model:open="flagOpen"
      :subject="flagSubject"
      :reasons="reasons"
      @submit="(f) => flagging && flag(flagId(flagging), f)"
    />
  </div>
</template>

<style scoped>
.author__header {
  margin-top: var(--spacing-150);
}

/* Label text style — all four tokens. */
.author__eyebrow {
  margin: 0;
  font-family: var(--font-family-base);
  font-size: var(--font-size-small);
  font-weight: var(--font-weight-normal);
  line-height: var(--line-height-small);
  color: var(--color-subtle);
}

/* Heading 3 — all four tokens. */
.author__name {
  margin: 0;
  padding: 0;
  border: 0;
  font-family: var(--font-family-base);
  font-size: var(--font-size-x-large);
  font-weight: var(--font-weight-bold);
  line-height: var(--line-height-x-large);
}

.author__meta {
  margin: var(--spacing-25) 0 0;
  color: var(--color-subtle);
}

.author__picker,
.author__name-field {
  margin-top: var(--spacing-100);
}

.author__other-name {
  margin-top: var(--spacing-50);
}

.author__more {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--spacing-50);
}

.author__status.author__details {
  margin-top: var(--spacing-150);
}

.author__status {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-25);
  margin-top: var(--spacing-100);
  color: var(--color-subtle);
}

.author__message,
.author__table {
  margin-top: var(--spacing-150);
}

/* Heading 4 caption, as on the Reference tab. */
/* Keep "Share summary" top right: the caption wraps beside it instead of pushing it below. */
.author__table :deep(.cdx-table__header) {
  flex-wrap: nowrap;
  align-items: flex-start;
}

.author__table :deep(.cdx-table__header__content) {
  flex-shrink: 0;
}

.author__table :deep(.cdx-table__header__caption) {
  flex: 1;
  min-width: 0;
  font-family: var(--font-family-base);
  font-size: var(--font-size-large);
  font-weight: var(--font-weight-bold);
  line-height: var(--line-height-large);
}

/* Figure caption text style — all four tokens. */
.author__work {
  display: flex;
  align-items: flex-start;
  gap: var(--spacing-25);
}

/* Works cited once line up with the titles of works that open. */
.author__work--single {
  padding-inline-start: calc(var(--min-size-interactive-pointer--small, 24px) + var(--spacing-25));
}

.author__toggle {
  flex-shrink: 0;
}

/* "3 articles" opens the work, like the toggle beside its title. */
.author__count {
  padding: 0;
  border: 0;
  background: none;
  color: var(--color-progressive);
  font: inherit;
  cursor: pointer;
}

.author__count:hover {
  color: var(--color-progressive--hover);
  text-decoration: underline;
}

.author__tip {
  display: inline-block;
}

.author__subtle {
  font-family: var(--font-family-base);
  font-size: var(--font-size-small);
  font-weight: var(--font-weight-normal);
  line-height: var(--line-height-small);
  color: var(--color-subtle);
}

.author__chips {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--spacing-25);
  margin-top: var(--spacing-25);
}

.author__note {
  margin-top: var(--spacing-50);
  color: var(--color-subtle);
}
</style>

<script setup lang="ts">
/**
 * Publisher tab: who published the checked source, and the Wikipedia articles
 * that cite anything from that publisher's domain. Runs as soon as a source is
 * submitted — on the largest Wikipedias, then the rest on request.
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { CdxButton, CdxIcon, CdxInfoChip, CdxMessage, CdxProgressBar, CdxTable, CdxTooltip as vTooltip } from '@wikimedia/codex'
import { TableRowIdentifier } from '@wikimedia/codex'
import type { TableColumn, TableSort } from '@wikimedia/codex'
import { cdxIconArticle, cdxIconChart, cdxIconCollapse, cdxIconExpand, cdxIconLanguage } from '@wikimedia/codex-icons'

import {
  fetchAnnualViews,
  fetchCitedByAll,
  fetchWikipedias,
  isRateLimited,
  MAJOR_LANGS,
  MAX_RESULTS,
  parseSourceInput,
  setBackground,
  type Wiki,
} from './citations'
import { detailsProgress, enrichRows } from './enrich'
import { ARTICLES_PER_WIKI, findPublisherCitations, type PublisherRow } from './publisher'
import type { CitationSummary } from './summary'
import ShareSummaryDialog from './ShareSummaryDialog.vue'
import { loadCachedResult, saveCachedResult } from './resultsCache'
import { publisherDomain, sourceMetadata } from './sources'
import { useFlags, type FlagReason } from './flags'
import FlagDialog from './FlagDialog.vue'
import RowActions from './RowActions.vue'
import PendingCell from './PendingCell.vue'

const props = defineProps<{
  /** The submitted source URL. */
  source: string
  active: boolean
}>()
/** Whether a search is running — the page marks the tab while it's hidden. */
const emit = defineEmits<{ busy: [busy: boolean] }>()

type Phase = 'idle' | 'identifying' | 'searching' | 'done' | 'error'
const phase = ref<Phase>('idle')
const errorMessage = ref<string | null>(null)
const domain = ref<string | null>(null)
const publisherName = ref<string | null>(null)
/** One wiki's answer: its confirmed rows (most-linked first) and its estimated citing articles. */
interface Pool {
  lang: string
  total: number
  rows: PublisherRow[]
}
/** Every wiki that cites the domain, with all its rows — the table shows a share of them. */
const pools = ref<Pool[]>([])

/**
 * Split `seats` rows among the pools: one each first, then the rest in
 * proportion to each wiki's estimated citing articles (largest remainder),
 * never more than a pool has. So the table reflects where the publisher is
 * cited most, whichever wiki happened to answer first.
 */
function allocate(all: Pool[], seats: number): Map<string, number> {
  const share = new Map(all.map((pool) => [pool.lang, 0]))
  let left = seats
  // One row per language first, biggest wikis first if there are more languages than seats.
  for (const pool of [...all].sort((a, b) => b.total - a.total)) {
    if (!left) break
    if (pool.rows.length) {
      share.set(pool.lang, 1)
      left--
    }
  }
  // Then by size; pools that run out hand their seats back for the next round.
  while (left > 0) {
    const open = all.filter((pool) => share.get(pool.lang)! < pool.rows.length)
    if (!open.length) break
    const weight = open.reduce((sum, pool) => sum + Math.max(pool.total, 1), 0)
    const quotas = open.map((pool) => ({ pool, exact: (left * Math.max(pool.total, 1)) / weight }))
    let given = 0
    for (const { pool, exact } of quotas) {
      const add = Math.min(Math.floor(exact), pool.rows.length - share.get(pool.lang)!)
      share.set(pool.lang, share.get(pool.lang)! + add)
      given += add
    }
    if (!given) {
      // Largest remainders take the last few seats.
      for (const { pool } of quotas.sort((a, b) => (b.exact % 1) - (a.exact % 1))) {
        if (given >= left) break
        if (share.get(pool.lang)! < pool.rows.length) {
          share.set(pool.lang, share.get(pool.lang)! + 1)
          given++
        }
      }
      if (!given) break
    }
    left -= given
  }
  return share
}

/** The rows the table shows: each wiki's most-linked articles, in its share. */
const rows = computed<PublisherRow[]>(() => {
  const share = allocate(pools.value, MAX_RESULTS)
  return pools.value.flatMap((pool) => pool.rows.slice(0, share.get(pool.lang) ?? 0))
})
/** Estimated citing articles across the wikis searched (search hit counts). */
const estimatedTotal = computed(() => pools.value.reduce((sum, pool) => sum + pool.total, 0))
const languagesCiting = computed(() => pools.value.length)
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

interface CachedPublisher {
  publisherName: string | null
  /** Only the rows shown — enough to rebuild the same table. */
  pools: Pool[]
  searchedAll: boolean
}

let abort: AbortController | null = null
let checkedFor = ''

const rateLimited = ref(false)
const rateLimitTimer = setInterval(() => (rateLimited.value = props.active && isRateLimited()), 500)
onBeforeUnmount(() => {
  abort?.abort()
  clearInterval(rateLimitTimer)
})

// v3: annual views and the latest citation's date, instead of 60-day views.
const cacheKey = () => `publisher:v3:${domain.value}`

async function run(source: string, options: { refresh?: boolean } = {}) {
  checkedFor = source
  abort?.abort()
  abort = new AbortController()
  setBackground(abort.signal, !props.active)
  const { signal } = abort

  pools.value = []
  searchedAll.value = false
  wikisFailed.value = 0
  errorMessage.value = null
  cachedAt.value = null
  expanded.value = new Set()

  const parsed = parseSourceInput(source)
  domain.value = publisherDomain(source)
  if (!parsed || !domain.value) return
  if (domain.value === 'doi.org' || domain.value === 'dx.doi.org') {
    errorMessage.value = "A doi.org link doesn't name a publisher. Check the article's URL on the publisher's site instead."
    phase.value = 'error'
    return
  }

  const cached = options.refresh ? null : loadCachedResult<CachedPublisher>(cacheKey())
  if (cached) {
    publisherName.value = cached.publisherName
    pools.value = cached.pools ?? []
    searchedAll.value = cached.searchedAll
    cachedAt.value = cached.savedAt
    allWikisCount.value = (await fetchWikipedias()).length
    phase.value = 'done'
    return
  }

  phase.value = 'identifying'
  publisherName.value = null
  try {
    // The name and the list of wikis load together; the name is nice to have —
    // the domain alone drives the search.
    const [metadata, wikis] = await Promise.all([
      sourceMetadata(source.trim(), parsed.doi).catch(() => null),
      fetchWikipedias(),
    ])
    if (signal.aborted) return
    publisherName.value = metadata?.publisher ?? null
    allWikisCount.value = wikis.length
    await search(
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
  abort?.abort()
  abort = new AbortController()
  setBackground(abort.signal, !props.active)
  const { signal } = abort
  const searched = new Set(pools.value.map((pool) => pool.lang))
  const wikis = (await fetchWikipedias()).filter((wiki) => !MAJOR_LANGS.includes(wiki.lang) && !searched.has(wiki.lang))
  cachedAt.value = null
  searchedAll.value = true
  await search(wikis, signal)
}

async function search(wikis: Wiki[], signal: AbortSignal) {
  phase.value = 'searching'
  wikisTotal.value = wikis.length
  wikisSearched.value = 0
  wikisFailed.value = 0
  failedWikis.value = []
  try {
    await findPublisherCitations(
      wikis,
      domain.value!,
      signal,
      (found, total) => {
        pools.value.push({ lang: found[0].lang, total, rows: found })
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
      const shown = new Set(rows.value.map((row) => row.key))
      saveCachedResult<CachedPublisher>(cacheKey(), {
        publisherName: publisherName.value,
        pools: pools.value.map((pool) => ({ ...pool, rows: pool.rows.filter((row) => shown.has(row.key)) })),
        searchedAll: searchedAll.value,
      })
    }
  } catch (err) {
    if (signal.aborted) return
    errorMessage.value = err instanceof Error ? err.message : String(err)
    phase.value = 'error'
  }
}

/** Annual views and the latest citation's date for the rows shown — most-linked articles first. */
const loadingDetails = ref(false)
async function loadDetails(signal: AbortSignal) {
  loadingDetails.value = true
  try {
    await enrichRows(
      [...rows.value].sort((a, b) => b.links.length - a.links.length),
      {
        views: (row, s) => fetchAnnualViews(row, s),
        citedBy: (row, s) => fetchCitedByAll(row.host, row.title, row.links, s),
      },
      signal,
    )
  } finally {
    if (!signal.aborted) loadingDetails.value = false
  }
}
const detailsText = computed(() => detailsProgress(rows.value, 'articles'))
/** While Wikipedia holds requests back, say so — otherwise the counts seem stuck. */
const detailsStatus = computed(() =>
  rateLimited.value
    ? `${detailsText.value.replace(/…$/, '')}. Wikipedia is limiting how fast this page can load, so this is slower for a moment…`
    : detailsText.value,
)

/** Search again just the wikis that failed; their results add to what's on screen. */
async function retryFailed() {
  const wikis = failedWikis.value.slice()
  if (!wikis.length) return
  abort?.abort()
  abort = new AbortController()
  setBackground(abort.signal, !props.active)
  cachedAt.value = null
  await search(wikis, abort.signal)
}

const busy = computed(() => phase.value === 'identifying' || phase.value === 'searching')
watch(busy, (value) => emit('busy', value), { immediate: true })

const statusText = computed(() => {
  if (rateLimited.value) return 'Wikipedia is limiting how fast this page can search. Waiting to continue…'
  if (phase.value === 'identifying') return 'Looking up the publisher…'
  if (phase.value === 'searching') {
    return searchedAll.value
      ? `Searched ${wikisSearched.value} of ${wikisTotal.value} more Wikipedias…`
      : `Searched ${wikisSearched.value} of the ${wikisTotal.value} largest Wikipedias…`
  }
  return ''
})

const displayName = computed(() => publisherName.value ?? domain.value ?? '')

const timeFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })

/** Rough, rounded totals: 360,715 → "360K". */
const roughNumber = new Intl.NumberFormat('en', { notation: 'compact', maximumSignificantDigits: 2 })
const plural = (count: number, noun: string) => `${noun}${count === 1 ? '' : 's'}`

const totalViews = computed(() => rows.value.reduce((sum, row) => sum + (row.views ?? 0), 0))

const stats = computed(() => {
  const list = [
    {
      key: 'articles',
      icon: cdxIconArticle,
      label: `About ${roughNumber.format(estimatedTotal.value)} citing ${plural(estimatedTotal.value, 'article')}`,
    },
    {
      key: 'languages',
      icon: cdxIconLanguage,
      label: `${languagesCiting.value} ${plural(languagesCiting.value, 'language')}`,
    },
  ]
  if (totalViews.value) {
    list.push({ key: 'views', icon: cdxIconChart, label: `${roughNumber.format(totalViews.value)} annual views (shown articles)` })
  }
  return list
})

// ---------- table ----------

const UNKNOWN_HINT = "Couldn't find the edit that added the links: they may be built by a template."

const { flags, flag, unflag } = useFlags()
const flagId = (row: PublisherRow) => `publisher:${domain.value}:${row.key}`

const columns: TableColumn[] = [
  { id: 'article', label: 'Article', allowSort: true },
  { id: 'language', label: 'Language', allowSort: true, width: '8rem' },
  { id: 'references', label: 'References', textAlign: 'number', allowSort: true, width: '8rem' },
  { id: 'views', label: 'Annual views', textAlign: 'number', allowSort: true, width: '8rem' },
  { id: 'citedOn', label: 'Last cited', allowSort: true, width: '8.5rem' },
  { id: 'actions', label: '', width: '3rem' },
]

const sort = ref<TableSort>({ references: 'desc' })
function onSort(next: TableSort) {
  const changed = Object.keys(next).find((column) => next[column] !== sort.value[column])
  sort.value = changed ? { [changed]: next[changed] } : next
}

/** Articles showing their list of links to the publisher. */
const expanded = ref(new Set<string>())
function toggle(key: string) {
  const next = new Set(expanded.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  expanded.value = next
}

const tableData = computed(() => {
  const data = rows.value.map((row) => ({
    [TableRowIdentifier]: row.key,
    article: row.title,
    language: row.language,
    references: row.links.length,
    views: row.views,
    citedOn: row.citedBy,
    row,
    flag: flags.value[flagId(row)] ?? null,
  }))
  const [column, order] = Object.entries(sort.value)[0] ?? []
  if (column && order && order !== 'none') {
    const direction = order === 'asc' ? 1 : -1
    const value = (item: (typeof data)[number]) =>
      column === 'views'
        ? (item.views ?? null)
        : column === 'citedOn'
          ? (item.citedOn ? Date.parse(item.citedOn.timestamp) : null)
          : (item as Record<string, unknown>)[column]
    data.sort((a, b) => {
      const x = value(a) as string | number | null
      const y = value(b) as string | number | null
      if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1
      return (typeof x === 'string' ? x.localeCompare(y as string) : x - (y as number)) * direction
    })
  }
  return data
})

const articleHref = (row: PublisherRow) => `https://${row.host}/wiki/${encodeURIComponent(row.title.replace(/ /g, '_'))}`
/** "nytimes.com/2020/10/26/science/…" — the protocol and "www." add nothing here. */
const shortUrl = (url: string) => url.replace(/^[a-z]+:\/\/(www\.)?/i, '')

const flaggedCount = computed(() => tableData.value.filter((item) => item.flag).length)

/** "2025-05-30" — year first, so it reads in sort order. UTC, as page histories are. */
const citedOnDate = (iso: string) => new Date(iso).toISOString().slice(0, 10)
const diffHref = (host: string, revid: number) => `https://${host}/w/index.php?diff=${revid}`
function userHref(host: string, user: string): string {
  // IP editors have no user page — link their contributions instead.
  const isIp = /^[\d.]+$|:/.test(user)
  const page = isIp ? `Special:Contributions/${user}` : `User:${user}`
  return `https://${host}/wiki/${encodeURIComponent(page.replace(/ /g, '_'))}`
}

// ---------- share ----------

const shareOpen = ref(false)
/** What the Share summary badge reports — the same numbers as the stats above the table. */
const summary = computed<CitationSummary | null>(() =>
  rows.value.length && domain.value
    ? {
        kind: 'publisher',
        source: `https://${domain.value}`,
        name: displayName.value,
        citations: estimatedTotal.value,
        languages: languagesCiting.value,
        visits: totalViews.value || null,
      }
    : null,
)

// ---------- flagging ----------

const reasons: FlagReason[] = [
  {
    value: 'not-cited',
    label: "This article doesn't cite this publisher",
    description: 'The links are in the article, but not as references to this publisher.',
  },
  {
    value: 'different-publisher',
    label: 'A different publisher uses this domain',
    description: 'For example, content hosted or syndicated from another publisher.',
  },
  { value: 'wrong-count', label: 'The number of references is wrong' },
  { value: 'other', label: 'Something else' },
]

const flagging = ref<PublisherRow | null>(null)
const flagOpen = ref(false)
function startFlag(row: PublisherRow) {
  flagging.value = row
  flagOpen.value = true
}
const flagSubject = computed(() =>
  flagging.value ? `“${flagging.value.title}” (${flagging.value.language}) citing ${displayName.value}` : '',
)

// Every submission starts the search, whichever tab is open.
watch(
  () => [props.active, props.source] as const,
  ([active, source]) => {
    if (source && source !== checkedFor) void run(source)
    // A search keeps running while another tab is open, yielding to that tab's requests.
    if (abort) setBackground(abort.signal, !active)
  },
  { immediate: true },
)
</script>

<template>
  <div class="publisher">
    <div v-if="domain && phase !== 'error'" class="publisher__header">
      <p class="publisher__eyebrow">Publisher</p>
      <h3 class="publisher__name">{{ displayName }}</h3>
      <p class="publisher__domain">
        <a :href="`https://${domain}`" target="_blank" rel="noopener">{{ domain }}</a>
        <template v-if="!publisherName && phase !== 'identifying'"> · Couldn't find the publisher's name</template>
      </p>
    </div>

    <div v-if="busy" class="publisher__status" role="status">
      <CdxProgressBar inline :aria-label="statusText" />
      <small>{{ statusText }}</small>
    </div>

    <CdxMessage v-if="phase === 'error'" type="error" :allow-user-dismiss="false" class="publisher__message">
      {{ errorMessage }}
    </CdxMessage>

    <CdxMessage
      v-else-if="phase === 'done' && !rows.length"
      :allow-user-dismiss="false"
      class="publisher__message"
    >
      No articles on the {{ wikisTotal }} largest Wikipedias cite {{ domain }}.
      <CdxButton v-if="!searchedAll" weight="quiet" action="progressive" size="small" @click="searchRemaining">
        Search all {{ allWikisCount }} Wikipedias
      </CdxButton>
    </CdxMessage>

    <template v-if="rows.length">
      <ul class="publisher__stats">
        <li v-for="stat in stats" :key="stat.key" class="publisher__stat">
          <CdxIcon :icon="stat.icon" size="small" />
          {{ stat.label }}
        </li>
      </ul>

      <!-- Views and dates arrive after the search: a moving bar, so it never looks frozen. -->
      <div v-if="loadingDetails && detailsText" class="publisher__status publisher__details" role="status">
        <CdxProgressBar inline :aria-label="detailsStatus" />
        <small>{{ detailsStatus }}</small>
      </div>

      <CdxTable
        class="publisher__table"
        :caption="`Wikipedia articles citing ${displayName}`"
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

        <template #item-article="{ row }">
          <div class="publisher__article">
            <CdxButton
              weight="quiet"
              size="small"
              :aria-expanded="expanded.has(row.row.key)"
              :aria-label="`${expanded.has(row.row.key) ? 'Hide' : 'Show'} references to ${displayName}`"
              @click="toggle(row.row.key)"
            >
              <CdxIcon :icon="expanded.has(row.row.key) ? cdxIconCollapse : cdxIconExpand" size="small" />
            </CdxButton>
            <a :href="articleHref(row.row)" target="_blank" rel="noopener">{{ row.article }}</a>
            <CdxInfoChip v-if="row.flag" status="warning" :title="row.flag.reasonLabel">Flagged</CdxInfoChip>
          </div>
          <ul v-if="expanded.has(row.row.key)" class="publisher__links">
            <li v-for="url in row.row.links" :key="url">
              <a :href="url" target="_blank" rel="noopener" :title="url">{{ shortUrl(url) }}</a>
            </li>
          </ul>
        </template>

        <template #item-views="{ row }">
          <PendingCell v-if="row.views === undefined" label="Loading views" />
          <span v-else-if="row.row.viewsFailed" class="publisher__pending">Couldn't load</span>
          <span v-else-if="row.views === null" class="publisher__pending">—</span>
          <template v-else>{{ row.views.toLocaleString('en') }}</template>
        </template>

        <template #item-citedOn="{ row }">
          <PendingCell v-if="row.citedOn === undefined" label="Loading when it was cited" />
          <span v-else-if="row.row.citedByFailed" class="publisher__pending">Couldn't load</span>
          <!-- Tooltips live in a wrapper of their own: Codex adds the tooltip beside the element. -->
          <span v-else-if="row.citedOn === null" class="publisher__tip">
            <span v-tooltip="UNKNOWN_HINT" class="publisher__pending">Unknown</span>
          </span>
          <!-- "2025-05-30 by Alice": the date links to the edit, the name to the editor. -->
          <span v-else>
            <a :href="diffHref(row.row.host, row.citedOn.revid)" target="_blank" rel="noopener">{{
              citedOnDate(row.citedOn.timestamp)
            }}</a>
            <span class="publisher__pending">
              by
              <a :href="userHref(row.row.host, row.citedOn.user)" target="_blank" rel="noopener">{{ row.citedOn.user }}</a>
            </span>
          </span>
        </template>

        <template #item-actions="{ row }">
          <RowActions
            :flagged="Boolean(row.flag)"
            :label="row.article"
            @flag="startFlag(row.row)"
            @unflag="unflag(flagId(row.row))"
          />
        </template>
      </CdxTable>

      <p class="publisher__note">
        <small>
          {{ rows.length }} of the most-linked articles that cite {{ domain }}{{ searchedAll ? '' : `, from the ${MAJOR_LANGS.length} largest Wikipedias` }}.
          Each language's share of the table follows how many of its articles cite {{ domain }} (at most
          {{ ARTICLES_PER_WIKI }} per language). Citing-article totals are estimates from Wikipedia search. “Last cited” is the edit that added the
          newest of the article's links to {{ domain }}.
          <template v-if="flaggedCount">
            You flagged {{ flaggedCount }} {{ plural(flaggedCount, 'row') }}; flags are saved in this browser only.
          </template>
        </small>
      </p>

      <p v-if="!busy && (!searchedAll || cachedAt)" class="publisher__note publisher__more">
        <small v-if="cachedAt">Saved results from {{ timeFormat.format(new Date(cachedAt)) }}.</small>
        <CdxButton v-if="!searchedAll" weight="quiet" action="progressive" size="small" @click="searchRemaining">
          Search all {{ allWikisCount }} Wikipedias
        </CdxButton>
        <CdxButton v-if="cachedAt" weight="quiet" action="progressive" size="small" @click="run(source, { refresh: true })">
          Check again
        </CdxButton>
      </p>
    </template>

    <CdxMessage v-if="!busy && wikisFailed" type="warning" :allow-user-dismiss="false" class="publisher__message">
      {{ wikisFailed }} of {{ wikisTotal }} Wikipedias didn't answer (Wikipedia was busy), so some articles may be missing.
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
/* Keep "Share summary" top right: the caption wraps beside it instead of pushing it below. */
.publisher__table :deep(.cdx-table__header) {
  flex-wrap: nowrap;
  align-items: flex-start;
}

.publisher__table :deep(.cdx-table__header__caption) {
  flex: 1;
  min-width: 0;
}

.publisher__table :deep(.cdx-table__header__content) {
  flex-shrink: 0;
}

.publisher__tip {
  display: inline-block;
}

.publisher__header {
  margin-top: var(--spacing-150);
}

/* Label text style — all four tokens. */
.publisher__eyebrow {
  margin: 0;
  font-family: var(--font-family-base);
  font-size: var(--font-size-small);
  font-weight: var(--font-weight-normal);
  line-height: var(--line-height-small);
  color: var(--color-subtle);
}

/* Heading 3 — all four tokens. */
.publisher__name {
  margin: 0;
  padding: 0;
  border: 0;
  font-family: var(--font-family-base);
  font-size: var(--font-size-x-large);
  font-weight: var(--font-weight-bold);
  line-height: var(--line-height-x-large);
}

.publisher__domain {
  margin: var(--spacing-25) 0 0;
  color: var(--color-subtle);
}

.publisher__status.publisher__details {
  margin-top: var(--spacing-150);
}

.publisher__status {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-25);
  margin-top: var(--spacing-100);
  color: var(--color-subtle);
}

.publisher__message,
.publisher__table {
  margin-top: var(--spacing-150);
}

.publisher__stats {
  display: flex;
  flex-wrap: wrap;
  gap: var(--spacing-50) var(--spacing-100);
  margin: var(--spacing-100) 0 0;
  padding: 0;
  list-style: none;
}

/* Figure caption text style — all four tokens. */
.publisher__stat {
  display: inline-flex;
  align-items: center;
  gap: var(--spacing-25);
  margin: 0;
  font-family: var(--font-family-base);
  font-size: var(--font-size-small);
  font-weight: var(--font-weight-normal);
  line-height: var(--line-height-small);
  white-space: nowrap;
}

/* Heading 4 caption, as on the Reference tab. */
.publisher__table :deep(.cdx-table__header__caption) {
  font-family: var(--font-family-base);
  font-size: var(--font-size-large);
  font-weight: var(--font-weight-bold);
  line-height: var(--line-height-large);
}

.publisher__article {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--spacing-25);
}

/* Links line up under the title, past the toggle. */
.publisher__links {
  margin: var(--spacing-25) 0 0;
  padding-inline-start: calc(var(--min-size-interactive-pointer--small, 24px) + var(--spacing-25));
  list-style: none;
  font-size: var(--font-size-small);
  line-height: var(--line-height-small);
}

.publisher__links li {
  margin: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.publisher__pending,
.publisher__note {
  color: var(--color-subtle);
}

.publisher__note {
  margin-top: var(--spacing-50);
}

.publisher__more {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--spacing-50);
}
</style>

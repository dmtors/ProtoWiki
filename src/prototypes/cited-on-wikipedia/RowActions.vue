<script setup lang="ts">
/** Per-row overflow menu: flag a row as incorrect, or take the flag back. */
import { computed, ref } from 'vue'
import { CdxIcon, CdxMenuButton } from '@wikimedia/codex'
import type { MenuItemData } from '@wikimedia/codex'
import { cdxIconEllipsis, cdxIconFlag, cdxIconUndo } from '@wikimedia/codex-icons'

const props = defineProps<{
  flagged: boolean
  /** Names the row for screen readers, e.g. the article title. */
  label: string
}>()
const emit = defineEmits<{ flag: []; unflag: [] }>()

const items = computed<MenuItemData[]>(() =>
  props.flagged
    ? [{ value: 'unflag', label: 'Remove flag', icon: cdxIconUndo }]
    : [{ value: 'flag', label: 'Flag as incorrect…', icon: cdxIconFlag }],
)

/** Always reset, so picking the same action twice still fires. */
const selected = ref<string | null>(null)

function onSelect(value: string | null) {
  selected.value = null
  if (value === 'flag') emit('flag')
  if (value === 'unflag') emit('unflag')
}
</script>

<template>
  <CdxMenuButton
    :selected="selected"
    :menu-items="items"
    :aria-label="`Actions for ${label}`"
    weight="quiet"
    @update:selected="onSelect"
  >
    <CdxIcon :icon="cdxIconEllipsis" />
  </CdxMenuButton>
</template>

<script setup lang="ts">
/**
 * Per-row flag button, always visible so readers notice it: flag a row as
 * incorrect (opens the flag dialog), or press again to take the flag back.
 */
import { computed } from 'vue'
import { CdxIcon, CdxToggleButton, CdxTooltip as vTooltip } from '@wikimedia/codex'
import { cdxIconFlag } from '@wikimedia/codex-icons'

const props = defineProps<{
  flagged: boolean
  /** Names the row for screen readers, e.g. the article title. */
  label: string
}>()
const emit = defineEmits<{ flag: []; unflag: [] }>()

const tip = computed(() => (props.flagged ? 'Remove your flag' : 'Flag as incorrect'))

function onToggle(pressed: boolean) {
  if (pressed) emit('flag')
  else emit('unflag')
}
</script>

<template>
  <!-- Its own wrapper: Codex's tooltip adds an element beside the button, which
       must not land among the table cell's other content. -->
  <span class="row-actions">
    <CdxToggleButton
      v-tooltip="tip"
      :model-value="flagged"
      :aria-label="`${tip}: ${label}`"
      quiet
      @update:model-value="onToggle"
    >
      <CdxIcon :icon="cdxIconFlag" />
    </CdxToggleButton>
  </span>
</template>

<style scoped>
.row-actions {
  display: inline-block;
}
</style>

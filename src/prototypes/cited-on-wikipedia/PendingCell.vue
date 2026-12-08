<script setup lang="ts">
/**
 * A table cell's value that is still on its way: a spinner, so it reads as
 * work in progress rather than a frozen "Loading…". Screen readers hear the label.
 */
import { CdxProgressIndicator } from '@wikimedia/codex'

withDefaults(defineProps<{ label?: string }>(), { label: 'Loading' })
</script>

<template>
  <span class="pending-cell">
    <CdxProgressIndicator :show-label="false">{{ label }}</CdxProgressIndicator>
  </span>
</template>

<style scoped>
.pending-cell {
  display: inline-flex;
  align-items: center;
  /* One line of body text tall, so rows don't jump when the value arrives. */
  min-height: var(--line-height-medium, 22px);
}

/* Small, like an icon in the text: Codex's spinner is 32px by default. */
.pending-cell :deep(.cdx-progress-indicator__indicator) {
  width: var(--size-icon-small, 16px);
  height: var(--size-icon-small, 16px);
}
</style>

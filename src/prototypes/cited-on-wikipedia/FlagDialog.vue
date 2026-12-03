<script setup lang="ts">
/**
 * "Flag as incorrect" — pick what's wrong with a row, optionally say more.
 * The parent decides what each tab's reasons are.
 */
import { ref, watch } from 'vue'
import { CdxDialog, CdxField, CdxRadio, CdxTextArea } from '@wikimedia/codex'
import type { Flag, FlagReason } from './flags'

const props = defineProps<{
  /** What's being flagged, e.g. "“Mount Sharp” citing The New York Times". */
  subject: string
  reasons: FlagReason[]
}>()
const open = defineModel<boolean>('open', { required: true })
const emit = defineEmits<{ submit: [flag: Flag] }>()

const reason = ref<string | null>(null)
const details = ref('')

// Start fresh each time it opens.
watch(open, (isOpen) => {
  if (!isOpen) return
  reason.value = null
  details.value = ''
})

function submit() {
  const picked = props.reasons.find((r) => r.value === reason.value)
  if (!picked) return
  emit('submit', { reason: picked.value, reasonLabel: picked.label, details: details.value.trim(), flaggedAt: Date.now() })
  open.value = false
}
</script>

<template>
  <CdxDialog
    v-model:open="open"
    title="Flag as incorrect"
    :subtitle="subject"
    use-close-button
    :primary-action="{ label: 'Flag', actionType: 'progressive', disabled: !reason }"
    :default-action="{ label: 'Cancel' }"
    @primary="submit"
    @default="open = false"
  >
    <CdxField is-fieldset>
      <template #label>What's wrong?</template>
      <CdxRadio
        v-for="option in reasons"
        :key="option.value"
        v-model="reason"
        name="flag-reason"
        :input-value="option.value"
      >
        {{ option.label }}
        <template v-if="option.description" #description>{{ option.description }}</template>
      </CdxRadio>
    </CdxField>

    <CdxField :optional="true">
      <template #label>Details</template>
      <CdxTextArea v-model="details" placeholder="Anything that would help someone check this" />
    </CdxField>
  </CdxDialog>
</template>

/**
 * Rows a reader has flagged as wrong. There's no backend in this prototype, so
 * flags live in this browser's storage — enough to try the flow.
 */
import { ref } from 'vue'

export interface Flag {
  reason: string
  /** The reason's label at the time, so the chip can say why without the reason list. */
  reasonLabel: string
  details: string
  flaggedAt: number
}

export interface FlagReason {
  value: string
  label: string
  description?: string
}

const STORAGE_KEY = 'cited-on-wikipedia:flags'

function load(): Record<string, Flag> {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}')
  } catch {
    return {}
  }
}

/** Shared by every tab, keyed by row ID. */
const flags = ref<Record<string, Flag>>(load())

function save() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(flags.value))
  } catch {
    // Private mode / storage full — flags still hold for this visit.
  }
}

export function useFlags() {
  return {
    flags,
    flag(id: string, flag: Flag) {
      flags.value = { ...flags.value, [id]: flag }
      save()
    },
    unflag(id: string) {
      const { [id]: _removed, ...rest } = flags.value
      flags.value = rest
      save()
    },
  }
}

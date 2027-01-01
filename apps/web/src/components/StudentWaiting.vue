<script setup lang="ts">
/**
 * What a student sees once joined: who they are in as, the session's
 * collection, and, in a polite live region so it is read out when it
 * changes, that they are waiting or that the session has ended. While a Q&A
 * slot is on screen (`inSlot`, F18b) the student is not waiting for anything,
 * so the waiting sentence goes and the rest stays.
 */
defineProps<{
  name: string
  title: string
  ended: boolean
  /** Why live updates stopped for good, if they did. */
  liveUpdatesError?: string
  /** A Q&A slot is on screen: the join page shows the Q&A panel under this. */
  inSlot?: boolean
}>();
</script>

<template>
  <h1 class="text-h4 text-break mb-2" tabindex="-1">You’re in as {{ name }}</h1>
  <p class="text-body-1 text-break mb-6">{{ title }}</p>
  <div v-if="!inSlot || ended" id="student-status" role="status" aria-live="polite" aria-atomic="true">
    <p v-if="ended" class="text-h6">
      <v-icon icon="mdi-stop-circle-outline" class="me-1" aria-hidden="true"></v-icon>This session has ended. Thank you for taking part.
    </p>
    <p v-else class="text-h6">
      <v-icon icon="mdi-timer-sand" class="me-1" aria-hidden="true"></v-icon>Please wait for your instructor to start.
    </p>
  </div>
  <v-alert v-if="!ended && liveUpdatesError" id="student-live-updates-stopped" type="error" class="mt-6">
    Live updates have stopped. {{ liveUpdatesError }}
  </v-alert>
</template>

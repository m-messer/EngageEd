<script setup lang="ts">
/**
 * The editor's live preview of question text, rendered by the RichText a
 * student sees, so the author checks maths and code before saving.
 *
 * It follows the source once the author pauses typing, not on every
 * keystroke, and shows nothing for a blank field. It is a named group, but
 * neither a tab stop nor a live region: the field being typed in already
 * speaks, and the author can read the preview when they choose.
 */
import { computed, onBeforeUnmount, ref, watch } from "vue";
import RichText from "@/components/RichText.vue";

const props = withDefaults(defineProps<{
  source: string
  /** The group's accessible name, such as "Preview of option 2". */
  label: string
  /** Inline Markdown only, as a choice's option renders. */
  inline?: boolean
}>(), { inline: false });

/** How long the source must stay unchanged before the preview follows it. */
const PAUSE_MS = 300;

/** The source as of the author's last pause. */
const shown = ref(props.source);
const hasText = computed(() => shown.value.trim() !== "");

let pending: ReturnType<typeof setTimeout> | undefined;

watch(() => props.source, (source) => {
  clearTimeout(pending);
  pending = setTimeout(() => {
    shown.value = source;
  }, PAUSE_MS);
});

onBeforeUnmount(() => clearTimeout(pending));
</script>

<template>
  <div v-if="hasText" class="mt-1">
    <!-- The group is named by its label, so the caption is for sighted authors only. -->
    <div class="text-caption mb-1" aria-hidden="true">Preview</div>
    <v-sheet role="group" :aria-label="props.label" border rounded class="pa-3 text-break">
      <RichText :source="shown" :inline="props.inline" />
    </v-sheet>
  </div>
</template>

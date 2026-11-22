<script setup lang="ts">
/**
 * The options of a multiple-choice question: one row per option with its
 * text, a live preview of that text as students will see it, whether it is
 * correct and a remove button, then "Add option".
 * Rendered inside the editor shell's form, so its fields' rules (the shared
 * `mcqOptionTextSchema`) take part in the shell's validation.
 *
 * Adding an option moves focus to its text field; removing one moves focus
 * to the option that took its place, or the new last one, and says which
 * option was removed in a status region.
 */
import RichTextPreview from "@/components/RichTextPreview.vue";
import {zodRule} from "@/validators/zodRule";
import {normalisedLength} from "@/validators/QuestionValidator";
import {MCQ_MAX_OPTIONS, MCQ_MIN_OPTIONS, MCQ_OPTION_MAX_LENGTH, mcqOptionTextSchema} from "@engageed/shared";
import {computed, nextTick, ref} from "vue";
import {type McqDraft, type McqDraftOption, newMcqOption} from "./draft";

const props = defineProps<{
  idPrefix: string
  readonly?: boolean
}>();

const draft = defineModel<McqDraft>({ required: true });

const textRules = [zodRule(mcqOptionTextSchema)];

/** Announced politely after an option is removed. */
const announcement = ref("");

const atMin = computed(() => draft.value.options.length <= MCQ_MIN_OPTIONS);
const atMax = computed(() => draft.value.options.length >= MCQ_MAX_OPTIONS);

const hintId = computed(() => `${props.idPrefix}-options-hint`);
const limitsId = computed(() => `${props.idPrefix}-options-limits`);

const limitsText = computed(() => {
  const range = `A multiple-choice question has ${MCQ_MIN_OPTIONS} to ${MCQ_MAX_OPTIONS} options.`;
  if (atMax.value) {
    return `${range} This one has the maximum, so no more can be added.`;
  }
  if (atMin.value) {
    return `${range} This one has the minimum, so none can be removed.`;
  }
  return range;
});

function textId(option: McqDraftOption) {
  return `${props.idPrefix}-option-${option.key}-text`;
}

function correctId(option: McqDraftOption) {
  return `${props.idPrefix}-option-${option.key}-correct`;
}

async function focusText(option: McqDraftOption | undefined) {
  if (!option) {
    return;
  }
  await nextTick();
  document.getElementById(textId(option))?.focus();
}

function addOption() {
  if (atMax.value || props.readonly) {
    return;
  }
  const option = newMcqOption();
  draft.value.options.push(option);
  announcement.value = "";
  void focusText(option);
}

function removeOption(index: number) {
  if (atMin.value || props.readonly) {
    return;
  }
  draft.value.options.splice(index, 1);
  announcement.value = `Option ${index + 1} removed. ${draft.value.options.length} options left.`;
  const options = draft.value.options;
  void focusText(options[Math.min(index, options.length - 1)]);
}
</script>

<template>
  <fieldset class="mcq-options border-0" :aria-describedby="hintId">
    <legend class="text-subtitle-1 font-weight-medium mb-1">Options</legend>
    <p :id="hintId" class="text-body-2 mb-3">
      Tick every correct option. No option has to be correct: leave them all unticked to ask a poll.
    </p>

    <v-switch
      :id="`${idPrefix}-allow-multiple`"
      v-model="draft.allowMultiple"
      label="Students can choose more than one option"
      :readonly="readonly"
      color="primary"
      inset
      hide-details
      class="mb-3"
    ></v-switch>

    <!-- role="list": Safari drops list semantics from a list with list-style: none. -->
    <ol class="list-unstyled d-flex flex-column ga-3" role="list">
      <li v-for="(option, index) in draft.options" :key="option.key" class="option-row">
        <v-sheet border rounded class="pa-3">
          <v-textarea
            :id="textId(option)"
            v-model="option.text"
            :label="`Option ${index + 1}`"
            :rules="textRules"
            :counter="MCQ_OPTION_MAX_LENGTH"
            :counter-value="normalisedLength"
            :readonly="readonly"
            rows="1"
            auto-grow
            required
          ></v-textarea>
          <RichTextPreview :source="option.text" :label="`Preview of option ${index + 1}`" inline></RichTextPreview>
          <div class="d-flex flex-wrap align-center ga-2">
            <v-checkbox
              :id="correctId(option)"
              v-model="option.correct"
              :label="`Option ${index + 1} is correct`"
              :readonly="readonly"
              density="comfortable"
              hide-details
              class="flex-0-0"
            ></v-checkbox>
            <v-spacer></v-spacer>
            <v-btn
              :id="`${idPrefix}-option-${option.key}-remove`"
              variant="text"
              prepend-icon="mdi-close"
              :aria-label="`Remove option ${index + 1}`"
              :aria-describedby="atMin ? limitsId : undefined"
              :disabled="atMin || readonly"
              @click="removeOption(index)"
            >Remove</v-btn>
          </div>
        </v-sheet>
      </li>
    </ol>

    <p :id="limitsId" class="text-body-2 mt-3 mb-2">{{ limitsText }}</p>
    <v-btn
      :id="`${idPrefix}-add-option`"
      variant="outlined"
      prepend-icon="mdi-plus"
      :aria-describedby="atMax ? limitsId : undefined"
      :disabled="atMax || readonly"
      @click="addOption"
    >Add option</v-btn>

    <div :id="`${idPrefix}-options-status`" class="d-sr-only" role="status" aria-live="polite">{{ announcement }}</div>
  </fieldset>
</template>

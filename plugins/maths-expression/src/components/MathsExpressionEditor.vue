<script setup lang="ts">
/**
 * The accepted answers of a maths expression question, each typed in the
 * maths input and named "Accepted answer N", with a remove button, then "Add
 * accepted answer", then how many answer groups the results show at first.
 * Rendered inside the editor shell's form: "Groups to show" carries the
 * shared `maxGroupsSchema` as its rule. The maths inputs are not form fields,
 * so an empty or repeated accepted answer is caught when the shell parses the
 * whole question with the shared input schema, and an answer the checker
 * cannot read by the API when it saves.
 *
 * Adding an answer moves focus to its input; removing one moves focus to the
 * answer that took its place, or the new last one, and says which answer was
 * removed in a status region.
 */
import {maxGroupsSchema} from "@engageed/plugin-sdk/maths";
import {MAX_ANSWER_GROUPS} from "@engageed/plugin-sdk";
import {MATHS_EXPRESSION_MAX_ACCEPTED_ANSWERS, MATHS_EXPRESSION_MIN_ACCEPTED_ANSWERS} from "../schemas.js";
import {computed, nextTick, ref} from "vue";
import {type MathsExpressionDraft, type MathsExpressionDraftAnswer, newAcceptedAnswer} from "../draft.js";
import {useHostKit} from "../hostKit.js";

const props = defineProps<{
  idPrefix: string
  readonly?: boolean
}>();

const draft = defineModel<MathsExpressionDraft>({ required: true });

const kit = useHostKit();
const {MathInput} = kit.components;

const maxGroupsRule = kit.zodRule(maxGroupsSchema);
/** The field holds text; the rule checks the number it stands for, and an empty field as no number at all. */
const groupsRules = [(value: unknown) => maxGroupsRule(value === "" || value === null || value === undefined ? undefined : Number(value))];

/** Announced politely after an answer is removed. */
const announcement = ref("");

const atMin = computed(() => draft.value.acceptedAnswers.length <= MATHS_EXPRESSION_MIN_ACCEPTED_ANSWERS);
const atMax = computed(() => draft.value.acceptedAnswers.length >= MATHS_EXPRESSION_MAX_ACCEPTED_ANSWERS);

const hintId = computed(() => `${props.idPrefix}-accepted-hint`);
const limitsId = computed(() => `${props.idPrefix}-accepted-limits`);

const limitsText = computed(() => {
  const range = `A maths expression question has ${MATHS_EXPRESSION_MIN_ACCEPTED_ANSWERS} to ${MATHS_EXPRESSION_MAX_ACCEPTED_ANSWERS} accepted answers.`;
  if (atMax.value) {
    return `${range} This one has the maximum, so no more can be added.`;
  }
  if (atMin.value) {
    return `${range} This one has the minimum, so none can be removed.`;
  }
  return range;
});

function rowId(answer: MathsExpressionDraftAnswer) {
  return `${props.idPrefix}-accepted-${answer.key}`;
}

async function focusAnswer(answer: MathsExpressionDraftAnswer | undefined) {
  if (!answer) {
    return;
  }
  await nextTick();
  document.getElementById(rowId(answer))?.querySelector<HTMLElement>("math-field")?.focus();
}

function addAnswer() {
  if (atMax.value || props.readonly) {
    return;
  }
  const answer = newAcceptedAnswer();
  draft.value.acceptedAnswers.push(answer);
  announcement.value = "";
  void focusAnswer(answer);
}

function removeAnswer(index: number) {
  if (atMin.value || props.readonly) {
    return;
  }
  const answers = draft.value.acceptedAnswers;
  answers.splice(index, 1);
  announcement.value = `Accepted answer ${index + 1} removed. ${answers.length} left.`;
  void focusAnswer(answers[Math.min(index, answers.length - 1)]);
}
</script>

<template>
  <div>
    <fieldset class="border-0" :aria-describedby="hintId">
      <legend class="text-subtitle-1 font-weight-medium mb-1">Accepted answers</legend>
      <p :id="hintId" class="text-body-2 mb-3">
        A student’s answer is correct when the checker finds it equivalent to any accepted answer.
      </p>

      <!-- role="list": Safari drops list semantics from a list with list-style: none. -->
      <ol class="list-unstyled d-flex flex-column ga-3" role="list">
        <li v-for="(answer, index) in draft.acceptedAnswers" :id="rowId(answer)" :key="answer.key">
          <v-sheet border rounded class="pa-3">
            <p :id="`${rowId(answer)}-label`" class="text-body-1 mb-2">Accepted answer {{ index + 1 }}</p>
            <MathInput
              v-model="answer.latex"
              :labelledby="`${rowId(answer)}-label`"
              :readonly="readonly"
            ></MathInput>
            <div class="d-flex justify-end mt-2">
              <v-btn
                :id="`${rowId(answer)}-remove`"
                variant="text"
                prepend-icon="mdi-close"
                :aria-label="`Remove accepted answer ${index + 1}`"
                :aria-describedby="atMin ? limitsId : undefined"
                :disabled="atMin || readonly"
                @click="removeAnswer(index)"
              >Remove</v-btn>
            </div>
          </v-sheet>
        </li>
      </ol>

      <p :id="limitsId" class="text-body-2 mt-3 mb-2">{{ limitsText }}</p>
      <v-btn
        :id="`${idPrefix}-add-accepted`"
        variant="outlined"
        prepend-icon="mdi-plus"
        :aria-describedby="atMax ? limitsId : undefined"
        :disabled="atMax || readonly"
        @click="addAnswer"
      >Add accepted answer</v-btn>

      <div :id="`${idPrefix}-accepted-status`" class="d-sr-only" role="status" aria-live="polite">{{ announcement }}</div>
    </fieldset>

    <v-text-field
      :id="`${idPrefix}-max-groups`"
      v-model="draft.maxGroups"
      class="mt-6"
      label="Groups to show"
      type="number"
      min="1"
      :max="MAX_ANSWER_GROUPS"
      step="1"
      :hint="`How many answer groups the results show at first, from 1 to ${MAX_ANSWER_GROUPS}. You can change it live in the results.`"
      persistent-hint
      :rules="groupsRules"
      :readonly="readonly"
      max-width="20rem"
    ></v-text-field>
  </div>
</template>

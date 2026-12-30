<script setup lang="ts">
/**
 * The accepted answers of a short answer question, each in a text field named
 * "Accepted answer N" with a remove button, then "Add accepted answer", the
 * switches "Case matters" and "Ignore accents", and how many answer groups
 * the results show at first. With no accepted answer the question is a poll.
 * Each field carries the plugin's own schema as its rule, and "Groups to
 * show" the shared `maxGroupsSchema`.
 *
 * Adding an answer moves focus to its field; removing one moves focus to the
 * answer that took its place, or the new last one, or "Add accepted answer"
 * when none is left, and says which answer was
 * removed in a status region.
 */
import { MAX_ANSWER_GROUPS } from "@engageed/plugin-sdk";
import { maxGroupsSchema } from "@engageed/plugin-sdk/maths";
import { computed, nextTick, ref } from "vue";
import { newAcceptedAnswer, type ShortAnswerDraft, type ShortAnswerDraftAnswer } from "../draft.js";
import { useHostKit } from "../hostKit.js";
import { SHORT_ANSWER_MAX_ACCEPTED_ANSWERS, SHORT_ANSWER_MAX_LENGTH, shortAnswerAcceptedAnswerSchema } from "../schemas.js";

const props = defineProps<{
  idPrefix: string
  readonly?: boolean
}>();

const draft = defineModel<ShortAnswerDraft>({ required: true });

const kit = useHostKit();

const acceptedRule = kit.zodRule(shortAnswerAcceptedAnswerSchema);
const maxGroupsRule = kit.zodRule(maxGroupsSchema);
/** The field holds text; the rule checks the number it stands for, and an empty field as no number at all. */
const groupsRules = [(value: unknown) => maxGroupsRule(value === "" || value === null || value === undefined ? undefined : Number(value))];

/** Announced politely after an answer is removed. */
const announcement = ref("");

const isPoll = computed(() => draft.value.acceptedAnswers.length === 0);
const atMax = computed(() => draft.value.acceptedAnswers.length >= SHORT_ANSWER_MAX_ACCEPTED_ANSWERS);

const limitsId = computed(() => `${props.idPrefix}-accepted-limits`);

const limitsText = computed(() => {
  if (atMax.value) {
    return `A short answer question has up to ${SHORT_ANSWER_MAX_ACCEPTED_ANSWERS} accepted answers. This one has the maximum, so no more can be added.`;
  }
  if (isPoll.value) {
    return "With no accepted answer this question is a poll: every answer is counted and none is marked correct.";
  }
  return `A short answer question has up to ${SHORT_ANSWER_MAX_ACCEPTED_ANSWERS} accepted answers. With none, every answer is counted and none is marked correct.`;
});

function fieldId(answer: ShortAnswerDraftAnswer) {
  return `${props.idPrefix}-accepted-${answer.key}`;
}

async function focusAnswer(answer: ShortAnswerDraftAnswer | undefined) {
  if (!answer) {
    return;
  }
  await nextTick();
  document.getElementById(fieldId(answer))?.focus();
}

/** The last answer's own field is gone, so focus goes to the control that adds one. */
async function focusAddButton() {
  await nextTick();
  document.getElementById(`${props.idPrefix}-add-accepted`)?.focus();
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
  if (props.readonly) {
    return;
  }
  const answers = draft.value.acceptedAnswers;
  answers.splice(index, 1);
  announcement.value = `Accepted answer ${index + 1} removed. ${answers.length} left.`;
  if (answers.length === 0) {
    void focusAddButton();
    return;
  }
  void focusAnswer(answers[Math.min(index, answers.length - 1)]);
}
</script>

<template>
  <div>
    <fieldset class="border-0" :aria-describedby="limitsId">
      <legend class="text-subtitle-1 font-weight-medium mb-1">Accepted answers</legend>

      <!-- role="list": Safari drops list semantics from a list with list-style: none. -->
      <ol v-if="!isPoll" class="list-unstyled d-flex flex-column ga-3" role="list">
        <li v-for="(answer, index) in draft.acceptedAnswers" :key="answer.key" class="d-flex align-start ga-2">
          <v-text-field
            :id="fieldId(answer)"
            v-model="answer.text"
            :label="`Accepted answer ${index + 1}`"
            :rules="[acceptedRule]"
            :counter="SHORT_ANSWER_MAX_LENGTH"
            :readonly="readonly"
            variant="outlined"
            density="comfortable"
          ></v-text-field>
          <v-btn
            :id="`${fieldId(answer)}-remove`"
            variant="text"
            icon="mdi-close"
            :aria-label="`Remove accepted answer ${index + 1}`"
            :disabled="readonly"
            @click="removeAnswer(index)"
          ></v-btn>
        </li>
      </ol>

      <p :id="limitsId" class="text-body-2 mt-3 mb-2">{{ limitsText }}</p>
      <v-btn
        :id="`${idPrefix}-add-accepted`"
        variant="outlined"
        prepend-icon="mdi-plus"
        :disabled="atMax || readonly"
        @click="addAnswer"
      >Add accepted answer</v-btn>

      <div :id="`${idPrefix}-accepted-status`" class="d-sr-only" role="status" aria-live="polite">{{ announcement }}</div>
    </fieldset>

    <!-- Read-only, not disabled: Vuetify fades a disabled input's hint below AA contrast, and sets no attribute for a read-only one. -->
    <v-switch
      v-model="draft.caseSensitive"
      class="mt-4"
      label="Case matters"
      hint="Off: Paris and paris are the same answer."
      persistent-hint
      color="primary"
      :readonly="readonly"
      :aria-readonly="readonly ? 'true' : undefined"
    ></v-switch>
    <v-switch
      v-model="draft.ignoreAccents"
      class="mt-2"
      label="Ignore accents"
      hint="On: resume matches résumé."
      persistent-hint
      color="primary"
      :readonly="readonly"
      :aria-readonly="readonly ? 'true' : undefined"
    ></v-switch>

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

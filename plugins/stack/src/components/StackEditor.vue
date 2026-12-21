<script setup lang="ts">
/**
 * The teacher answer of a STACK question, typed in the maths input and named
 * "Teacher answer", the answer test as radio buttons named "Answer test",
 * each by its label rather than STACK's own name, and how many answer groups
 * the results show at first. Rendered inside the editor shell's form:
 * "Groups to show" carries the shared `maxGroupsSchema` as its rule. The
 * maths input is not a form field, so an empty teacher answer is caught when
 * the shell parses the whole question with the shared input schema, and one
 * STACK cannot read by the API when it saves.
 */
import {maxGroupsSchema} from "@engageed/plugin-sdk/maths";
import {MAX_ANSWER_GROUPS} from "@engageed/plugin-sdk";
import {ANSWER_TEST_OPTIONS} from "../answerTests.js";
import type {StackDraft} from "../draft.js";
import {useHostKit} from "../hostKit.js";

defineProps<{
  idPrefix: string
  readonly?: boolean
}>();

const draft = defineModel<StackDraft>({ required: true });

const kit = useHostKit();
const {MathInput} = kit.components;

const maxGroupsRule = kit.zodRule(maxGroupsSchema);
/** The field holds text; the rule checks the number it stands for, and an empty field as no number at all. */
const groupsRules = [(value: unknown) => maxGroupsRule(value === "" || value === null || value === undefined ? undefined : Number(value))];
</script>

<template>
  <div>
    <p :id="`${idPrefix}-teacher-label`" class="text-subtitle-1 font-weight-medium mb-1">Teacher answer</p>
    <p class="text-body-2 mb-3">
      A student’s answer is correct when it passes the answer test against the teacher answer.
    </p>
    <MathInput
      v-model="draft.teacherAnswer"
      :labelledby="`${idPrefix}-teacher-label`"
      :readonly="readonly"
    ></MathInput>

    <v-radio-group
      :id="`${idPrefix}-answer-test`"
      v-model="draft.answerTest"
      class="mt-6"
      label="Answer test"
      :readonly="readonly"
      hide-details
    >
      <div v-for="option in ANSWER_TEST_OPTIONS" :key="option.value" class="mb-2">
        <v-radio
          :id="`${idPrefix}-answer-test-${option.value}`"
          :value="option.value"
          :label="option.label"
          :aria-describedby="`${idPrefix}-answer-test-${option.value}-description`"
        ></v-radio>
        <!-- ps-10 lines the description up with the radio's label, past its 40px control. -->
        <p :id="`${idPrefix}-answer-test-${option.value}-description`" class="text-body-2 text-medium-emphasis ps-10">{{ option.description }}</p>
      </div>
    </v-radio-group>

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

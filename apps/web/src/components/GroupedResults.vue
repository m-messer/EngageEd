<script setup lang="ts">
/**
 * The results of a question type with grouped answers (ADR-013), for its
 * instructor: a row per group of equivalent answers, largest first, with its
 * maths, its count and percentage as text beside a bar named by the maths and
 * then the count, as a choice type's results do. Correct groups say so in text, never by
 * colour alone. The groups beyond the number to show fold into Other with
 * the answers in no group; the answers still being checked, and those that
 * could not be checked, are counted in text. The number to show starts at
 * the question's own and the instructor changes it here, live: it is not
 * stored and makes no request.
 *
 * The projector (ADR-017) passes `showCorrect: false` before the answer is
 * revealed, and then nothing marks a group correct and no group that no
 * student gave shows: the worker seeds the accepted answers as groups before
 * anyone gives them, so drawing one would give the answer away. Every such
 * group is left out, correct or not, so which are missing says nothing
 * either; they count nothing, so Other and the percentages are as before. It
 * also passes a `groupLimit`, and then at most that many groups show, never
 * more than the question's own, with no field to change it.
 */
import { LazyMathsLatex } from "@/components/LazyMathsLatex";
import { MAX_ANSWER_GROUPS } from "@engageed/shared";
import type { GroupedSummary } from "@engageed/plugin-sdk/maths";
import { computed, ref, watch } from "vue";

const props = withDefaults(defineProps<{
  results: GroupedSummary
  /** How many groups to show at first: the question's maxGroups. */
  maxGroups: number
  idPrefix: string
  /** Whether the correct groups say so; absent, they do. */
  showCorrect?: boolean
  /** At most how many groups to show, with no field to change it; absent, the instructor chooses. */
  groupLimit?: number
}>(), { showCorrect: true, groupLimit: undefined });

/** The instructor's choice, as the field holds it; it outlives new results. */
const groupsToShow = ref<number | string>(props.maxGroups);
watch(() => props.maxGroups, (maxGroups) => {
  groupsToShow.value = maxGroups;
});

/** A whole number from 1 to the cap of groups; anything else, a cleared field included, is 1. */
function wholeChoice(choice: number | string): number {
  const number = Math.trunc(Number(choice));
  if (!Number.isFinite(number) || number < 1) {
    return 1;
  }
  return Math.min(number, MAX_ANSWER_GROUPS);
}

/** The groups that may show: before reveal, only those some student gave. */
const visibleGroups = computed(() => (props.showCorrect ? props.results.groups : props.results.groups.filter((group) => group.count > 0)));
const groupCount = computed(() => visibleGroups.value.length);
/** How many groups may show: the projector's limit within the question's own, or the instructor's choice. */
const groupsAllowed = computed(() => {
  if (props.groupLimit !== undefined) {
    return Math.min(wholeChoice(props.groupLimit), wholeChoice(props.maxGroups));
  }
  return wholeChoice(groupsToShow.value);
});
const shownCount = computed(() => Math.min(groupsAllowed.value, groupCount.value));

/** Puts a value the field cannot show back in range when the instructor leaves it. */
function settleChoice() {
  groupsToShow.value = Math.max(1, Math.min(wholeChoice(groupsToShow.value), groupCount.value));
}

const total = computed(() => {
  const { groups, otherCount, checkingCount, uncheckedCount } = props.results;
  return groups.reduce((sum, group) => sum + group.count, 0) + otherCount + checkingCount + uncheckedCount;
});

function percentOf(count: number): number {
  return total.value > 0 ? Math.round((count / total.value) * 100) : 0;
}

const shownGroups = computed(() => visibleGroups.value.slice(0, shownCount.value).map((group) => ({ ...group, percent: percentOf(group.count) })));

const otherCount = computed(() => {
  const folded = visibleGroups.value.slice(shownCount.value).reduce((sum, group) => sum + group.count, 0);
  return folded + props.results.otherCount;
});
</script>

<template>
  <p v-if="total === 0" class="text-body-1">No answers yet.</p>
  <div v-else class="d-flex flex-column ga-4">
    <v-text-field
      v-if="groupLimit === undefined"
      v-model="groupsToShow"
      label="Groups to show"
      type="number"
      min="1"
      :max="Math.max(groupCount, 1)"
      step="1"
      density="comfortable"
      hide-details
      max-width="12rem"
      @change="settleChoice"
    ></v-text-field>
    <!-- role="list": Safari drops list semantics from a list with list-style: none. -->
    <ul class="list-unstyled d-flex flex-column ga-4" role="list">
      <li v-for="(group, index) in shownGroups" :key="group.id">
        <!-- The hidden commas keep the parts apart when read out: Vue drops the spaces between tags. -->
        <div class="d-flex flex-wrap align-center gc-2 mb-1">
          <LazyMathsLatex :id="`${idPrefix}-group-${index}`" :latex="group.latex" class="text-body-1 text-break"></LazyMathsLatex>
          <v-chip v-if="showCorrect && group.correct" size="small" variant="outlined" label class="font-weight-bold">
            <span class="d-sr-only">, </span><v-icon icon="mdi-check-circle" start aria-hidden="true"></v-icon>Correct
          </v-chip>
          <span :id="`${idPrefix}-group-${index}-count`" class="text-body-1 font-weight-bold ms-auto"><span class="d-sr-only">, </span>{{ group.count }} ({{ group.percent }}%)</span>
        </div>
        <v-progress-linear
          :model-value="group.percent"
          :aria-labelledby="`${idPrefix}-group-${index} ${idPrefix}-group-${index}-count`"
          color="primary"
          height="12"
          rounded
        ></v-progress-linear>
      </li>
      <li>
        <div class="d-flex flex-wrap align-center gc-2 mb-1">
          <span :id="`${idPrefix}-other`" class="text-body-1">Other</span>
          <span :id="`${idPrefix}-other-count`" class="text-body-1 font-weight-bold ms-auto"><span class="d-sr-only">, </span>{{ otherCount }} ({{ percentOf(otherCount) }}%)</span>
        </div>
        <v-progress-linear
          :model-value="percentOf(otherCount)"
          :aria-labelledby="`${idPrefix}-other ${idPrefix}-other-count`"
          color="primary"
          height="12"
          rounded
        ></v-progress-linear>
      </li>
    </ul>
    <p class="text-body-1">
      Checking: <span class="font-weight-bold">{{ results.checkingCount }}</span><span class="d-sr-only">,</span>
      <span class="ms-4">Could not check: <span class="font-weight-bold">{{ results.uncheckedCount }}</span></span>
    </p>
  </div>
</template>

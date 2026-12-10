<script setup lang="ts" generic="AnswerType extends string">
/**
 * A student's answer as LaTeX to a question type whose answer is maths: the
 * maths input, named by the prompt the shell shows above it. It sends the
 * answer under the type its question type gives it, and shows an answer
 * already sent read-only once the question is closed.
 *
 * Below the input a polite live region says how the checker reads the answer
 * (ADR-014), asked for a moment after the LaTeX last changed and once for an
 * answer restored from the server. `update:blocked` tells the shell that Send
 * answer must wait: while a reading of the LaTeX on screen is still to come,
 * or when it says the answer is unreadable.
 */
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { previewAnswer } from "@/api/participants";
import { LazyMathsLatex } from "@/components/LazyMathsLatex";
import MathInput from "@/components/MathInput.vue";

const props = defineProps<{
  /** The answer's type discriminator, which the question type supplies. */
  answerType: AnswerType
  /** The question answered; without it no preview is asked for. */
  questionId?: string
  idPrefix: string
  disabled?: boolean
}>();

const emit = defineEmits<{ "update:blocked": [blocked: boolean] }>();

const answer = defineModel<{ type: AnswerType, latex: string }>({ required: true });

const PREVIEW_DELAY_MILLISECONDS = 600;

type Preview
  = { status: "idle" }
    | { status: "pending" }
    | { status: "read", latex: string }
    | { status: "unreadable", reason: string }
    | { status: "unchecked" };

const preview = ref<Preview>({ status: "idle" });
const previewId = computed(() => `${props.idPrefix}-preview`);
const blocked = computed(() => preview.value.status === "pending" || preview.value.status === "unreadable");

let timer: ReturnType<typeof setTimeout> | undefined;
let controller: AbortController | undefined;
// Counts the LaTeX states seen, so a reply for an older one is ignored.
let generation = 0;

function stop() {
  clearTimeout(timer);
  controller?.abort();
  controller = undefined;
  generation += 1;
}

async function ask(latex: string, forGeneration: number) {
  const abortController = new AbortController();
  controller = abortController;
  try {
    const reading = await previewAnswer(props.questionId!, latex, abortController.signal);
    if (forGeneration === generation) {
      preview.value = reading;
    }
  } catch {
    // An abort is the next change's doing. Anything else (the question has
    // closed, the student is not joined) is not a reason to stop them sending.
    if (forGeneration === generation) {
      preview.value = { status: "unchecked" };
    }
  }
}

function schedule(latex: string) {
  stop();
  if (!props.questionId || props.disabled || latex.trim() === "") {
    preview.value = { status: "idle" };
    return;
  }
  preview.value = { status: "pending" };
  const forGeneration = generation;
  timer = setTimeout(() => void ask(latex, forGeneration), PREVIEW_DELAY_MILLISECONDS);
}

watch(() => [answer.value.latex, props.disabled] as const, ([latex]) => schedule(latex), { immediate: true });
watch(blocked, (value) => emit("update:blocked", value), { immediate: true });
onBeforeUnmount(stop);

function update(latex: string) {
  answer.value = { type: props.answerType, latex };
}
</script>

<template>
  <MathInput
    :model-value="answer.latex"
    :labelledby="`${props.idPrefix}-prompt`"
    :readonly="disabled"
    @update:model-value="update"
  ></MathInput>
  <div aria-live="polite" class="mt-2 text-body-1">
    <p v-if="preview.status === 'pending'" :id="previewId" class="mb-0">Checking how we read your answer…</p>
    <template v-else-if="preview.status === 'read'">
      <p class="mb-1">We read your answer as</p>
      <!-- A long reading scrolls in its own box, as a display equation does, so it never widens a 360px page. -->
      <div class="rich-text-scroll" role="group" tabindex="0" aria-label="How we read your answer">
        <LazyMathsLatex :latex="preview.latex"></LazyMathsLatex>
      </div>
    </template>
    <p v-else-if="preview.status === 'unreadable'" :id="previewId" class="d-flex align-start ga-2 mb-0">
      <v-icon icon="mdi-alert-circle-outline" class="flex-0-0" aria-hidden="true"></v-icon>
      <span>{{ preview.reason }}</span>
    </p>
    <p v-else-if="preview.status === 'unchecked'" class="d-flex align-start ga-2 mb-0">
      <v-icon icon="mdi-information-outline" class="flex-0-0" aria-hidden="true"></v-icon>
      <span>We couldn't check how we read your answer. You can still send it.</span>
    </p>
  </div>
</template>

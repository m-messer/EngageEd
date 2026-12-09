<script setup lang="ts">
/**
 * One LaTeX expression, rendered with KaTeX (ADR-005): what a student or an
 * instructor entered with the maths input. It is maths, never Markdown, and
 * renderLatex has already sanitised it under the same KaTeX options as
 * question text. With RichText, the only component that sets HTML from a
 * string. The formula gains a spoken label when Speech Rule Engine has loaded.
 */
import { computed, onMounted, useTemplateRef, watch } from "vue";
import "katex/dist/katex.min.css";
import { renderLatex } from "@/content/renderMarkdown";
import { speakMathml } from "@/content/speech";

const props = withDefaults(defineProps<{
  latex: string
  /** Display maths, on its own line, rather than inline. */
  display?: boolean
}>(), { display: false });

const root = useTemplateRef<HTMLElement>("root");
const html = computed(() => renderLatex(props.latex, { display: props.display }));

/** Bumped on every render, so speech that arrives after the maths has changed is dropped. */
let renderCount = 0;

/** Maths alone would be read as "1 2" for one half, so the MathML gets its spoken English as a label. */
async function labelFormula(math: Element, render: number) {
  const speech = await speakMathml(new XMLSerializer().serializeToString(math));
  if (!speech || render !== renderCount || !math.isConnected) {
    return;
  }
  math.setAttribute("aria-label", speech);
}

function labelFormulas() {
  renderCount += 1;
  for (const math of root.value?.querySelectorAll(".katex-mathml math") ?? []) {
    void labelFormula(math, renderCount);
  }
}

onMounted(labelFormulas);
watch(html, labelFormulas, { flush: "post" });
</script>

<template>
  <component :is="display ? 'div' : 'span'" ref="root" v-html="html" />
</template>

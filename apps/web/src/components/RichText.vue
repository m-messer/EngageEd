<script setup lang="ts">
/**
 * Question text, rendered (ADR-005): Markdown with KaTeX maths, and fenced
 * code that shows plain at once and gains Shiki's colours when the
 * highlighter has loaded. Each formula gains a spoken label when Speech Rule
 * Engine has loaded. The only component that sets HTML from a string;
 * renderMarkdown has already sanitised it. Never use it for text a student
 * typed.
 */
import { computed, onMounted, useTemplateRef, watch } from "vue";
import "katex/dist/katex.min.css";
import { highlightCode } from "@/content/highlighter";
import { renderMarkdown } from "@/content/renderMarkdown";
import { speakMathml } from "@/content/speech";

const props = withDefaults(defineProps<{
  source: string
  /** Inline Markdown only, for a label such as a choice's option. */
  inline?: boolean
  /** The element to render into: a div, or a span when inline. */
  tag?: string
}>(), { inline: false, tag: undefined });

const root = useTemplateRef<HTMLElement>("root");
const html = computed(() => renderMarkdown(props.source, { inline: props.inline }));
const element = computed(() => props.tag ?? (props.inline ? "span" : "div"));

/** Bumped on every render, so a highlight or speech that loads after the text has changed is dropped. */
let renderCount = 0;

async function highlightBlock(code: Element, language: string, render: number) {
  const highlighted = await highlightCode(code.textContent ?? "", language).catch(() => null);
  const plain = code.parentElement;
  if (!highlighted || render !== renderCount || !plain?.isConnected) {
    return;
  }
  const template = document.createElement("template");
  template.innerHTML = highlighted;
  const block = template.content.firstElementChild;
  if (!block) {
    return;
  }
  // The scroll box around the block is the tab stop, with a role and a name; Shiki's own would have neither.
  block.removeAttribute("tabindex");
  plain.replaceWith(block);
}

function highlightBlocks(render: number) {
  for (const code of root.value?.querySelectorAll("pre > code[class*='language-']") ?? []) {
    const languageClass = [...code.classList].find((name) => name.startsWith("language-"));
    if (languageClass) {
      void highlightBlock(code, languageClass.slice("language-".length), render);
    }
  }
}

/**
 * A control named by maths alone would otherwise be named "1 2" for one
 * half, or not at all, so the MathML gets its spoken English as a label.
 */
async function labelFormula(math: Element, render: number) {
  const speech = await speakMathml(new XMLSerializer().serializeToString(math));
  if (!speech || render !== renderCount || !math.isConnected) {
    return;
  }
  math.setAttribute("aria-label", speech);
  // A display formula's scroll box has a name of its own, which would stand
  // in for the formula wherever the prompt names something, such as the
  // answer group; so the box's name carries the speech too.
  const box = math.closest(".katex-display")?.closest(".rich-text-scroll");
  if (box) {
    box.setAttribute("aria-label", `Equation: ${speech}`);
  }
}

function labelFormulas(render: number) {
  for (const math of root.value?.querySelectorAll(".katex-mathml math") ?? []) {
    void labelFormula(math, render);
  }
}

function enhance() {
  renderCount += 1;
  highlightBlocks(renderCount);
  labelFormulas(renderCount);
}

onMounted(enhance);
watch(html, enhance, { flush: "post" });
</script>

<template>
  <component :is="element" ref="root" class="rich-text" v-html="html" />
</template>

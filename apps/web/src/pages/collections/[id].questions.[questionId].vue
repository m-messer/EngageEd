<script setup lang="ts">
/** Edit one question of a collection. */
import QuestionEditor from "@/components/questions/QuestionEditor.vue";
import {computed} from "vue";
import {useRoute} from "vue-router";

definePage({ meta: { requiresAuth: true, title: "Edit question" } });

const route = useRoute("/collections/[id].questions.[questionId]");

const collectionId = computed(() => route.params.id);
const questionId = computed(() => route.params.questionId);
</script>

<template>
  <QuestionEditor :collection-id="collectionId" :question-id="questionId" />
</template>

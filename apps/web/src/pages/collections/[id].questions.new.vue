<script setup lang="ts">
/** Add a question to a collection. The `type` query picks the question type. */
import QuestionEditor from "@/components/questions/QuestionEditor.vue";
import {computed} from "vue";
import {useRoute} from "vue-router";

definePage({ meta: { requiresAuth: true, title: "New question" } });

const route = useRoute("/collections/[id].questions.new");

const collectionId = computed(() => route.params.id);
const type = computed(() => (typeof route.query.type === "string" ? route.query.type : undefined));
</script>

<template>
  <QuestionEditor :collection-id="collectionId" :type="type" />
</template>

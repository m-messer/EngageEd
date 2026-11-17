<script setup lang="ts">
import {getCollection} from "@/api/collections";
import {errorMessage as toErrorMessage, errorStatus} from "@/api/client";
import InstructorLayout from "@/components/InstructorLayout.vue";
import {DEFAULT_RETURN_TO as INSTRUCTOR_HOME_PATH} from "@engageed/shared";
import type {Collection} from "@engageed/shared";
import {ref, watch} from "vue";
import {useRoute} from "vue-router";

definePage({ meta: { requiresAuth: true } });

const NOT_FOUND_MESSAGE = "Collection not found.";

const route = useRoute("/collections/[id]");

const collection = ref<Collection | null>(null);
const loading = ref(true);
const notFound = ref(false);
const loadError = ref("");

function currentId(): string {
  return route.params.id;
}

async function load() {
  loading.value = true;
  notFound.value = false;
  loadError.value = "";
  collection.value = null;
  try {
    collection.value = await getCollection(currentId());
  } catch (error) {
    if (errorStatus(error) === 404) {
      notFound.value = true;
    } else {
      loadError.value = toErrorMessage(error);
    }
  } finally {
    loading.value = false;
  }
}

watch(() => currentId(), load, { immediate: true });
</script>

<template>
  <InstructorLayout>
    <router-link id="back-home" :to="INSTRUCTOR_HOME_PATH" class="back-link d-inline-flex align-center mb-4 text-body-1">
      <v-icon icon="mdi-arrow-left" size="small" class="me-1" aria-hidden="true"></v-icon>Back to your collections
    </router-link>

    <div v-if="loading" id="collection-loading" role="status">
      <p class="text-body-1">Loading the collection…</p>
      <v-progress-linear indeterminate aria-hidden="true"></v-progress-linear>
    </div>

    <div v-else-if="notFound" id="collection-not-found">
      <h1 class="text-h4 mb-4">{{ NOT_FOUND_MESSAGE }}</h1>
      <p class="text-body-1">
        It may have been deleted, or the link may be wrong.
        <router-link :to="INSTRUCTOR_HOME_PATH">Go to your collections</router-link>.
      </p>
    </div>

    <div v-else-if="loadError" id="collection-load-error">
      <h1 class="text-h4 mb-4">Collection</h1>
      <v-alert type="error" class="mb-4">{{ loadError }}</v-alert>
      <v-btn id="collection-retry" variant="outlined" @click="load">Try again</v-btn>
    </div>

    <template v-else-if="collection">
      <h1 id="collection-title" class="collection-title text-h4 mb-4">{{ collection.title }}</h1>
      <!-- F5 replaces this region with the question list and editor. -->
      <section id="collection-questions" aria-labelledby="questions-heading">
        <h2 id="questions-heading" class="text-h5 mb-2">Questions</h2>
        <p class="text-body-1 text-medium-emphasis">Questions in this collection will appear here.</p>
      </section>
    </template>
  </InstructorLayout>
</template>

<style scoped>
.collection-title {
  overflow-wrap: anywhere;
}

.back-link {
  color: inherit;
  min-height: 24px;
}

.back-link:focus-visible {
  outline: 2px solid currentColor;
  outline-offset: 2px;
}
</style>

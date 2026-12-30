<script setup lang="ts">
/**
 * "Add a question". With one registered question type it links straight to
 * that type's editor; with several it opens a menu of the types. It never
 * names a type itself: the types come from the registry, bundled ones by
 * their descriptors before their parts have loaded; picking one starts
 * loading its part, which the editor then waits for. Opening the menu
 * reads the installed list again (ADR-016), so a type installed while the
 * page is open is offered with no reload: the collection page has no socket
 * to hear of an install.
 */
import {loadQuestionTypes, offeredQuestionTypes, refreshInstalledPlugins} from "@/question-types";
import {newQuestionPath} from "@/router/questionPaths";
import {computed} from "vue";

const props = defineProps<{
  collectionId: string
  size?: "default" | "large"
  disabled?: boolean
  /** The id of text explaining why the button is disabled. */
  describedBy?: string
}>();

const types = computed(() => offeredQuestionTypes());
const only = computed(() => (types.value.length === 1 ? types.value[0] : undefined));

function onMenuToggled(open: boolean) {
  if (open) {
    void refreshInstalledPlugins();
  }
}
</script>

<template>
  <v-btn
    v-if="only || disabled"
    id="add-question-btn"
    color="primary"
    :size="size ?? 'default'"
    prepend-icon="mdi-plus"
    :to="disabled || !only ? undefined : newQuestionPath(props.collectionId, only.type)"
    :disabled="disabled"
    :aria-describedby="describedBy"
  >Add a question</v-btn>
  <v-menu v-else @update:model-value="onMenuToggled">
    <template #activator="{ props: activator }">
      <v-btn
        id="add-question-btn"
        v-bind="activator"
        color="primary"
        :size="size ?? 'default'"
        prepend-icon="mdi-plus"
        append-icon="mdi-menu-down"
      >Add a question</v-btn>
    </template>
    <v-list id="add-question-menu" aria-label="Question types">
      <!-- Vuetify gives a list of links role list and each link role link; a list may only hold list items, so each link sits in one. -->
      <div v-for="type in types" :key="type.type" role="listitem">
        <v-list-item
          :id="`add-question-${type.type}`"
          :to="newQuestionPath(props.collectionId, type.type)"
          :title="type.label"
          @click="loadQuestionTypes([type.type])"
        ></v-list-item>
      </div>
    </v-list>
  </v-menu>
</template>

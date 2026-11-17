<script setup lang="ts">
/**
 * A modal form with one field, the collection title, used to create and to
 * rename a collection. The parent passes `action`, which sends the request:
 * when it resolves the dialog closes, and when it rejects the server's
 * message is shown in the form and the dialog stays open.
 *
 * Focus moves to the field when the dialog opens. Where it goes when the
 * dialog closes is the parent's decision (it knows whether the opener still
 * exists or a new row should take focus).
 */
import {errorMessage as toErrorMessage} from "@/api/client";
import {collectionTitleRule} from "@/validators/CollectionValidator";
import {COLLECTION_TITLE_MAX_LENGTH} from "@engageed/shared";
import {computed, nextTick, ref, watch} from "vue";

const props = defineProps<{
  /** Prefix for the element ids, so two dialogs on a page do not clash. */
  idPrefix: string
  heading: string
  submitLabel: string
  /** The field's starting value each time the dialog opens. */
  initialTitle?: string
  action: (title: string) => Promise<void>
}>();

const open = defineModel<boolean>({ required: true });

const title = ref("");
const error = ref("");
const busy = ref(false);
const rules = [collectionTitleRule];

const headingId = computed(() => `${props.idPrefix}-heading`);
const fieldId = computed(() => `${props.idPrefix}-title`);
const errorId = computed(() => `${props.idPrefix}-error`);

watch(open, async (isOpen) => {
  if (!isOpen) {
    return;
  }
  title.value = props.initialTitle ?? "";
  error.value = "";
  // The overlay renders its content after the model changes; wait for it.
  await nextTick();
  await nextTick();
  const field = document.getElementById(fieldId.value);
  if (field instanceof HTMLInputElement) {
    field.focus();
    field.select();
  }
});

async function submit() {
  if (busy.value) {
    return;
  }
  error.value = "";
  if (collectionTitleRule(title.value) !== true) {
    return;
  }
  busy.value = true;
  try {
    await props.action(title.value);
    open.value = false;
  } catch (failure) {
    error.value = toErrorMessage(failure);
  } finally {
    busy.value = false;
  }
}

function cancel() {
  if (!busy.value) {
    open.value = false;
  }
}
</script>

<template>
  <v-dialog
    v-model="open"
    max-width="560"
    :persistent="busy"
    :aria-labelledby="headingId"
  >
    <v-card>
      <v-form @submit.prevent="submit">
        <v-card-title :id="headingId" tag="h2" class="text-h6 text-wrap">{{ heading }}</v-card-title>
        <v-card-text>
          <v-text-field
            :id="fieldId"
            v-model="title"
            label="Title"
            :rules="rules"
            :counter="COLLECTION_TITLE_MAX_LENGTH"
            autocomplete="off"
            required
          ></v-text-field>
          <v-alert v-if="error" :id="errorId" type="error" class="mt-2">{{ error }}</v-alert>
        </v-card-text>
        <v-card-actions class="flex-wrap justify-end">
          <v-btn :id="`${idPrefix}-cancel`" :disabled="busy" @click="cancel">Cancel</v-btn>
          <v-btn
            :id="`${idPrefix}-submit`"
            type="submit"
            color="primary"
            variant="flat"
            :loading="busy"
          >{{ submitLabel }}</v-btn>
        </v-card-actions>
      </v-form>
    </v-card>
  </v-dialog>
</template>

<style scoped>
.v-card-title {
  overflow-wrap: anywhere;
}
</style>

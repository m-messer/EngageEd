<script setup lang="ts">
/**
 * The paired projector's form (ADR-017): the code the instructor's screen
 * shows, checked here by the contract's schema, then sent to
 * `POST /api/presenters`. Emits `paired` once the API accepts. A refusal
 * keeps the code, shows the API's sentence in an alert and puts focus back
 * on the field; one request is in flight at a time. The field's details,
 * which Vuetify marks as an alert, show only while it has a message, so the
 * API's sentence is the page's one alert.
 */
import {errorMessage as toErrorMessage} from "@/api/client";
import {pairPresenter} from "@/api/presenters";
import {presenterCodeRule} from "@/validators/PresenterValidator";
import {presenterCodeSchema} from "@engageed/shared";
import {nextTick, ref} from "vue";

const emit = defineEmits<{
  paired: []
}>();

const code = ref("");
const error = ref("");
const busy = ref(false);
const form = ref<{ validate: () => Promise<{ valid: boolean }> } | null>(null);
const field = ref<{ focus: () => void } | null>(null);

async function submit() {
  if (busy.value || !form.value) {
    return;
  }
  busy.value = true;
  let failed = false;
  try {
    if (!(await form.value.validate()).valid) {
      return;
    }
    const parsed = presenterCodeSchema.safeParse(code.value);
    if (!parsed.success) {
      return;
    }
    error.value = "";
    await pairPresenter(parsed.data);
    emit("paired");
  } catch (failure) {
    error.value = toErrorMessage(failure);
    failed = true;
  } finally {
    busy.value = false;
  }
  if (failed) {
    await nextTick();
    field.value?.focus();
  }
}
</script>

<template>
  <v-form ref="form" validate-on="invalid-input" @submit.prevent="submit">
    <v-text-field
      id="presenter-code-field"
      ref="field"
      v-model="code"
      label="Enter the code shown on your screen"
      :rules="[presenterCodeRule]"
      hide-details="auto"
      autocapitalize="characters"
      autocomplete="off"
      spellcheck="false"
      class="mb-2"
    ></v-text-field>
    <v-alert v-if="error" id="presenter-pair-error" type="error" class="mb-4">{{ error }}</v-alert>
    <v-btn
      type="submit"
      color="primary"
      size="x-large"
      min-height="56"
      block
      :loading="busy"
    >Show the session</v-btn>
  </v-form>
</template>

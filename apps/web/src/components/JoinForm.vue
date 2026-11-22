<script setup lang="ts">
/**
 * The student's join form: the join code (unless the page's link already
 * gives it, as `code`) and a display name, then Join. Emits `joined` with the
 * participant and session once the API accepts. A failure keeps what was
 * typed. On /join a refusal of the code (404 or 400) is shown at the code
 * field; anything else (429, 503, no connection), and every failure with a
 * fixed code, is shown in an alert.
 */
import {errorStatus, errorMessage as toErrorMessage} from "@/api/client";
import {joinSession} from "@/api/participants";
import {displayNameRule, joinCodeRule} from "@/validators/JoinValidator";
import {joinSessionRequestSchema, type ParticipantSessionResponse} from "@engageed/shared";
import {ref, watch} from "vue";

const props = defineProps<{
  /** The code from the join link; the form then asks only for the name. */
  code?: string
}>();

const emit = defineEmits<{
  joined: [joined: ParticipantSessionResponse]
}>();

const joinCode = ref("");
const displayName = ref("");
/** A failure about the code typed, shown at its field. */
const codeError = ref("");
/** Any other failure, shown in the alert. */
const error = ref("");
const busy = ref(false);
const form = ref<{ validate: () => Promise<{ valid: boolean }> } | null>(null);

// The API's error was about the code typed before: a new code clears it.
watch(joinCode, () => {
  codeError.value = "";
});

/** Shows a failure at the code field when it is about the code typed there, otherwise in the alert. */
function fail(message: string, aboutCode: boolean) {
  if (aboutCode && !props.code) {
    codeError.value = message;
  } else {
    error.value = message;
  }
}

async function submit() {
  if (busy.value || !form.value) {
    return;
  }
  busy.value = true;
  try {
    if (!(await form.value.validate()).valid) {
      return;
    }
    codeError.value = "";
    error.value = "";
    // A code from the link is not checked by a field, so the contract's message for a bad one shows here.
    const request = joinSessionRequestSchema.safeParse({ joinCode: props.code ?? joinCode.value, displayName: displayName.value });
    if (!request.success) {
      fail(request.error.issues[0]?.message ?? "This join code is not valid.", true);
      return;
    }
    emit("joined", await joinSession(request.data));
  } catch (failure) {
    const status = errorStatus(failure);
    fail(toErrorMessage(failure), status === 404 || status === 400);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <v-form ref="form" validate-on="invalid-input" @submit.prevent="submit">
    <p v-if="code" class="mb-4">
      <span class="text-body-1 d-block">Join code</span>
      <span id="join-code-value" class="text-h4 font-weight-bold text-break">{{ code }}</span>
    </p>
    <v-text-field
      v-else
      id="join-code-field"
      v-model="joinCode"
      label="Join code"
      :rules="[joinCodeRule]"
      :error-messages="codeError"
      autocapitalize="characters"
      autocomplete="off"
      spellcheck="false"
      class="mb-2"
    ></v-text-field>
    <v-text-field
      id="join-name-field"
      v-model="displayName"
      label="Your name"
      :rules="[displayNameRule]"
      autocomplete="nickname"
      class="mb-2"
    ></v-text-field>
    <v-alert v-if="error" id="join-error" type="error" class="mb-4">{{ error }}</v-alert>
    <v-btn
      type="submit"
      color="primary"
      size="x-large"
      min-height="56"
      block
      :loading="busy"
    >Join session</v-btn>
  </v-form>
</template>

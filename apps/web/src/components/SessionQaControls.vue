<script setup lang="ts">
/**
 * The instructor's Q&A settings for a session (F18): a switch that lets
 * students ask questions, and how many each may ask a minute. The switch
 * saves at once. The limit saves when the field is committed (changed, or
 * left), once however many of those events arrive, and never when it is
 * what was last saved or sent. A limit the contract refuses shows its
 * message at the field and sends nothing. Both save with `PUT …/qa`, which
 * always takes both settings, and hand the session it answers with to the
 * page. A failed save shows the API's message in an alert and puts the
 * controls back to what is saved. Once the session has ended both are
 * disabled and show what it had.
 *
 * While a Q&A slot is on screen (`slotOnScreen`) Q&A is open for the slot, so
 * the switch is disabled and a visible note says why, tied to it with
 * `aria-describedby`; the limit applies to slots too and stays editable, and
 * saves with the switch as saved. When the slot goes the switch is enabled
 * again on its saved value and the note goes.
 */
import {errorMessage} from "@/api/client";
import {setSessionQa} from "@/api/sessions";
import {parsePerMinute, qaPerMinuteRule} from "@/validators/QaValidator";
import type {Session, SessionQaSettings} from "@engageed/shared";
import {ref, watch} from "vue";

const props = defineProps<{
  sessionId: string
  /** The settings as saved. */
  settings: SessionQaSettings
  disabled: boolean
  /** Whether a Q&A slot is on screen, which Q&A is then open for. */
  slotOnScreen?: boolean
}>();

const emit = defineEmits<{ saved: [session: Session] }>();

const enabled = ref(props.settings.enabled);
const limitText = ref(String(props.settings.perMinute));
/** The limit last saved or sent, against which a commit is compared. */
let committedLimit = props.settings.perMinute;
const limitError = ref("");
const saveError = ref("");
const limitFocused = ref(false);

let latestSave = 0;

watch(() => props.settings.enabled, (saved) => {
  enabled.value = saved;
});

// A limit set elsewhere shows at once, unless the instructor is typing one.
watch(() => props.settings.perMinute, (saved) => {
  committedLimit = saved;
  if (!limitFocused.value) {
    limitText.value = String(saved);
    limitError.value = "";
  }
});

async function save(next: SessionQaSettings) {
  const thisSave = ++latestSave;
  saveError.value = "";
  try {
    const session = await setSessionQa(props.sessionId, next);
    if (thisSave === latestSave) {
      emit("saved", session);
    }
  } catch (failure) {
    if (thisSave !== latestSave) {
      return;
    }
    saveError.value = errorMessage(failure);
    enabled.value = props.settings.enabled;
    committedLimit = props.settings.perMinute;
    limitText.value = String(props.settings.perMinute);
    limitError.value = "";
  }
}

function toggle(value: boolean | null) {
  enabled.value = value === true;
  void save({ enabled: enabled.value, perMinute: committedLimit });
}

function commitLimit() {
  const verdict = qaPerMinuteRule(limitText.value);
  if (verdict !== true) {
    limitError.value = verdict;
    return;
  }
  limitError.value = "";
  const limit = parsePerMinute(limitText.value);
  if (limit === null || limit === committedLimit) {
    return;
  }
  committedLimit = limit;
  void save({ enabled: enabled.value, perMinute: limit });
}

function editLimit() {
  limitError.value = "";
}

function focusLimit(focused: boolean) {
  limitFocused.value = focused;
  if (!focused) {
    commitLimit();
  }
}
</script>

<template>
  <section id="session-qa" aria-labelledby="session-qa-heading">
    <h2 id="session-qa-heading" class="text-h5 mb-2">Q&amp;A</h2>
    <v-alert v-if="saveError" id="session-qa-error" type="error" class="mb-3">{{ saveError }}</v-alert>
    <v-switch
      id="session-qa-enabled"
      :model-value="enabled"
      label="Let students ask questions"
      :disabled="disabled || slotOnScreen"
      :aria-describedby="slotOnScreen ? 'session-qa-slot-note' : undefined"
      color="primary"
      inset
      hide-details
      :class="slotOnScreen ? 'mb-1' : 'mb-3'"
      @update:model-value="toggle"
    ></v-switch>
    <p v-if="slotOnScreen" id="session-qa-slot-note" class="text-body-2 mb-3">Q&amp;A is open for the slot on screen. Questions asked now belong to it.</p>
    <v-text-field
      id="session-qa-per-minute"
      v-model="limitText"
      label="Questions a minute per student"
      type="number"
      min="1"
      max="30"
      step="1"
      density="comfortable"
      max-width="16rem"
      :disabled="disabled"
      :error-messages="limitError"
      @update:model-value="editLimit"
      @update:focused="focusLimit"
      @change="commitLimit"
    ></v-text-field>
  </section>
</template>

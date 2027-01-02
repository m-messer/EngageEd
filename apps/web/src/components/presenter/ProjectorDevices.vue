<script setup lang="ts">
/**
 * The live page's controls for projectors on other devices (ADR-017).
 * "Present on another device" asks for a single-use code and shows it in a
 * dialog with the address to enter it at and the time it has left, with
 * "New code" for another. "Disconnect projectors (N)" shows while any are
 * paired and, once confirmed, disconnects them all. The number paired is read
 * when the controls appear, when the code dialog closes (a projector may have
 * just paired) and after disconnecting. The page shows them only while the
 * session is live, and shows a failed disconnect, which this emits as `error`.
 */
import {errorMessage as toErrorMessage} from "@/api/client";
import {countPresenters, createPresenterCode, disconnectPresenters} from "@/api/presenters";
import {formatPresenterCode, type PresenterCodeResponse} from "@engageed/shared";
import {computed, nextTick, onBeforeUnmount, onMounted, ref, watch} from "vue";

const props = defineProps<{
  sessionId: string
}>();

const emit = defineEmits<{
  error: [message: string]
}>();

const PAIR_BUTTON_ID = "present-on-another-device";
const DISCONNECT_BUTTON_ID = "disconnect-projectors";

/** How many projectors are paired; null until read, and kept as it was when a read fails. */
const count = ref<number | null>(null);

async function readCount() {
  try {
    count.value = await countPresenters(props.sessionId);
  } catch {
    // Without a count the page offers no disconnect; everything else still works.
  }
}

onMounted(readCount);

async function focusOn(...ids: string[]) {
  await nextTick();
  await nextTick();
  for (const id of ids) {
    const element = document.getElementById(id);
    if (element) {
      element.focus();
      return;
    }
  }
}

// Present on another device

const pairingOpen = ref(false);
const code = ref<PresenterCodeResponse | null>(null);
const requesting = ref(false);
const codeError = ref("");
const now = ref(Date.now());
let ticker: ReturnType<typeof setInterval> | undefined;

const presentAddress = `${window.location.host}/present`;
const secondsLeft = computed(() => (code.value ? Math.max(0, Math.ceil((Date.parse(code.value.expiresAt) - now.value) / 1000)) : 0));
const timeLeft = computed(() => `${Math.floor(secondsLeft.value / 60)}:${String(secondsLeft.value % 60).padStart(2, "0")}`);
/** The code's two groups, the first with its dash, so a narrow dialog breaks it there and nowhere else. */
const codeGroups = computed(() => {
  const formatted = code.value ? formatPresenterCode(code.value.code) : "";
  const dash = formatted.indexOf("-");
  return [formatted.slice(0, dash + 1), formatted.slice(dash + 1)];
});

async function requestCode() {
  if (requesting.value) {
    return;
  }
  requesting.value = true;
  codeError.value = "";
  try {
    code.value = await createPresenterCode(props.sessionId);
    now.value = Date.now();
  } catch (error) {
    codeError.value = toErrorMessage(error);
  } finally {
    requesting.value = false;
  }
}

function openPairing() {
  code.value = null;
  pairingOpen.value = true;
  void requestCode();
}

function stopTicking() {
  clearInterval(ticker);
  ticker = undefined;
}

watch(pairingOpen, (isOpen) => {
  stopTicking();
  if (isOpen) {
    ticker = setInterval(() => {
      now.value = Date.now();
    }, 1000);
    return;
  }
  code.value = null;
  codeError.value = "";
  void readCount();
  void focusOn(PAIR_BUTTON_ID);
});

onBeforeUnmount(stopTicking);

// Disconnect projectors

const disconnectOpen = ref(false);
const disconnecting = ref(false);
let confirmed = false;

function askToDisconnect() {
  confirmed = false;
  disconnectOpen.value = true;
}

watch(disconnectOpen, (isOpen) => {
  if (isOpen) {
    // Start on Cancel: the safe choice in a destructive confirmation.
    void focusOn("disconnect-projectors-cancel");
  } else if (!confirmed) {
    void focusOn(DISCONNECT_BUTTON_ID, PAIR_BUTTON_ID);
  }
});

async function confirmDisconnect() {
  confirmed = true;
  disconnectOpen.value = false;
  if (disconnecting.value) {
    return;
  }
  disconnecting.value = true;
  try {
    await disconnectPresenters(props.sessionId);
    await readCount();
  } catch (error) {
    emit("error", toErrorMessage(error));
  } finally {
    disconnecting.value = false;
  }
  await focusOn(DISCONNECT_BUTTON_ID, PAIR_BUTTON_ID);
}
</script>

<template>
  <v-btn
    :id="PAIR_BUTTON_ID"
    variant="outlined"
    size="large"
    prepend-icon="mdi-cast"
    @click="openPairing"
  >Present on another device</v-btn>
  <v-btn
    v-if="count"
    :id="DISCONNECT_BUTTON_ID"
    variant="outlined"
    size="large"
    prepend-icon="mdi-cast-off"
    :disabled="disconnecting"
    @click="askToDisconnect"
  >Disconnect projectors ({{ count }})</v-btn>

  <v-dialog v-model="pairingOpen" max-width="560" aria-labelledby="present-on-another-device-heading">
    <v-card>
      <v-card-title id="present-on-another-device-heading" tag="h2" class="text-h6 text-wrap">Present on another device</v-card-title>
      <v-card-text class="text-body-1">
        <p class="mb-4">
          On the other device, open <span class="font-weight-bold text-break">{{ presentAddress }}</span> and enter this code.
        </p>
        <v-alert v-if="codeError" type="error" class="mb-4">{{ codeError }}</v-alert>
        <div v-if="requesting" role="status" class="mb-4">
          <p class="d-sr-only">Getting a code…</p>
          <v-progress-linear indeterminate aria-hidden="true"></v-progress-linear>
        </div>
        <template v-else-if="code">
          <p id="presenter-code" class="text-h4 text-sm-h3 font-weight-bold mb-2"><span class="text-no-wrap">{{ codeGroups[0] }}</span><wbr><span class="text-no-wrap">{{ codeGroups[1] }}</span></p>
          <p v-if="secondsLeft > 0">It works once, and expires in {{ timeLeft }}.</p>
          <div role="status">
            <p v-if="secondsLeft <= 0">This code has expired. Ask for a new code.</p>
          </div>
        </template>
      </v-card-text>
      <v-card-actions class="flex-wrap justify-end">
        <v-btn :disabled="requesting" @click="requestCode">New code</v-btn>
        <v-btn color="primary" variant="flat" @click="pairingOpen = false">Close</v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>

  <v-dialog v-model="disconnectOpen" max-width="560" aria-labelledby="disconnect-projectors-heading">
    <v-card>
      <v-card-title id="disconnect-projectors-heading" tag="h2" class="text-h6 text-wrap">Disconnect every projector?</v-card-title>
      <v-card-text>
        Every device paired with this session goes back to asking for a code. The presenter view in your own window stays open.
      </v-card-text>
      <v-card-actions class="flex-wrap justify-end">
        <v-btn id="disconnect-projectors-cancel" @click="disconnectOpen = false">Cancel</v-btn>
        <v-btn id="disconnect-projectors-confirm" color="error" variant="flat" @click="confirmDisconnect">Disconnect</v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

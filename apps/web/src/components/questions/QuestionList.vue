<script setup lang="ts">
/**
 * The questions of one collection, on the collection page: loading, empty,
 * failed and populated states; delete with a confirmation; and reordering
 * with Move up / Move down buttons.
 *
 * It knows nothing about any question type. Each question's content is shown
 * by its type's summary component from the registry, once the type's
 * components have loaded (ADR-015). A question of a type this app does not
 * have is listed as one that isn't installed, and cannot be edited; while
 * the installed list is being read it shows as loading instead, and one
 * whose installed plugin failed to load says so (ADR-016). A
 * question whose content was saved by a newer version of its type's plugin
 * (ADR-016) is listed with the contract's sentence in place of its summary,
 * so its content never reaches the type, and cannot be edited either; both
 * can still be moved and deleted.
 *
 * Stale responses: every load bumps `latestLoad` (as does unmounting), and a
 * response is applied only if no newer load has started, so one collection's
 * questions never appear under another's URL. Moves capture the load they
 * were made in and are dropped once a newer load starts.
 *
 * Reordering is optimistic and serialised: each move updates the list at
 * once and queues a request with the whole new order; the queue sends one
 * request at a time, in click order. If one fails, the list goes back to the
 * last order the server confirmed and the moves queued behind it are dropped;
 * a 409 (the questions changed elsewhere) reloads the list instead.
 */
import {deleteQuestion, listQuestions, reorderQuestions} from "@/api/questions";
import {errorMessage as toErrorMessage, errorStatus} from "@/api/client";
import AddQuestionButton from "@/components/questions/AddQuestionButton.vue";
import RichText from "@/components/RichText.vue";
import {installedPluginFailed, questionType, readingInstalledPlugins, useInstructorComponents} from "@/question-types";
import {editQuestionPath} from "@/router/questionPaths";
import {type QuestionFocusTarget, takeQuestionFlash} from "@/stores/questionFlash";
import {MAX_QUESTIONS_PER_COLLECTION, QUESTION_NEEDS_NEWER_PLUGIN, type QuestionEnvelope as Question} from "@engageed/shared";
import {computed, nextTick, onBeforeUnmount, reactive, ref, watch} from "vue";

const props = defineProps<{
  collectionId: string
}>();

const emit = defineEmits<{
  /** How many questions the collection has, or null while that is unknown (loading or failed). */
  count: [count: number | null]
}>();

const questions = ref<Question[]>([]);

const {componentsOf, failedToLoad} = useInstructorComponents(() => questions.value.map((question) => question.type));
const loading = ref(true);
const loadError = ref("");
/** Announced politely: what just happened (moved, deleted, saved). */
const notice = ref("");
/** Announced assertively: an action that failed. */
const actionError = ref("");
/** Questions with a delete in flight. */
const busyIds = reactive(new Set<string>());

const listHeading = ref<HTMLElement | null>(null);

let latestLoad = 0;
/** The order the server last confirmed (by loading or by a reorder), to go back to when a move fails. */
let confirmed: Question[] = [];

function clearMessages() {
  notice.value = "";
  actionError.value = "";
}

/**
 * Loads the list. A quiet load (after a reorder conflict) keeps the current
 * list and messages on screen until the new list arrives, so focus stays on
 * the button that was pressed.
 */
async function load(options: { quiet?: boolean } = {}) {
  const thisLoad = ++latestLoad;
  const collectionId = props.collectionId;
  if (!options.quiet) {
    loading.value = true;
    questions.value = [];
    confirmed = [];
    clearMessages();
  }
  loadError.value = "";
  try {
    const loaded = await listQuestions(collectionId);
    if (thisLoad !== latestLoad) {
      return;
    }
    questions.value = loaded;
    confirmed = loaded;
    applyFlash();
  } catch (error) {
    if (thisLoad !== latestLoad) {
      return;
    }
    questions.value = [];
    confirmed = [];
    loadError.value = toErrorMessage(error);
  } finally {
    if (thisLoad === latestLoad) {
      loading.value = false;
    }
  }
}

watch(() => props.collectionId, () => load(), { immediate: true });

onBeforeUnmount(() => {
  latestLoad++;
});

function retry() {
  void load();
}

// Element ids and focus

function headingId(question: Question) {
  return `question-heading-${question.id}`;
}

function editId(question: Question) {
  return `edit-question-${question.id}`;
}

function moveId(question: Question, direction: "up" | "down") {
  return `move-${direction}-${question.id}`;
}

function lockedNoteId(question: Question) {
  return `question-locked-${question.id}`;
}

function notInstalledNoteId(question: Question) {
  return `question-not-installed-${question.id}`;
}

/** Why a question's type is not here: still loading, failed to load or not installed. */
function missingTypeNote(question: Question): string {
  if (readingInstalledPlugins()) {
    return "Loading this question type…";
  }
  return installedPluginFailed(question.type)
    ? "This question type could not be loaded. Reload the page to try again."
    : "This question type isn’t installed.";
}

function needsNewerNoteId(question: Question) {
  return `question-needs-newer-plugin-${question.id}`;
}

/** Whether the question's Edit button is enabled. */
function canEdit(question: Question): boolean {
  return !question.inUse && !question.needsNewerPlugin && questionType(question.type) !== undefined;
}

/** The ids of the notes that say why a question's Edit button is disabled, if any. */
function editDescribedBy(question: Question): string | undefined {
  const notes: string[] = [];
  if (!questionType(question.type)) {
    notes.push(notInstalledNoteId(question));
  } else if (question.needsNewerPlugin) {
    notes.push(needsNewerNoteId(question));
  }
  if (question.inUse) {
    notes.push(lockedNoteId(question));
  }
  return notes.length > 0 ? notes.join(" ") : undefined;
}

function focusLost(): boolean {
  return !document.activeElement || document.activeElement === document.body;
}

/** Focuses the element with this id once the DOM has caught up, else the list heading. */
async function focusById(id: string | null) {
  await nextTick();
  await nextTick();
  const element = id ? document.getElementById(id) : null;
  if (element && element.isConnected && !(element as HTMLButtonElement).disabled) {
    element.focus();
  } else {
    listHeading.value?.focus();
  }
}

function targetId(target: QuestionFocusTarget): string {
  if (target.kind === "add") {
    return "add-question-btn";
  }
  const question = questions.value.find((q) => q.id === target.questionId);
  if (!question) {
    return "add-question-btn";
  }
  return target.kind === "edit" && !question.inUse ? editId(question) : headingId(question);
}

/** Applies what the editor left for this collection: a notice and where focus goes. */
function applyFlash() {
  const flash = takeQuestionFlash(props.collectionId);
  if (!flash) {
    return;
  }
  if (flash.message) {
    notice.value = flash.message;
  }
  if (flash.focus) {
    void focusById(targetId(flash.focus));
  }
}

// Reorder

let queue: Promise<void> = Promise.resolve();
/** Bumped when a move fails, so the moves queued behind it are dropped. */
let reorderGeneration = 0;
/** Moves queued or in flight. */
let queuedMoves = 0;

/** Focus the moved question's button for this direction, or the other one if this one is now disabled. */
async function focusMoveButton(questionId: string, direction: "up" | "down") {
  await nextTick();
  const index = questions.value.findIndex((q) => q.id === questionId);
  const question = questions.value[index];
  if (!question) {
    listHeading.value?.focus();
    return;
  }
  const upEnabled = index > 0;
  const downEnabled = index < questions.value.length - 1;
  let id: string | null = null;
  if (direction === "up") {
    id = upEnabled ? moveId(question, "up") : downEnabled ? moveId(question, "down") : null;
  } else {
    id = downEnabled ? moveId(question, "down") : upEnabled ? moveId(question, "up") : null;
  }
  (id ? document.getElementById(id) : document.getElementById(headingId(question)))?.focus();
}

function move(question: Question, direction: "up" | "down") {
  const current = questions.value;
  const from = current.findIndex((q) => q.id === question.id);
  const to = direction === "up" ? from - 1 : from + 1;
  if (from < 0 || to < 0 || to >= current.length || busyIds.has(question.id)) {
    return;
  }
  clearMessages();
  const next = [...current];
  next.splice(from, 1);
  next.splice(to, 0, current[from]);
  questions.value = next;
  notice.value = `Question moved to position ${to + 1} of ${next.length}.`;
  void focusMoveButton(question.id, direction);

  const questionIds = next.map((q) => q.id);
  const loadAtMove = latestLoad;
  const generation = reorderGeneration;
  queuedMoves++;
  queue = queue.then(() => sendOrder(questionIds, question.id, direction, loadAtMove, generation));
}

async function sendOrder(questionIds: string[], movedId: string, direction: "up" | "down", loadAtMove: number, generation: number) {
  const stale = () => loadAtMove !== latestLoad || generation !== reorderGeneration;
  try {
    if (stale()) {
      return;
    }
    const collectionId = props.collectionId;
    try {
      const saved = await reorderQuestions(collectionId, questionIds);
      if (stale()) {
        return;
      }
      confirmed = saved;
      // Show the server's copy unless newer moves are still waiting to be sent.
      if (queuedMoves === 1) {
        questions.value = saved;
      }
    } catch (error) {
      if (stale()) {
        return;
      }
      reorderGeneration++;
      const hadFocus = document.activeElement;
      if (errorStatus(error) === 409) {
        notice.value = "";
        actionError.value = `${toErrorMessage(error)} The list has been reloaded with the latest order.`;
        await load({ quiet: true });
      } else {
        questions.value = confirmed;
        notice.value = "";
        actionError.value = `${toErrorMessage(error)} The question was not moved.`;
      }
      if (focusLost() || hadFocus === document.activeElement) {
        await focusMoveButton(movedId, direction);
      }
    }
  } finally {
    queuedMoves--;
  }
}

// Delete

const deleteOpen = ref(false);
const deleting = ref<{ question: Question, number: number } | null>(null);
let opener: HTMLElement | null = null;
/** Set when the delete was confirmed, so closing the dialog does not send focus back to the opener. */
let confirming = false;

/** The prompt on one line, cut to `max` characters, for naming a question in a sentence. */
function shortPrompt(prompt: string, max = 60): string {
  const flat = prompt.replace(/\s+/g, " ").trim();
  if (flat.length <= max) {
    return flat;
  }
  const cut = flat.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

function openDelete(question: Question, number: number) {
  if (question.inUse || busyIds.has(question.id)) {
    return;
  }
  clearMessages();
  opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  confirming = false;
  deleting.value = { question, number };
  deleteOpen.value = true;
}

watch(deleteOpen, async (isOpen) => {
  if (isOpen) {
    // Start on Cancel: the safe choice in a destructive confirmation.
    await nextTick();
    await nextTick();
    document.getElementById("delete-question-cancel")?.focus();
    return;
  }
  if (!confirming) {
    const element = opener;
    opener = null;
    await nextTick();
    await nextTick();
    (element?.isConnected ? element : listHeading.value)?.focus();
  }
});

function cancelDelete() {
  deleteOpen.value = false;
}

/** Removes a question from the list and the confirmed order. */
function forget(question: Question) {
  questions.value = questions.value.filter((q) => q.id !== question.id);
  confirmed = confirmed.filter((q) => q.id !== question.id);
}

async function confirmDelete() {
  const target = deleting.value;
  const button = opener;
  deleting.value = null;
  confirming = true;
  deleteOpen.value = false;
  if (!target || busyIds.has(target.question.id)) {
    return;
  }
  const { question, number } = target;
  const index = questions.value.findIndex((q) => q.id === question.id);
  const loadAtStart = latestLoad;
  busyIds.add(question.id);
  let removed = false;
  try {
    await deleteQuestion(props.collectionId, question.id);
    if (loadAtStart !== latestLoad) {
      return;
    }
    forget(question);
    removed = true;
    notice.value = `Deleted question ${number}.`;
  } catch (error) {
    if (loadAtStart !== latestLoad) {
      return;
    }
    if (errorStatus(error) === 404) {
      forget(question);
      removed = true;
      notice.value = `Question ${number} no longer exists. It may have been deleted elsewhere, so it has been removed from the list.`;
    } else {
      actionError.value = toErrorMessage(error);
      // A 409 means it was opened in a live session since the list loaded: reload so it shows as locked.
      if (errorStatus(error) === 409) {
        await load({ quiet: true });
      }
    }
  } finally {
    busyIds.delete(question.id);
    opener = null;
  }
  if (removed) {
    // Focus the question that took its place, else the one before, else the add button.
    const neighbour = questions.value[Math.min(index, questions.value.length - 1)];
    await focusById(neighbour ? headingId(neighbour) : "add-question-btn");
  } else {
    // Its delete button is disabled if the reload found it locked; the heading then takes focus.
    const reloaded = questions.value.find((q) => q.id === question.id);
    await focusById(reloaded?.inUse ? headingId(reloaded) : (button?.id ?? null));
  }
}

/** Some question's type is installed but its components failed to load: said once for the list, in an alert. */
const detailsFailed = computed(() => questions.value.some((question) => questionType(question.type) !== undefined && failedToLoad(question.type)));

const isEmpty = computed(() => !loading.value && !loadError.value && questions.value.length === 0);
const isPopulated = computed(() => !loading.value && !loadError.value && questions.value.length > 0);
const atCapacity = computed(() => questions.value.length >= MAX_QUESTIONS_PER_COLLECTION);

const knownCount = computed(() => (loading.value || loadError.value ? null : questions.value.length));
watch(knownCount, (count) => emit("count", count), { immediate: true });
</script>

<template>
  <div>
    <div class="d-flex flex-wrap align-center ga-3 mb-4">
      <h2 id="questions-heading" ref="listHeading" tabindex="-1" class="text-h5 me-auto">Questions</h2>
      <AddQuestionButton
        v-if="isPopulated"
        :collection-id="collectionId"
        :disabled="atCapacity"
        :described-by="atCapacity ? 'questions-capacity' : undefined"
      />
    </div>
    <p v-if="isPopulated && atCapacity" id="questions-capacity" class="text-body-2 mb-4">
      This collection has the most questions it can hold ({{ MAX_QUESTIONS_PER_COLLECTION }}). Delete one to add another.
    </p>

    <div id="questions-status" role="status" aria-live="polite" aria-atomic="true">
      <p v-if="loading" class="text-body-1">Loading the questions…</p>
      <p v-else-if="notice" class="text-body-1 text-break mb-4">
        <v-icon icon="mdi-check-circle" size="small" class="me-1" aria-hidden="true"></v-icon>{{ notice }}
      </p>
    </div>
    <v-progress-linear v-if="loading" indeterminate class="mb-4" aria-hidden="true"></v-progress-linear>

    <v-alert v-if="actionError" id="questions-action-error" type="error" class="mb-4">{{ actionError }}</v-alert>
    <v-alert v-if="isPopulated && detailsFailed" id="questions-details-error" type="error" class="mb-4">
      The details of some questions could not be loaded. Reload the page to try again.
    </v-alert>

    <div v-if="loadError" id="questions-load-error">
      <v-alert type="error" class="mb-4">{{ loadError }}</v-alert>
      <v-btn id="questions-retry" variant="outlined" @click="retry">Try again</v-btn>
    </div>

    <div v-else-if="isEmpty" id="questions-empty" class="text-center py-8">
      <p class="text-body-1 mb-4">This collection has no questions yet.</p>
      <AddQuestionButton :collection-id="collectionId" size="large" />
    </div>

    <!-- role="list": Safari drops list semantics from a list with list-style: none. -->
    <ol v-else-if="isPopulated" id="questions-list" class="list-unstyled d-flex flex-column ga-3" role="list">
      <li
        v-for="(question, index) in questions"
        :key="question.id"
        :aria-busy="busyIds.has(question.id) ? 'true' : undefined"
      >
        <v-sheet border rounded class="pa-3">
          <h3 :id="headingId(question)" tabindex="-1" class="text-subtitle-1 font-weight-bold">
            Question {{ index + 1 }}
          </h3>
          <p class="text-body-2 text-medium-emphasis mb-2">{{ questionType(question.type)?.web.label ?? "Unknown question type" }}</p>
          <RichText :source="question.prompt" class="question-prompt text-break text-body-1 mb-3"></RichText>

          <p v-if="!questionType(question.type)" :id="notInstalledNoteId(question)" class="text-body-2">{{ missingTypeNote(question) }}</p>
          <p v-else-if="question.needsNewerPlugin" :id="needsNewerNoteId(question)" class="text-body-2 text-break">{{ QUESTION_NEEDS_NEWER_PLUGIN }}</p>
          <component
            :is="componentsOf(question.type)?.summary"
            v-else-if="componentsOf(question.type)"
            :question="question"
            :id-prefix="`question-${question.id}`"
          ></component>
          <p v-else-if="failedToLoad(question.type)" class="text-body-2">This question’s details could not be loaded. Reload the page to try again.</p>

          <p v-if="question.inUse" :id="lockedNoteId(question)" class="text-body-2 text-break mt-3">
            <v-icon icon="mdi-lock" size="small" class="me-1" aria-hidden="true"></v-icon>
            This question is on screen in a live session, so it cannot be edited or deleted until you open another question, close it in the session or end the session. You can still move it.
          </p>

          <div class="d-flex flex-wrap align-center ga-1 mt-3">
            <v-btn
              :id="moveId(question, 'up')"
              icon="mdi-arrow-up"
              variant="text"
              :aria-label="`Move question ${index + 1} up`"
              :disabled="index === 0 || busyIds.has(question.id)"
              @click="move(question, 'up')"
            ></v-btn>
            <v-btn
              :id="moveId(question, 'down')"
              icon="mdi-arrow-down"
              variant="text"
              :aria-label="`Move question ${index + 1} down`"
              :disabled="index === questions.length - 1 || busyIds.has(question.id)"
              @click="move(question, 'down')"
            ></v-btn>
            <v-spacer></v-spacer>
            <v-btn
              :id="editId(question)"
              variant="text"
              prepend-icon="mdi-pencil"
              :to="canEdit(question) ? editQuestionPath(collectionId, question.id) : undefined"
              :aria-label="`Edit question ${index + 1}`"
              :aria-describedby="editDescribedBy(question)"
              :disabled="!canEdit(question) || busyIds.has(question.id)"
            >Edit</v-btn>
            <v-btn
              :id="`delete-question-${question.id}`"
              variant="text"
              prepend-icon="mdi-delete"
              :aria-label="`Delete question ${index + 1}`"
              :aria-describedby="question.inUse ? lockedNoteId(question) : undefined"
              :disabled="question.inUse"
              :loading="busyIds.has(question.id)"
              @click="openDelete(question, index + 1)"
            >Delete</v-btn>
          </div>
        </v-sheet>
      </li>
    </ol>

    <v-dialog v-model="deleteOpen" max-width="560" aria-labelledby="delete-question-heading">
      <!-- Cleared on confirming, so the deleted question's prompt does not stay in the page. -->
      <v-card v-if="deleting">
        <v-card-title id="delete-question-heading" tag="h2" class="text-h6 text-wrap text-break">
          Delete question {{ deleting.number }}, “{{ shortPrompt(deleting.question.prompt) }}”?
        </v-card-title>
        <v-card-text v-if="deleting.question.hasResponses">
          It will leave this collection and future sessions. Past sessions' results for it are kept.
        </v-card-text>
        <v-card-text v-else>
          The question and its options will be deleted. This cannot be undone.
        </v-card-text>
        <v-card-actions class="flex-wrap justify-end">
          <v-btn id="delete-question-cancel" @click="cancelDelete">Cancel</v-btn>
          <v-btn id="delete-question-confirm" color="error" variant="flat" @click="confirmDelete">Delete</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </div>
</template>

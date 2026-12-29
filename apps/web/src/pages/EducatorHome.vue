<script setup lang="ts">
import {
  createCollection,
  deleteCollection,
  listCollections,
  sortByUpdated,
  updateCollection,
} from "@/api/collections";
import {errorMessage as toErrorMessage, errorStatus} from "@/api/client";
import {listSessionHistory} from "@/api/sessions";
import CollectionTitleDialog from "@/components/CollectionTitleDialog.vue";
import InstructorLayout from "@/components/InstructorLayout.vue";
import {type Collection, createCollectionRequestSchema, SESSION_HISTORY_PAGE_SIZE, updateCollectionRequestSchema} from "@engageed/shared";
import {computed, nextTick, onMounted, reactive, ref, watch} from "vue";

definePage({ meta: { requiresAuth: true, title: "Your collections" } });

const collections = ref<Collection[]>([]);
/** The API caps the list; true when older collections were left out. */
const hasMore = ref(false);
const loading = ref(true);
const loadError = ref("");
/** Announced politely: what just happened (created, renamed, deleted). */
const notice = ref("");
/** Announced assertively: an action on a row that failed. */
const actionError = ref("");
/** Rows with a delete in flight. The rest of the list stays usable. */
const busyIds = reactive(new Set<string>());

const listHeading = ref<HTMLElement | null>(null);

const updatedFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function formatUpdated(iso: string): string {
  return updatedFormat.format(new Date(iso));
}

async function load() {
  loading.value = true;
  loadError.value = "";
  try {
    const result = await listCollections();
    collections.value = result.collections;
    hasMore.value = result.hasMore;
  } catch (error) {
    loadError.value = toErrorMessage(error);
  } finally {
    loading.value = false;
  }
}

onMounted(load);

function clearMessages() {
  notice.value = "";
  actionError.value = "";
}

/** Moves focus once the DOM has caught up: to the element, else the list heading. */
async function focusAfterClose(target: () => HTMLElement | null) {
  await nextTick();
  await nextTick();
  const element = target();
  (element?.isConnected ? element : listHeading.value)?.focus();
}

/** The element that opened the current dialog, so focus can go back to it. */
let opener: HTMLElement | null = null;
/** Set by an action that wants focus somewhere other than the opener (e.g. a new row). */
let focusTargetId: string | null = null;

function rememberOpener() {
  opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  focusTargetId = null;
}

/** Called when a dialog closes. Keyed rows keep their elements when the list re-sorts, so the opener survives a rename. */
function restoreFocus() {
  const targetId = focusTargetId;
  const element = opener;
  opener = null;
  focusTargetId = null;
  void focusAfterClose(() => (targetId ? document.getElementById(targetId) : element));
}

function linkId(collection: Collection) {
  return `collection-link-${collection.id}`;
}

/** Removes a collection that the server says no longer exists, and says so. */
function forgetMissing(collection: Collection) {
  collections.value = collections.value.filter((c) => c.id !== collection.id);
  notice.value = `“${collection.title}” no longer exists. It may have been deleted elsewhere, so it has been removed from the list.`;
}

// Create

const createOpen = ref(false);

function openCreate() {
  clearMessages();
  rememberOpener();
  createOpen.value = true;
}

async function create(title: string) {
  const collection = await createCollection(createCollectionRequestSchema.parse({ title }));
  collections.value = [collection, ...collections.value.filter((c) => c.id !== collection.id)];
  notice.value = `Created “${collection.title}”.`;
  focusTargetId = linkId(collection);
}

watch(createOpen, (isOpen) => {
  if (!isOpen) {
    restoreFocus();
  }
});

// Rename

const renameOpen = ref(false);
const renaming = ref<Collection | null>(null);

function openRename(collection: Collection) {
  clearMessages();
  rememberOpener();
  renaming.value = collection;
  renameOpen.value = true;
}

async function rename(title: string) {
  const target = renaming.value;
  if (!target) {
    return;
  }
  try {
    const updated = await updateCollection(target.id, updateCollectionRequestSchema.parse({ title }));
    collections.value = sortByUpdated(collections.value.map((c) => (c.id === updated.id ? updated : c)));
    notice.value = `Renamed “${target.title}” to “${updated.title}”.`;
  } catch (error) {
    if (errorStatus(error) === 404) {
      forgetMissing(target);
      return;
    }
    throw error;
  }
}

watch(renameOpen, (isOpen) => {
  if (!isOpen) {
    restoreFocus();
  }
});

// Delete

const deleteOpen = ref(false);
const deleting = ref<Collection | null>(null);
/** The sentence naming the past sessions that go with the collection; empty when none are known. */
const pastSessionsWarning = ref("");

/** Bumped by every opening, so a slow count for an earlier collection is dropped. */
let latestCount = 0;

/**
 * Reads the collection's first page of sessions to say how many go with it.
 * Any failure leaves the generic sentence: the count is a courtesy and must
 * never stand in the way of the confirmation.
 */
async function loadPastSessionsWarning(collectionId: string) {
  const thisCount = ++latestCount;
  pastSessionsWarning.value = "";
  try {
    const page = await listSessionHistory(collectionId);
    if (thisCount !== latestCount || !Array.isArray(page?.sessions) || page.sessions.length === 0) {
      return;
    }
    const count = page.sessions.length;
    if (page.nextCursor !== null) {
      pastSessionsWarning.value = `${SESSION_HISTORY_PAGE_SIZE} or more past sessions`;
    } else {
      pastSessionsWarning.value = `${count} past ${count === 1 ? "session" : "sessions"}`;
    }
  } catch {
    // The generic sentence stays.
  }
}

function openDelete(collection: Collection) {
  clearMessages();
  rememberOpener();
  deleting.value = collection;
  deleteOpen.value = true;
  void loadPastSessionsWarning(collection.id);
}

watch(deleteOpen, async (isOpen) => {
  if (!isOpen) {
    restoreFocus();
    return;
  }
  // Start on Cancel: the safe choice in a destructive confirmation.
  await nextTick();
  await nextTick();
  document.getElementById("delete-collection-cancel")?.focus();
});

function cancelDelete() {
  deleteOpen.value = false;
}

async function confirmDelete() {
  const target = deleting.value;
  deleteOpen.value = false;
  if (!target || busyIds.has(target.id)) {
    return;
  }
  busyIds.add(target.id);
  try {
    await deleteCollection(target.id);
    collections.value = collections.value.filter((c) => c.id !== target.id);
    notice.value = `Deleted “${target.title}”.`;
  } catch (error) {
    if (errorStatus(error) === 404) {
      forgetMissing(target);
    } else {
      actionError.value = toErrorMessage(error);
    }
  } finally {
    busyIds.delete(target.id);
  }
  // The row and its focused button may be gone; keep focus on the page.
  await nextTick();
  if (!document.activeElement || document.activeElement === document.body) {
    listHeading.value?.focus();
  }
}

const isEmpty = computed(() => !loading.value && !loadError.value && collections.value.length === 0);
const isPopulated = computed(() => !loading.value && !loadError.value && collections.value.length > 0);
</script>

<template>
  <InstructorLayout>
    <h1 tabindex="-1" class="text-h4 mb-4">Educator Home</h1>

    <section aria-labelledby="collections-heading">
      <div class="d-flex flex-wrap align-center ga-3 mb-4">
        <h2 id="collections-heading" ref="listHeading" tabindex="-1" class="text-h5 me-auto">Collections</h2>
        <v-btn
          v-if="isPopulated"
          id="create-collection-btn"
          color="primary"
          prepend-icon="mdi-plus"
          @click="openCreate"
        >New collection</v-btn>
      </div>

      <div id="collections-status" role="status" aria-live="polite" aria-atomic="true">
        <p v-if="loading" class="text-body-1">Loading your collections…</p>
        <p v-else-if="notice" class="text-body-1 text-break mb-4">
          <v-icon icon="mdi-check-circle" size="small" class="me-1" aria-hidden="true"></v-icon>{{ notice }}
        </p>
      </div>
      <v-progress-linear v-if="loading" indeterminate class="mb-4" aria-hidden="true"></v-progress-linear>

      <v-alert v-if="actionError" id="collections-action-error" type="error" class="mb-4">{{ actionError }}</v-alert>

      <div v-if="loadError" id="collections-load-error">
        <v-alert type="error" class="mb-4">{{ loadError }}</v-alert>
        <v-btn id="collections-retry" variant="outlined" @click="load">Try again</v-btn>
      </div>

      <div v-else-if="isEmpty" id="collections-empty" class="text-center py-8">
        <p class="text-body-1 mb-4">You have no collections yet. A collection holds the questions you ask in a session.</p>
        <v-btn
          id="create-collection-btn"
          color="primary"
          size="large"
          prepend-icon="mdi-plus"
          @click="openCreate"
        >Create a collection</v-btn>
      </div>

      <!-- role="list": Safari drops list semantics from a list with list-style: none. -->
      <ul v-else-if="isPopulated" id="collections-list" class="list-unstyled d-flex flex-column ga-3" role="list">
        <li
          v-for="collection in collections"
          :key="collection.id"
          :aria-busy="busyIds.has(collection.id) ? 'true' : undefined"
        >
          <v-sheet border rounded class="d-flex align-center ga-2 pa-3">
            <div class="flex-1-1">
              <router-link :id="linkId(collection)" :to="`/collections/${collection.id}`" class="text-inherit text-decoration-underline font-weight-medium text-break text-body-1">
                {{ collection.title }}
              </router-link>
              <div class="text-body-2 text-medium-emphasis">
                Updated <time :datetime="collection.updatedAt">{{ formatUpdated(collection.updatedAt) }}</time>
              </div>
            </div>
            <v-btn
              :id="`rename-${collection.id}`"
              icon="mdi-pencil"
              variant="text"
              :aria-label="`Rename ${collection.title}`"
              :disabled="busyIds.has(collection.id)"
              @click="openRename(collection)"
            ></v-btn>
            <v-btn
              :id="`delete-${collection.id}`"
              icon="mdi-delete"
              variant="text"
              :aria-label="`Delete ${collection.title}`"
              :loading="busyIds.has(collection.id)"
              @click="openDelete(collection)"
            ></v-btn>
          </v-sheet>
        </li>
      </ul>
      <p v-if="isPopulated && hasMore" id="collections-capped" class="text-body-2 mt-4">
        Showing your 500 most recently updated collections.
      </p>
    </section>

    <CollectionTitleDialog
      v-model="createOpen"
      id-prefix="create-collection"
      heading="New collection"
      submit-label="Create"
      :action="create"
    />

    <CollectionTitleDialog
      v-model="renameOpen"
      id-prefix="rename-collection"
      :heading="renaming ? `Rename “${renaming.title}”` : 'Rename collection'"
      submit-label="Save"
      :initial-title="renaming?.title"
      :action="rename"
    />

    <v-dialog v-model="deleteOpen" max-width="560" aria-labelledby="delete-collection-heading">
      <v-card>
        <v-card-title id="delete-collection-heading" tag="h2" class="text-h6 text-wrap text-break">
          Delete “{{ deleting?.title }}”?
        </v-card-title>
        <v-card-text>
          This collection, all of its questions and its past sessions with their responses will be deleted. This cannot be undone.
          <template v-if="pastSessionsWarning"> This includes {{ pastSessionsWarning }}.</template>
        </v-card-text>
        <v-card-actions class="flex-wrap justify-end">
          <v-btn id="delete-collection-cancel" @click="cancelDelete">Cancel</v-btn>
          <v-btn id="delete-collection-confirm" color="error" variant="flat" @click="confirmDelete">Delete</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </InstructorLayout>
</template>

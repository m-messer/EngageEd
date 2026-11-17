<script setup lang="ts">
/**
 * The chrome every instructor page shares: a toolbar with the product name,
 * the signed-in instructor's name and a log out button, then the page content
 * in the default slot.
 */
import router from "@/router";
import {SIGN_IN_PATH} from "@/router/guard";
import {errorMessage as toErrorMessage} from "@/api/client";
import {signOut, useAuth} from "@/stores/auth";
import {ref} from "vue";

const { user } = useAuth();

const loggingOut = ref(false)
const logoutError = ref("")

async function logOut() {
  if (loggingOut.value) {
    return
  }
  loggingOut.value = true
  logoutError.value = ""
  try {
    await signOut()
    await router.replace(SIGN_IN_PATH)
  } catch (error) {
    logoutError.value = toErrorMessage(error)
  } finally {
    loggingOut.value = false
  }
}
</script>

<template>
  <v-toolbar tag="header" color="primary" density="comfortable">
    <v-toolbar-title tag="span" class="flex-0-0">EngageEd</v-toolbar-title>
    <v-spacer></v-spacer>
    <span id="educator-name" class="educator-name text-body-1 text-truncate me-3">{{ user?.displayName }}</span>
    <v-btn
      id="logout-btn"
      class="me-2"
      variant="outlined"
      :loading="loggingOut"
      @click="logOut"
    >Log out</v-btn>
  </v-toolbar>
  <v-container max-width="900">
    <v-alert v-if="logoutError" id="logout-error" type="error" class="mb-4">{{ logoutError }}</v-alert>
    <slot></slot>
  </v-container>
</template>

<style scoped>
.educator-name {
  min-width: 0;
}
</style>

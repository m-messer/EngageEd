<script setup lang="ts">
import router from "@/router";
import {RETURN_TO_QUERY} from "@/router/guard";
import {loadCurrentUser, useAuth} from "@/stores/auth";
import {safeReturnTo} from "@engageed/shared";
import {ref} from "vue";

const retrying = ref(false)

const { loadError, notice } = useAuth();

// The session check failed (API down or unreachable). Ask again, and carry on
// to the page the instructor wanted if they turn out to be signed in.
async function retrySessionCheck() {
  retrying.value = true
  try {
    const user = await loadCurrentUser()
    if (user) {
      await router.replace(safeReturnTo(router.currentRoute.value.query[RETURN_TO_QUERY]))
    }
  } catch {
    // loadError has been updated with the new failure and stays on screen.
  } finally {
    retrying.value = false
  }
}
</script>

<template>
  <v-container max-width="900">
    <div>
<!--      <v-img-->
<!--          class="mb-4"-->
<!--          height="150"-->
<!--          src="@/assets/logo.png"-->
<!--      />-->

      <div class="mb-8 text-center">
        <h1 class="text-h2 font-weight-bold ma-6" tabindex="-1">Engage Ed</h1>
        <h2 class="text-h5">Educator sign-in</h2>
      </div>
      <v-row v-if="loadError">
        <v-col col="12">
          <v-alert id="session-check-error" type="warning">
            <p>{{ loadError }}</p>
            <v-btn
              id="session-check-retry"
              class="mt-2"
              variant="outlined"
              :loading="retrying"
              @click="retrySessionCheck"
            >Try again</v-btn>
          </v-alert>
        </v-col>
      </v-row>
      <v-row v-else-if="notice">
        <v-col col="12">
          <v-alert id="session-notice" type="info">{{ notice }}</v-alert>
        </v-col>
      </v-row>
      <v-row>
        <v-col col="12">
          <Login id="login"/>
        </v-col>
      </v-row>
      <v-row>
        <v-col col="12">
          <h2 class="text-h6 mb-2">Students</h2>
          <p class="text-body-1 mb-4">There is no sign-in: join with the code your instructor shows.</p>
          <!-- A plain link, like the sign-in one: it needs no router and works without JavaScript. -->
          <v-btn
            id="join-link"
            href="/join"
            variant="outlined"
            size="x-large"
            class="text-none"
            min-height="56"
            block
          >Join a session</v-btn>
        </v-col>
      </v-row>
    </div>
  </v-container>
</template>

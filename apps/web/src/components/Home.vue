<script setup lang="ts">
import router from "@/router";
import {INSTRUCTOR_HOME_PATH, safeRedirect} from "@/router/guard";
import {loadCurrentUser, useAuth} from "@/stores/auth";
import {ref} from "vue";

const LOGIN_BUTTON_POSITION = 0;
const register = defineModel({ default: LOGIN_BUTTON_POSITION });

const registeredToast = ref(false)
const retrying = ref(false)

const { loadError, notice } = useAuth();

const registered = () => {
  registeredToast.value = true
	register.value = LOGIN_BUTTON_POSITION;
};

// The session check failed (API down or unreachable). Ask again, and carry on
// to the page the instructor wanted if they turn out to be signed in.
async function retrySessionCheck() {
  retrying.value = true
  try {
    const user = await loadCurrentUser()
    if (user) {
      await router.replace(safeRedirect(router.currentRoute.value.query.redirect) ?? INSTRUCTOR_HOME_PATH)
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
        <h1 class="text-h2 font-weight-bold ma-6">Engage Ed</h1>
        <h2 class="text-h5"> Educator Login</h2>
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
      <v-row >
        <v-col col="12">
            <v-btn-toggle v-model="register" divided mandatory class="w-100">
              <v-btn class="flex-grow-1" id="login-btn">Login</v-btn>
              <v-btn class="flex-grow-1" id="register-btn">Register</v-btn>
            </v-btn-toggle>
        </v-col>
      </v-row>
      <v-row>
        <v-col col="12" md="12" sm="12" v-if="register">
          <Register id="register" @registered="registered"/>
        </v-col>
        <v-col col="12" v-else>
          <Login id="login"/>
        </v-col>
      </v-row>
      <v-row>
        <v-col col="12">
          <v-snackbar
            v-model="registeredToast"
            :timeout="4000"
          >You have successfully registered, please login.</v-snackbar>
        </v-col>
      </v-row>
    </div>
  </v-container>
</template>

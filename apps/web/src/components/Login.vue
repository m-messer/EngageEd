<script setup lang="ts">
import router from "@/router";
import {INSTRUCTOR_HOME_PATH, safeRedirect} from "@/router/guard";
import {errorMessage as toErrorMessage, login as loginRequest} from "@/api/auth";
import {setUser} from "@/stores/auth";
import {emailRule, loginPasswordRule} from "@/validators/LoginRegisterValidator.ts";
import {loginRequestSchema} from "@engageed/shared";
import {ref} from "vue";

const email = defineModel<string>("email");
const password = defineModel<string>("password");

const errorMessage = ref("")
const loading = ref(false)

const emailRules = [emailRule];
const passwordRules = [loginPasswordRule];

async function login() {
  if (loading.value) {
    return;
  }
  errorMessage.value = "";

  if (emailRule(email.value) !== true || loginPasswordRule(password.value) !== true) {
    return;
  }

  loading.value = true;
  try {
    const user = await loginRequest(loginRequestSchema.parse({
      email: email.value,
      password: password.value,
    }));
    setUser(user);
    await router.push(safeRedirect(router.currentRoute.value.query.redirect) ?? INSTRUCTOR_HOME_PATH);
  } catch (error) {
    errorMessage.value = toErrorMessage(error);
  } finally {
    loading.value = false;
  }
};
</script>

<template>
  <v-form class="w-100" @submit.stop.prevent="login">
    <v-text-field
      id="email"
      v-model="email"
      label="Email"
      type="email"
      autocomplete="email"
      :rules="emailRules"
      class="ma-4"
      required
    ></v-text-field>
    <v-text-field
      id="password"
      v-model="password"
      label="Password"
      :rules="passwordRules"
      type="password"
      autocomplete="current-password"
      class="ma-4"
      required
      ></v-text-field>
    <v-alert v-if="errorMessage" id="login-error" type="error" class="mb-4">{{errorMessage}}</v-alert>
    <v-btn
        type="submit"
        id="login-submit"
        :loading="loading"
        size="large"
        block>
      Login
    </v-btn>
  </v-form>
</template>

<style scoped>

</style>

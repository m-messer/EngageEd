<script setup lang="ts">
import router from "@/router";
import {validateFieldPresent, validateEmail} from "@/validators/LoginRegisterValidator.ts";
import axios from "axios";
import {ref} from "vue";

const email = defineModel("email");
const password = defineModel("password");
const errorMessage = defineModel("errorMessage")

const loading = ref(false)

const emailRules = [(value: string) => validateFieldPresent(value), (value: string) => validateEmail(value)];
const passwordRules = [(value: string) => validateFieldPresent(value, "You must enter your password.")];

async function login() {
	if (!validateEmail(email.value) || !validateFieldPresent(password.value)) {
		return;
	}

  loading.value = true;

  // TODO: ADD API STRING
  await axios.postForm("TO_ADD_API", {
    email: email.value,
    password: password.value,
  }).then(async (response) => {
    if (response.data.login !== true) {
      errorMessage.value = response.data.login
      loading.value = false
      return
    }
    loading.value = false
    await router.push("/EducatorHome");
  }).catch((error) => {
    console.error("Error while attempting to login:", error)
    errorMessage.value = "Cannot connect to server, please try again later."
    loading.value = false
  })

};
</script>

<template>
  <v-form class="w-100" @submit.stop.prevent="login">
    <v-text-field
      id="email"
      v-model="email"
      label="Email"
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
      class="ma-4"
      required
      ></v-text-field>
    <v-alert v-if="errorMessage" type="error" class="mb-4">{{errorMessage}}</v-alert>
    <v-btn
        type="submit"
         id="register-submit"
         :loading="loading"
         block>
      Login
    </v-btn>
  </v-form>
</template>

<style scoped>

</style>
<script setup lang="ts">
import router from "@/router";
import {validateFieldPresent, validateEmail} from "@/validators/LoginRegisterValidator.ts";

const email = defineModel("email");
const password = defineModel("password");

const emailRules = [(value: string) => validateFieldPresent(value), (value: string) => validateEmail(value)];
const passwordRules = [(value: string) => validateFieldPresent(value, "You must enter your password.")];

// TODO: Add login logic
const login = () => {
	if (validateEmail(email.value) !== true) {
		return;
	}

	if (!password.value) {
		return;
	}

	console.log("Login");
	router.push("/EducatorHome");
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
    <v-btn type="submit" block>
      Login
    </v-btn>
  </v-form>
</template>

<style scoped>

</style>
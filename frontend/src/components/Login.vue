<script setup lang="ts">
import router from "@/router";

const email = defineModel("email");
const password = defineModel("password");

const validateEmail = (value: any) => {
	if (!value) {
		return "You must enter your email.";
	}

	const emailRegex = new RegExp(/^[a-z.-]+@[a-z.-]+\.[a-z]+$/i);

	if (!emailRegex.test(value)) {
		return "You must enter a valid email.";
	}

	return true;
};

const emailRules = [(value: string) => validateEmail(value)];

const passwordRules = [
	(value: string) => {
		if (value) {
			return true;
		}
		return "You must enter your password.";
	},
];

// TODO: Add login logic
const login = () => {
	// validate email returns an error message or true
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
  <!-- TODO: Add validation for email and password -->
  <v-form class="w-100" @submit.stop.prevent="login">
    <v-text-field
      id="email"
      v-model="email"
      label="Email"
      :rules="emailRules"
      required
    ></v-text-field>
    <v-text-field
      id="password"
      v-model="password"
      label="Password"
      :rules="passwordRules"
      type="password"
      required
      ></v-text-field>
    <v-btn type="submit" block>
      Login
    </v-btn>
  </v-form>
</template>

<style scoped>

</style>
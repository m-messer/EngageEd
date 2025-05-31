<script setup lang="ts">
import {
  validateEmail, validateEmailMatch,
  validatePasswordPresent,
  validatePasswordRequirement
} from "@/validators/LoginRegisterValidator.ts";

const email = defineModel("email");
const confirmEmail = defineModel("confirmEmail");
const password = defineModel("password");
const confirmPassword = defineModel("confirmPassword");

const emit = defineEmits(["registered"]);

const emailRules = [(value: string) => validateEmail(value)]
const passwordRules = [(value: string) => validatePasswordPresent(value),
  (value: string) => validatePasswordRequirement(value)]

const confirmEmailRules = [(value: string) => validateEmail(value)]
const confirmPasswordRules = [(value: string) => validatePasswordPresent(value),
  (value: string) => validatePasswordRequirement(value)]

const register = () => {
	console.log("Register");
	// TODO: Add register logic and notification that they are registered

	emit("registered");
};
</script>

<template>
  <!-- TODO: Add validation for email and password -->
  <!-- TODO: Add checking if email exists - this will be an API call, will need to mock the test-->
  <v-form class="w-100" @submit.stop.prevent="register">
    <v-text-field
        id="email"
        v-model="email"
        label="Email"
        :rules="emailRules"
    ></v-text-field>
    <v-text-field
        id="confirm-email"
        v-model="confirmEmail"
        label="Confirm Email"
        :rules="confirmEmailRules"
    ></v-text-field>
    <v-text-field
        id="password"
        v-model="password"
        label="New Password"
        type="password"
        :rules="passwordRules"
    ></v-text-field>
    <v-text-field
        id="confirm-password"
        v-model="confirmPassword"
        label="Confirm Password"
        type="password"
        :rules="confirmPasswordRules"
    ></v-text-field>
    <v-btn type="submit" block>
      Register
    </v-btn>
  </v-form>
</template>

<style scoped>

</style>
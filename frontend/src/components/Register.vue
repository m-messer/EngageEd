<script setup lang="ts">
import {
  validateEmail, validateFieldMatch,
  validateFieldPresent,
  validatePasswordRequirement
} from "@/validators/LoginRegisterValidator.ts";

const email = defineModel("email");
const confirmEmail = defineModel("confirmEmail");
const password = defineModel("password");
const confirmPassword = defineModel("confirmPassword");

const emit = defineEmits(["registered"]);

const emailRules = [(value: string) => validateFieldPresent(value), (value: string) => validateEmail(value)]
const passwordRules = [(value: string) => validateFieldPresent(value, "You must enter a password."),
  (value: string) => validatePasswordRequirement(value)]

const confirmEmailRules = [(value: string) => validateFieldPresent(value, "You must confirm your email."),
  (confirmEmailValue: string) => validateFieldMatch(email.value, confirmEmailValue, "Your email does not match.")]
const confirmPasswordRules = [(value: string) => validateFieldPresent(value, "You must confirm your password."),
  (confirmPasswordValue: string) => validateFieldMatch(password.value, confirmPasswordValue, "Your password does not match.")]

const register = () => {
  const emailErrors = emailRules.map(rule => rule(email.value as string)).filter(result => result !== true)
  const confirmEmailErrors = confirmEmailRules.map(rule => rule(confirmEmail.value as string)).filter(result => result !== true)
  const passwordErrors = passwordRules.map(rule => rule(password.value as string)).filter(result => result !== true)
  const confirmPasswordErrors = confirmPasswordRules.map(rule => rule(confirmPassword.value as string)).filter(result => result !== true)
  const allErrors = [...emailErrors, ...confirmEmailErrors, ...passwordErrors, ...confirmPasswordErrors]

  if (allErrors.length > 0) {
    console.log("Error")
    return
  }

  // TODO: Add register logic
  console.log("Emit")
	emit("registered");
};
</script>

<template>
  <!-- TODO: Add checking if email exists - this will be an API call, will need to mock the test-->
  <v-form class="w-100" @submit.stop.prevent="register">
    <v-text-field
        id="email"
        v-model="email"
        label="Email"
        :rules="emailRules"
        class="ma-4"
        required
    ></v-text-field>
    <v-text-field
        id="confirm-email"
        v-model="confirmEmail"
        label="Confirm Email"
        :rules="confirmEmailRules"
        class="ma-4"
        required
    ></v-text-field>
    <v-text-field
        id="password"
        v-model="password"
        label="New Password"
        type="password"
        :rules="passwordRules"
        class="ma-4"
        required
    ></v-text-field>
    <v-text-field
        id="confirm-password"
        v-model="confirmPassword"
        label="Confirm Password"
        type="password"
        :rules="confirmPasswordRules"
        class="ma-4"
        required
    ></v-text-field>
    <v-btn id="register-submit" type="submit" block>
      Register
    </v-btn>
  </v-form>
</template>

<style scoped>

</style>
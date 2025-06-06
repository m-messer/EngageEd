<script setup lang="ts">
import {
  validateEmail, validateEmailIsAvailable, validateFieldMatch,
  validateFieldPresent,
  validatePasswordRequirement
} from "@/validators/LoginRegisterValidator.ts";
import {ref} from "vue";
import axios from "axios";

const email = defineModel("email");
const confirmEmail = defineModel("confirmEmail");
const password = defineModel("password");
const confirmPassword = defineModel("confirmPassword");
const errorMessage = defineModel("errorMessage")

const loading = ref(false)
const emailAvailableError = ref(<string[]>[])

const emit = defineEmits(["registered"]);

const emailRules = [(value: string) => validateFieldPresent(value), (value: string) => validateEmail(value)]
const passwordRules = [(value: string) => validateFieldPresent(value, "You must enter a password."),
  (value: string) => validatePasswordRequirement(value)]

const confirmEmailRules = [(value: string) => validateFieldPresent(value, "You must confirm your email."),
  (confirmEmailValue: string) => validateFieldMatch((email.value as String).toLowerCase(), confirmEmailValue.toLowerCase(), "Your email does not match.")]
const confirmPasswordRules = [(value: string) => validateFieldPresent(value, "You must confirm your password."),
  (confirmPasswordValue: string) => validateFieldMatch(password.value, confirmPasswordValue, "Your password does not match.")]

async function register() {
  const emailErrors = emailRules.map(rule => rule(email.value as string)).filter(result => result !== true)
  const confirmEmailErrors = confirmEmailRules.map(rule => rule(confirmEmail.value as string)).filter(result => result !== true)
  const passwordErrors = passwordRules.map(rule => rule(password.value as string)).filter(result => result !== true)
  const confirmPasswordErrors = confirmPasswordRules.map(rule => rule(confirmPassword.value as string)).filter(result => result !== true)
  const allErrors = [...emailErrors, ...confirmEmailErrors, ...passwordErrors, ...confirmPasswordErrors]

  if (allErrors.length > 0) {
    console.log("Error")
    return
  }

  loading.value = true;
  await registerUser()
}

async function registerUser() {

  // TODO: ADD API STRING
  await axios.postForm("TO_ADD_API", {
      email: email.value,
      confirmEmail: confirmEmail.value,
      password: password.value,
      confirmPassword: confirmPassword.value
    }).then((response) => {
      if (response.data.registered !== true) {
        errorMessage.value = response.data.registered
        loading.value = false
        return
      }
      loading.value = false
      emit("registered");
    }).catch((error) => {
      console.error("Error registering:", error)
      errorMessage.value = "Cannot connect to server, please try again later."
      loading.value = false
    })
}

async function checkIfEmailAvailable() {
  const response = await validateEmailIsAvailable(email.value as string)

  if (response !== true){
    emailAvailableError.value.push(response as string)
  }
}

</script>

<template>
  <v-form
      class="w-100"
      @submit.stop.prevent="register"
  >
    <v-text-field
        id="email"
        v-model="email"
        label="Email"
        :rules="emailRules"
        :error-messages="emailAvailableError"
        @blur="checkIfEmailAvailable"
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
    <v-alert v-if="errorMessage" type="error" class="mb-4">{{errorMessage}}</v-alert>
    <!-- TODO Add spinner on submit -->
    <v-btn
        id="register-submit"
        type="submit"
        :loading="loading"
        block>
      Register
    </v-btn>
  </v-form>
</template>

<style scoped>

</style>
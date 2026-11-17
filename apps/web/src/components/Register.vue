<script setup lang="ts">
import {
  displayNameRule,
  emailRule,
  newPasswordRule,
  PASSWORD_HINT,
  validateFieldMatch,
  validateFieldPresent,
} from "@/validators/LoginRegisterValidator.ts";
import {errorMessage as toErrorMessage, errorStatus, register as registerRequest} from "@/api/auth";
import {registerRequestSchema} from "@engageed/shared";
import {ref, watch} from "vue";

const displayName = defineModel<string>("displayName");
const email = defineModel<string>("email");
const confirmEmail = defineModel<string>("confirmEmail");
const password = defineModel<string>("password");
const confirmPassword = defineModel<string>("confirmPassword");

const errorMessage = ref("")
const loading = ref(false)
// Set from a 409 on submit; cleared as soon as the email changes.
const emailServerError = ref(<string[]>[])
const emailField = ref<{ focus: () => void } | null>(null)

const emit = defineEmits(["registered"]);

watch(email, () => {
  emailServerError.value = []
})

const normaliseEmail = (value: unknown) => String(value ?? "").trim().toLowerCase()

const displayNameRules = [displayNameRule]
const emailRules = [emailRule]
const passwordRules = [newPasswordRule]

const confirmEmailRules = [(value: unknown) => validateFieldPresent(value, "You must confirm your email."),
  (confirmEmailValue: unknown) => validateFieldMatch(normaliseEmail(email.value), normaliseEmail(confirmEmailValue), "Your email does not match.")]
const confirmPasswordRules = [(value: unknown) => validateFieldPresent(value, "You must confirm your password."),
  (confirmPasswordValue: unknown) => validateFieldMatch(password.value, confirmPasswordValue, "Your password does not match.")]

function passes(rules: Array<(value: unknown) => true | string>, value: unknown) {
  return rules.every(rule => rule(value) === true)
}

async function register() {
  if (loading.value) {
    return
  }
  errorMessage.value = ""

  const valid = [
    passes(displayNameRules, displayName.value),
    passes(emailRules, email.value),
    passes(confirmEmailRules, confirmEmail.value),
    passes(passwordRules, password.value),
    passes(confirmPasswordRules, confirmPassword.value),
  ].every(Boolean)

  if (!valid) {
    return
  }

  loading.value = true;
  await registerUser()
}

async function registerUser() {
  try {
    // Only these three fields go to the API; the confirm fields are a client-side check.
    await registerRequest(registerRequestSchema.parse({
      email: email.value,
      displayName: displayName.value,
      password: password.value,
    }))
    emit("registered");
  } catch (error) {
    if (errorStatus(error) === 409) {
      emailServerError.value = [toErrorMessage(error)]
      emailField.value?.focus()
    } else {
      errorMessage.value = toErrorMessage(error)
    }
  } finally {
    loading.value = false
  }
}

</script>

<template>
  <v-form
      class="w-100"
      @submit.stop.prevent="register"
  >
    <v-text-field
        id="display-name"
        v-model="displayName"
        label="Your name"
        autocomplete="name"
        :rules="displayNameRules"
        class="ma-4"
        required
    ></v-text-field>
    <v-text-field
        id="email"
        ref="emailField"
        v-model="email"
        label="Email"
        type="email"
        autocomplete="email"
        :rules="emailRules"
        :error-messages="emailServerError"
        class="ma-4"
        required
    ></v-text-field>
    <v-text-field
        id="confirm-email"
        v-model="confirmEmail"
        label="Confirm Email"
        type="email"
        autocomplete="email"
        :rules="confirmEmailRules"
        class="ma-4"
        required
    ></v-text-field>
    <!-- The hint sits in the field's messages, which the input's aria-describedby
         points at, so it is read with the field before anything is typed. When
         the rule fails, the error (the same requirement) takes its place. -->
    <v-text-field
        id="password"
        v-model="password"
        label="New Password"
        type="password"
        autocomplete="new-password"
        :rules="passwordRules"
        :hint="PASSWORD_HINT"
        persistent-hint
        class="ma-4"
        required
    ></v-text-field>
    <v-text-field
        id="confirm-password"
        v-model="confirmPassword"
        label="Confirm Password"
        type="password"
        autocomplete="new-password"
        :rules="confirmPasswordRules"
        class="ma-4"
        required
    ></v-text-field>
    <v-alert v-if="errorMessage" id="register-error" type="error" class="mb-4">{{errorMessage}}</v-alert>
    <v-btn
        id="register-submit"
        type="submit"
        :loading="loading"
        size="large"
        block>
      Register
    </v-btn>
  </v-form>
</template>

<style scoped>

</style>

<script setup lang="ts">
const email = defineModel('email');
const confirmEmail = defineModel('confirmEmail');
const password = defineModel('password');
const confirmPassword = defineModel('confirmPassword');

const emit = defineEmits(['registered'])

const register = () => {
  console.log('Register')
  // TODO: Add register logic and notification that they are registered

  emit('registered')

}
</script>

<template>
  <!-- TODO: Add validation for email and password -->
  <v-form class="w-100" @submit.stop.prevent="register">
    <v-text-field
        v-model="email"
        label="Email"
    ></v-text-field>
    <v-text-field
        v-model="confirmEmail"
        label="Confirm Email"
    ></v-text-field>
    <v-text-field
        v-model="password"
        label="New Password"
        type="password"
    ></v-text-field>
    <v-text-field
        v-model="confirmPassword"
        label="Confirm Password"
        type="password"
    ></v-text-field>
    <v-btn type="submit" block>
      Register
    </v-btn>
  </v-form>
</template>

<style scoped>

</style>
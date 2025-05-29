<script setup lang="ts">
  const email = defineModel('email');
  const password = defineModel('password');
  // TODO: Add login logic

</script>

<template>
  <!-- TODO: Add validation for email and password -->
  <v-form class="w-100">
    <v-text-field
      v-model="email"
      label="Email"
    ></v-text-field>
    <v-text-field
      v-model="password"
      label="Password"
      type="password"
      ></v-text-field>
    <v-btn block>
      Login
    </v-btn>
  </v-form>
</template>

<style scoped>

</style>
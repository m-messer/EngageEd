<script setup lang="ts">
  import router from "@/router";

  const email = defineModel('email');
  const password = defineModel('password');
  // TODO: Add login logic
  const login = () => {
    console.log("Login");
    router.push("/EducatorHome");
  }
</script>

<template>
  <!-- TODO: Add validation for email and password -->
  <v-form class="w-100" @submit.stop.prevent="login">
    <v-text-field
      v-model="email"
      label="Email"
    ></v-text-field>
    <v-text-field
      v-model="password"
      label="Password"
      type="password"
      ></v-text-field>
    <v-btn type="submit" block>
      Login
    </v-btn>
  </v-form>
</template>

<style scoped>

</style>
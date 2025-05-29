<script setup lang="ts">
import Login from "@/components/Login.vue";

const toggle = defineModel({default: 0});

</script>

<template>
  <!-- TODO: How to align vertically -->
  <v-container class="d-flex align-center flex-column fill-height" max-width="900">
    <div>
      <div class="mb-8 text-center">
        <h1 class="text-h2 font-weight-bold">Engage Ed</h1>
      </div>
      <v-row>
        <v-col col="12">
          <div class="d-flex justify-center align-center">
            <v-btn-toggle v-model="toggle" divided mandatory>
              <v-btn>Login</v-btn>
              <v-btn>Register</v-btn>
            </v-btn-toggle>
          </div>

        </v-col>
      </v-row>
      <v-row>
        <v-col col="12">
          <Login/>
        </v-col>
      </v-row>
    </div>
  </v-container>
</template>



<script setup lang="ts">
import Login from "@/components/Login.vue";

const LOGIN_BUTTON_POSITION = 0;
const register = defineModel({default: LOGIN_BUTTON_POSITION});

const registered = () => {
  register.value = LOGIN_BUTTON_POSITION;
}

</script>

<template>
  <v-container class="fill-height align-center justify-center" max-width="900">
    <div>
<!--      <v-img-->
<!--          class="mb-4"-->
<!--          height="150"-->
<!--          src="@/assets/logo.png"-->
<!--      />-->

      <div class="mb-8 text-center">
        <h1 class="text-h2 font-weight-bold">Engage Ed</h1>
      </div>
      <v-row >
        <v-col col="12">
          <div class="d-flex justify-center">
            <v-btn-toggle v-model="register" divided mandatory>
              <v-btn>Login</v-btn>
              <v-btn>Register</v-btn>
            </v-btn-toggle>
          </div>

        </v-col>
      </v-row>
      <v-row>
        <v-col col="12" v-if="register">
          <Register id="register" @registered="registered"/>
        </v-col>
        <v-col col="12" v-else>
          <Login id="login"/>
        </v-col>
      </v-row>
    </div>
  </v-container>
</template>



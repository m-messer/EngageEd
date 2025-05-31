<script setup lang="ts">
import {ref} from "vue";

const LOGIN_BUTTON_POSITION = 0;
const register = defineModel({ default: LOGIN_BUTTON_POSITION });

const registeredToast = ref(false)

const registered = () => {
  console.log("Registered")
  registeredToast.value = true
	register.value = LOGIN_BUTTON_POSITION;
};
</script>

<template>
  <v-container max-width="900">
    <div>
<!--      <v-img-->
<!--          class="mb-4"-->
<!--          height="150"-->
<!--          src="@/assets/logo.png"-->
<!--      />-->

      <div class="mb-8 text-center">
        <h1 class="text-h2 font-weight-bold ma-6">Engage Ed</h1>
        <h3 class="text-h5"> Educator Login</h3>
      </div>
      <v-row >
        <v-col col="12" >
            <v-btn-toggle v-model="register" divided mandatory class="w-100 ma-4">
              <v-btn class="flex-grow-1" id="login-btn">Login</v-btn>
              <v-btn class="flex-grow-1" id="register-btn">Register</v-btn>
            </v-btn-toggle>
        </v-col>
      </v-row>
      <v-row>
        <v-col col="12" md="12" sm="12" v-if="register">
          <Register id="register" @registered="registered"/>
        </v-col>
        <v-col col="12" v-else>
          <Login id="login"/>
        </v-col>
      </v-row>
      <v-row>
        <v-col col="12">
          <v-snackbar
            v-model="registeredToast"
            :timeout="4000"
          >You have successfully registered, please login.</v-snackbar>
        </v-col>
      </v-row>
    </div>
  </v-container>
</template>



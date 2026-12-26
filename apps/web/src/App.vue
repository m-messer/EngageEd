<template>
  <v-app>
    <v-main>
      <router-view />
    </v-main>
  </v-app>
</template>

<script lang="ts" setup>
// The question types' components reach the app only through the host kit
// (ADR-015). registerPlugins provides it to the whole app; the root provides
// it too, so every page has it however the app is mounted.
import {hostKit} from "@/plugins/hostKit";
import {HOST_KIT} from "@engageed/plugin-sdk/web";
import {provide} from "vue";

provide(HOST_KIT, hostKit);
</script>

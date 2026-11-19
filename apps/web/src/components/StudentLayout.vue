<script setup lang="ts">
/**
 * The chrome every student page shares: a slim header with the product name
 * and a narrow column, laid out for a 360px phone first.
 */
</script>

<template>
  <v-toolbar tag="header" color="primary" density="compact">
    <v-toolbar-title tag="span">EngageEd</v-toolbar-title>
  </v-toolbar>
  <v-container max-width="480" class="pt-6">
    <slot></slot>
  </v-container>
</template>

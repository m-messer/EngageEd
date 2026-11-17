<template>
  <Home />
</template>

<script lang="ts" setup>
// A signed-in instructor who opens the sign-in page goes straight to their home page.
definePage({ meta: { guestOnly: true, title: "Sign in" } });
</script>

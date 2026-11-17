<script setup lang="ts">
import router from "@/router";
import {RETURN_TO_QUERY} from "@/router/guard";
import {signInUrl} from "@/api/auth";
import {SIGN_IN_ERROR_MESSAGES, signInErrorSchema} from "@engageed/shared";
import {computed, nextTick, onMounted, ref} from "vue";

const SIGN_IN_ERROR_QUERY = "signInError";

// Single sign-on is a full-page round trip through the identity provider, so
// the button is a plain link: it works without JavaScript, and the API sends
// the instructor back to `returnTo` signed in.
const href = computed(() => signInUrl(router.currentRoute.value.query[RETURN_TO_QUERY]));

// The API sends a failed sign-in back to `/?signInError=<code>&returnTo=<path>`.
// Unknown codes are ignored rather than echoed, so a crafted link cannot put
// text on the page. The message is read once: a failure always arrives on a
// fresh page load, and the query is then dropped so a reload does not repeat it.
const parsedError = signInErrorSchema.safeParse(router.currentRoute.value.query[SIGN_IN_ERROR_QUERY]);
const signInError = parsedError.success ? SIGN_IN_ERROR_MESSAGES[parsedError.data] : null;

const errorAlert = ref<{ $el: HTMLElement } | null>(null);

onMounted(async () => {
  const current = router.currentRoute.value;
  if (signInError) {
    // An alert already on the page at load is announced unreliably (WCAG
    // 4.1.3), so move focus to it: screen readers then read it out.
    await nextTick();
    errorAlert.value?.$el.focus();
  }
  if (SIGN_IN_ERROR_QUERY in current.query) {
    const query = { ...current.query };
    delete query[SIGN_IN_ERROR_QUERY];
    await router.replace({ path: current.path, query, hash: current.hash });
  }
});
</script>

<template>
  <div class="w-100">
    <v-alert
      v-if="signInError"
      id="sign-in-error"
      ref="errorAlert"
      type="error"
      tabindex="-1"
      class="mb-6"
    >{{ signInError }}</v-alert>
    <v-btn
      id="sign-in-link"
      :href="href"
      color="primary"
      size="x-large"
      prepend-icon="mdi-login"
      class="text-none"
      block
    >Sign in with your institution account</v-btn>
  </div>
</template>

<style scoped>
/* The label is long; let it wrap on a 360px screen rather than overflow. */
#sign-in-link {
  height: auto;
  min-height: 56px;
  padding-block: 12px;
  white-space: normal;
}

/* A clear focus ring for keyboard users, beyond Vuetify's subtle overlay. */
#sign-in-link:focus-visible {
  outline: 3px solid rgb(var(--v-theme-on-surface));
  outline-offset: 3px;
}

#sign-in-error:focus-visible,
#sign-in-error:focus {
  outline: 3px solid rgb(var(--v-theme-on-surface));
  outline-offset: 3px;
}

#sign-in-link :deep(.v-btn__content) {
  white-space: normal;
}
</style>

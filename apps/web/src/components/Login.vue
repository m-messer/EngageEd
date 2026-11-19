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
      class="text-none py-3"
      height="auto"
      min-height="56"
      block
    ><span class="text-wrap">Sign in with your institution account</span></v-btn>
  </div>
</template>

<style scoped>
/*
 * The page's one primary action gets a ring beyond Vuetify's faint focus
 * overlay, as does the error alert focus moves to. The global ring skips
 * buttons and would use currentColor, the button's on-primary label colour,
 * which can vanish against the page; on-surface contrasts in both themes.
 * No Vuetify utility sets an outline.
 */
#sign-in-link:focus-visible,
#sign-in-error:focus {
  outline: 3px solid rgb(var(--v-theme-on-surface));
  outline-offset: 3px;
}
</style>

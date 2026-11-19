<script setup lang="ts">
/**
 * Joining by code: the student types the code their instructor shows and a
 * name, and goes on to that session's join link, which shows them waiting.
 */
import JoinForm from "@/components/JoinForm.vue";
import StudentLayout from "@/components/StudentLayout.vue";
import {joinPath, type ParticipantSessionResponse} from "@engageed/shared";
import {useRouter} from "vue-router";

// Neither requiresAuth nor guestOnly: students never sign in, so the guard skips this page.
definePage({ meta: { title: "Join" } });

const router = useRouter();

function joined({ session }: ParticipantSessionResponse) {
  void router.push(joinPath(session.joinCode));
}
</script>

<template>
  <StudentLayout>
    <h1 class="text-h4 mb-2">Join a session</h1>
    <p class="text-body-1 mb-6">Enter the join code your instructor shows, and the name to show as.</p>
    <JoinForm @joined="joined" />
  </StudentLayout>
</template>

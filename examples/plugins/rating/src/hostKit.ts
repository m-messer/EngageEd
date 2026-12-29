import { HOST_KIT, type HostKit } from "@engageed/plugin-sdk/web";
import { inject } from "vue";

/** The host kit the app provides (ADR-015), which the components reach the app's own helpers through. */
export function useHostKit(): HostKit {
	const kit = inject(HOST_KIT);
	if (!kit) {
		throw new Error("The app did not provide the host kit.");
	}
	return kit;
}

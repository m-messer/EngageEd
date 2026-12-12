import { type HostKit, HOST_KIT } from "@engageed/plugin-sdk/web";
import { inject } from "vue";

/**
 * The host kit the app provides (ADR-015). This type's components reach the
 * app's own components and helpers only through it, never by importing them.
 */
export function useHostKit(): HostKit {
	const kit = inject(HOST_KIT);
	if (!kit) {
		throw new Error("The app did not provide the host kit.");
	}
	return kit;
}

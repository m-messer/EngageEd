/*
 * PLUGIN_CHECKER_HOSTS (ADR-016): the hosts an installed plugin's checker
 * settings may name in a URL. The API and the worker read it here, and check
 * settings with the same rule, so a setting one of them takes the other does
 * too.
 */

/**
 * Reads PLUGIN_CHECKER_HOSTS: host names or IP addresses between commas,
 * each exactly as a URL's hostname writes it (an IPv6 address in brackets),
 * kept in lower case. Empty text allows no host.
 *
 * A mistake stops the process. The message gives the entry's place, never the
 * entry, as the other lists of the configuration do.
 */
export function parseCheckerHosts(text: string): string[] {
	if (text.trim() === "") {
		return [];
	}
	const hosts: string[] = [];
	for (const [index, entry] of text.split(",").entries()) {
		const refuse = (reason: string): never => {
			throw new Error(`Invalid environment variables: PLUGIN_CHECKER_HOSTS (entry ${index + 1} ${reason})`);
		};
		const host = entry.trim().toLowerCase();
		if (host === "") {
			return refuse("is empty");
		}
		if (host.includes("*") || host.startsWith(".")) {
			return refuse("is a pattern; list each host by its whole name");
		}
		if (!isHostAlone(host)) {
			return refuse("is not a host name or IP address alone, without a scheme, user, port or path");
		}
		if (hosts.includes(host)) {
			return refuse("lists a host twice");
		}
		hosts.push(host);
	}
	return hosts;
}

/** Whether text is a host and nothing else, written as a URL would write it back. */
function isHostAlone(host: string): boolean {
	const text = `http://${host}/`;
	if (!URL.canParse(text)) {
		return false;
	}
	const url = new URL(text);
	return url.hostname === host && url.port === "" && url.username === "" && url.password === "" && url.href === text;
}

/**
 * The key of the first setting whose value is a URL, one that parses with a
 * host, naming a host that is not among `hosts`, or undefined when there is
 * none. Hosts match whole and in any case, on any port. The value itself is
 * never given back, since it may hold a password.
 */
export function keyNamingDisallowedHost(settings: Readonly<Record<string, string>>, hosts: readonly string[]): string | undefined {
	for (const [key, value] of Object.entries(settings)) {
		if (!URL.canParse(value)) {
			continue;
		}
		const url = new URL(value);
		if (url.host !== "" && !hosts.includes(url.hostname.toLowerCase())) {
			return key;
		}
	}
	return undefined;
}

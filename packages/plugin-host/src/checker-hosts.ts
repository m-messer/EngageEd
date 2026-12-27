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

/** Why a setting may not be used: its URL names a host that is not allowed, or is of a scheme other than http or https. */
export type CheckerSettingRefusal = { key: string; reason: "host" | "scheme" };

/** The schemes whose URLs a setting may hold. */
const ALLOWED_SCHEMES = ["http:", "https:"];

/** The schemes the URL parser always reads as naming a place, with or without slashes after the colon. */
const SPECIAL_SCHEMES = ["http:", "https:", "ws:", "wss:", "ftp:", "file:"];

/**
 * The first setting that may not be used, by its key and why, or undefined
 * when every one may. The value itself is never given back, since it may hold
 * a password. Hosts match whole and in any case, on any port.
 *
 * A value is a URL when it parses as one and either its scheme is one the
 * parser always reads as naming a place or a slash follows its colon. A URL
 * that names a host must name an allowed one, and a URL must be http or
 * https. A value that is no URL but is written as a host and a port, digits
 * after its last colon and perhaps a path after them, must name an allowed
 * host too. Anything else with a colon, such as `user:secret` or a URN, names
 * no place and is taken.
 *
 * This guards against a mistake in the settings, not against the plugin: its
 * code is trusted, and may follow redirects or resolve a name to any address.
 */
export function disallowedCheckerSetting(
	settings: Readonly<Record<string, string>>,
	hosts: readonly string[],
): CheckerSettingRefusal | undefined {
	for (const [key, value] of Object.entries(settings)) {
		const reason = refusalOf(value, hosts);
		if (reason !== undefined) {
			return { key, reason };
		}
	}
	return undefined;
}

function refusalOf(value: string, hosts: readonly string[]): CheckerSettingRefusal["reason"] | undefined {
	const url = urlOf(value);
	if (url !== undefined) {
		if (url.host !== "" && !hosts.includes(url.hostname.toLowerCase())) {
			return "host";
		}
		return ALLOWED_SCHEMES.includes(url.protocol) ? undefined : "scheme";
	}
	const host = hostOfHostAndPort(value);
	if (host !== undefined && !hosts.includes(host)) {
		return "host";
	}
	return undefined;
}

/** The value as a URL, when it is one by the rule above. */
function urlOf(value: string): URL | undefined {
	if (!URL.canParse(value)) {
		return undefined;
	}
	const url = new URL(value);
	const afterScheme = asTheParserReadsIt(value).slice(url.protocol.length);
	return SPECIAL_SCHEMES.includes(url.protocol) || afterScheme.startsWith("/") ? url : undefined;
}

/**
 * The text the URL parser reads: without the control characters and spaces
 * it drops from the start, and without the tabs and line breaks it drops
 * anywhere. Its scheme then has the length of the protocol it gives back.
 */
function asTheParserReadsIt(value: string): string {
	const characters = [...value].filter((character) => character !== "\t" && character !== "\n" && character !== "\r");
	const start = characters.findIndex((character) => character > " ");
	return start < 0 ? "" : characters.slice(start).join("");
}

/** The host, in lower case, of a value written as a host, a colon, a port of digits alone and perhaps a path; otherwise undefined. */
function hostOfHostAndPort(value: string): string | undefined {
	if (value.includes("://")) {
		return undefined;
	}
	const slash = value.indexOf("/");
	const authority = slash < 0 ? value : value.slice(0, slash);
	const colon = authority.lastIndexOf(":");
	if (colon <= 0 || authority.includes("@")) {
		return undefined;
	}
	const port = authority.slice(colon + 1);
	if (port === "" || ![...port].every((character) => character >= "0" && character <= "9")) {
		return undefined;
	}
	const text = `http://${value}`;
	return URL.canParse(text) ? new URL(text).hostname.toLowerCase() : undefined;
}

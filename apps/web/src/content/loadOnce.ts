/**
 * Wraps a loader so it runs once, however many callers ask at the same time,
 * and every caller shares its promise. A failed load is forgotten, so a later
 * caller tries again.
 */
export function loadOnce<Loaded>(load: () => Promise<Loaded>): () => Promise<Loaded> {
	let loading: Promise<Loaded> | undefined;
	return () => {
		if (!loading) {
			const attempt = load();
			loading = attempt;
			attempt.catch(() => {
				if (loading === attempt) {
					loading = undefined;
				}
			});
		}
		return loading;
	};
}


export function deferred<T>() {
    let resolve!: (value: any) => void;
    const promise = new Promise<any>((res) => { resolve = res });
    return { promise, resolve };
}

/** A signed-in instructor as `authUserSchema` describes them. */
export const instructor = {
    id: "0f8fad5b-d9cb-469f-a165-70867728950e",
    email: "k1234567@kcl.ac.uk",
    displayName: "Ada Lovelace",
};

/** What axios rejects with when the server answers with an error status. */
export function httpError(status: number, data: unknown = undefined, url = "/api/auth/login") {
    return Object.assign(new Error(`Request failed with status code ${status}`), {
        isAxiosError: true,
        config: { url },
        response: { status, data, headers: {} },
    });
}

/** What axios rejects with when no response arrives at all. */
export function networkError(url = "/api/auth/login") {
    return Object.assign(new Error("Network Error"), {
        isAxiosError: true,
        code: "ERR_NETWORK",
        config: { url },
    });
}

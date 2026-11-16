
export function deferred<T>() {
    let resolve!: (value: any) => void;
    const promise = new Promise<any>((res) => { resolve = res });
    return { promise, resolve };
}
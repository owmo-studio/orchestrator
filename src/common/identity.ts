// Temporal names a worker "<process ID>@<host name>" unless told otherwise.
export function getMachineFromIdentity(identity: string): string {
    return withoutSuffix(identity.slice(identity.indexOf('@') + 1));
}

export function withoutSuffix(hostname: string): string {
    return hostname.replace(/\.local$/, '');
}

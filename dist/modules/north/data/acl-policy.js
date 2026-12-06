/** Dataset ACLs are default-deny and an explicit matching DENY always wins. */
export function resolveDatasetAcl(inputs) {
    let allowed = false;
    for (const input of inputs) {
        if (!input.matches)
            continue;
        if (input.effect === "DENY")
            return false;
        allowed = true;
    }
    return allowed;
}

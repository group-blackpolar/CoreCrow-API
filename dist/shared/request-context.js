import { AsyncLocalStorage } from "node:async_hooks";
const storage = new AsyncLocalStorage();
export function withRequestContext(requestId, work, inspection, network, operator) {
    return storage.run(Object.freeze({ requestId, operatorAudited: new Set(), ...(inspection ? { inspection } : {}), ...(network ? { network } : {}), ...(operator ? { operator } : {}) }), work);
}
export function currentRequestId() {
    return storage.getStore()?.requestId;
}
export function currentInspection() {
    return storage.getStore()?.inspection;
}
export function currentNetwork() {
    return storage.getStore()?.network;
}
export function currentOperator() {
    return storage.getStore()?.operator;
}
/** True the first time `key` is seen in this request, so an operator write is audited once per request and organization. */
export function firstOperatorAudit(key) {
    const store = storage.getStore();
    if (!store || store.operatorAudited.has(key))
        return false;
    store.operatorAudited.add(key);
    return true;
}

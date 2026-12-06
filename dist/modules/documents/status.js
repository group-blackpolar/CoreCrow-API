export const documentStatuses = ["DRAFT", "READY", "SENT", "COMPLETED", "CANCELLED"];
/**
 * Workflow. COMPLETED and CANCELLED are terminal, so an issued document can never
 * be silently revived. Content can only change while DRAFT or READY.
 */
const transitions = {
    DRAFT: ["READY", "CANCELLED"],
    READY: ["DRAFT", "SENT", "COMPLETED", "CANCELLED"],
    SENT: ["COMPLETED", "CANCELLED"],
    COMPLETED: [],
    CANCELLED: [],
};
export const canTransition = (from, to) => transitions[from].includes(to);
export const allowedTransitions = (from) => transitions[from];
export const isEditable = (status) => status === "DRAFT" || status === "READY";
/** A document must be finished before it can leave the organization. */
export const isSendable = (status) => status === "READY" || status === "SENT" || status === "COMPLETED";
/** Marking a document SENT is a delivery decision; every other transition is an edit. */
export const permissionForTransition = (to) => (to === "SENT" ? "documents.send" : "documents.update");
export const formatReference = (prefix, sequence) => `${prefix}-${String(sequence).padStart(6, "0")}`;

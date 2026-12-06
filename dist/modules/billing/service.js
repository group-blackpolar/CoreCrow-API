import { fail } from "../../shared/errors.js";
import { transaction } from "../../shared/transaction.js";
import { auditRepository as audit } from "../audit/repository.js";
import { authorize } from "../authorization/service.js";
import { requireOperator } from "../identity/service.js";
import { billingRepository as repo } from "./repository.js";
const BASE_PRICE_MINOR = 1400;
const MEMBER_PRICE_MINOR = 500;
async function estimate(tx, organizationId) {
    // Callers have already authorized the actor for this organization, so creating the default profile is safe.
    const profile = await repo.profile(tx, organizationId) ?? (await repo.ensureProfile(tx, organizationId), await repo.profile(tx, organizationId));
    if (!profile)
        fail(404, "BILLING_PROFILE_NOT_FOUND", "Billing profile not found");
    const { organization, ...publicProfile } = profile;
    const estimateEligible = organization.status === "ACTIVE" && profile.status !== "CLOSED";
    const billableMemberCount = estimateEligible
        ? await repo.billableMembers(tx, organizationId)
        : 0;
    return {
        ...publicProfile,
        billableMemberCount,
        groupsCostMinor: 0,
        estimatedMonthlyMinor: estimateEligible
            ? profile.basePriceMinor + billableMemberCount * profile.memberPriceMinor
            : 0,
    };
}
export const billing = {
    async platformRead(actorId, organizationId) {
        await requireOperator(actorId);
        return transaction((tx) => estimate(tx, organizationId));
    },
    read(actorId, organizationId) {
        return transaction(async (tx) => {
            await authorize(tx, actorId, organizationId, "billing.read");
            return estimate(tx, organizationId);
        });
    },
    updateEmail(actorId, organizationId, billingEmail) {
        return transaction(async (tx) => {
            await authorize(tx, actorId, organizationId, "billing.manage");
            const current = await repo.ensureProfile(tx, organizationId);
            await repo.updateEmail(tx, organizationId, billingEmail?.trim().toLowerCase() ?? null);
            await audit.append(tx, {
                actorId,
                organizationId,
                action: "billing.profile.update",
                targetType: "OrganizationBillingProfile",
                targetId: current.id,
                metadata: { fields: ["billingEmail"] },
            });
            return estimate(tx, organizationId);
        });
    },
    async setStatus(actorId, organizationId, status) {
        await requireOperator(actorId, true);
        return transaction(async (tx) => {
            const current = await repo.ensureProfile(tx, organizationId);
            await repo.updateStatus(tx, organizationId, status);
            await audit.append(tx, {
                actorId,
                organizationId,
                action: "billing.status.update",
                targetType: "OrganizationBillingProfile",
                targetId: current.id,
                metadata: { previousStatus: current.status, status },
            });
            return estimate(tx, organizationId);
        });
    },
    async summary(actorId) {
        await requireOperator(actorId);
        return transaction(async (tx) => {
            const [organizationCount, billableMemberCount, counts] = await Promise.all([
                repo.eligibleProfileCount(tx),
                repo.totalBillableMembers(tx),
                repo.statusCounts(tx),
            ]);
            return {
                currency: "USD",
                basePriceMinor: BASE_PRICE_MINOR,
                memberPriceMinor: MEMBER_PRICE_MINOR,
                groupsCostMinor: 0,
                organizationCount,
                billableMemberCount,
                estimatedMonthlyMinor: estimateMonthlyMinor(organizationCount, billableMemberCount),
                byStatusScope: "ALL_PROFILES",
                byStatus: counts.map((entry) => ({
                    status: entry.status,
                    count: entry._count._all,
                })),
            };
        });
    },
};
export const billingPolicy = {
    currency: "USD",
    basePriceMinor: BASE_PRICE_MINOR,
    memberPriceMinor: MEMBER_PRICE_MINOR,
    groupsCostMinor: 0,
};
/** Single source of truth for the provider-neutral monthly estimate. Both the
 * billing summary and the platform dashboard use it so the formula cannot drift
 * between surfaces. */
export function estimateMonthlyMinor(organizationCount, billableMemberCount, policy = billingPolicy) {
    return (organizationCount * policy.basePriceMinor +
        billableMemberCount * policy.memberPriceMinor);
}

import { groupCoversTag, normalizeGroupName, type EffectiveAccessContext } from "~/lib/groupAuth";

export type ApprovalDecision = "approved" | "rejected";

export interface ApprovalActor {
  sub: string;
  username?: string;
  email?: string;
}

export interface PendingApprovalInfo {
  stepId: string;
  group: string;
  title?: string;
  message?: string;
  disallowSelf?: boolean;
  requestedAt: string;
  requestedBy?: ApprovalActor;
  expiresAt?: string;
}

export interface ApprovalRecord {
  stepId: string;
  group: string;
  decision: ApprovalDecision | "expired";
  decidedBy?: ApprovalActor;
  decidedAt: string;
  comment?: string;
  requestedAt: string;
  requestedBy?: ApprovalActor;
  title?: string;
  message?: string;
}

export interface RunTriggerOrigin {
  source: "dashboard" | "workflow" | "cron" | "api" | "webhook";
  dashboardId?: string;
  dashboardName?: string;
  dashboardDescription?: string;
  buttonId?: string;
  buttonLabel?: string;
  webhookMethod?: string;
}

export interface ApprovalPermissionResult {
  allowed: boolean;
  inGroup: boolean;
  blockedBySelfApproval: boolean;
  reason?: string;
}

/**
 * Evaluate whether `ctx` is authorized to approve or reject a pending workflow step.
 * Supports exact group matches, parent-group inheritance via `groupCoversTag`,
 * global admin access, and optional `disallowSelf` blocking.
 */
export function evaluateApprovalPermission(
  ctx: EffectiveAccessContext | null | undefined,
  pending: PendingApprovalInfo | null | undefined
): ApprovalPermissionResult {
  if (!ctx || !ctx.sub || ctx.sub === "anonymous") {
    return {
      allowed: false,
      inGroup: false,
      blockedBySelfApproval: false,
      reason: "Authentication is required to approve or reject workflow steps.",
    };
  }

  const targetGroup = normalizeGroupName(pending?.group || "");
  if (!targetGroup) {
    return {
      allowed: false,
      inGroup: false,
      blockedBySelfApproval: false,
      reason: "Approval step has no target group configured.",
    };
  }

  const inGroup = Boolean(
    ctx.isAdmin ||
      (ctx.activeGrants || []).some((grant) => groupCoversTag(grant.group, targetGroup))
  );

  if (!inGroup) {
    return {
      allowed: false,
      inGroup: false,
      blockedBySelfApproval: false,
      reason: `Only members of group "${targetGroup}" (or Admins) can decide this approval.`,
    };
  }

  if (
    pending?.disallowSelf === true &&
    pending?.requestedBy?.sub &&
    pending.requestedBy.sub !== "anonymous" &&
    pending.requestedBy.sub === ctx.sub
  ) {
    return {
      allowed: false,
      inGroup: true,
      blockedBySelfApproval: true,
      reason: "Self-approval is disabled for this step. Another member of the group must approve.",
    };
  }

  return {
    allowed: true,
    inGroup: true,
    blockedBySelfApproval: false,
  };
}

/**
 * Compute an ISO-8601 expiration timestamp given `requestedAtIso` and `timeoutMinutes`.
 * Returns `undefined` when no positive timeout is configured.
 */
export function computeApprovalExpiresAt(
  requestedAtIso: string,
  timeoutMinutes?: number | string | null
): string | undefined {
  if (timeoutMinutes === undefined || timeoutMinutes === null || timeoutMinutes === "") {
    return undefined;
  }
  const mins = Number(timeoutMinutes);
  if (!Number.isFinite(mins) || mins <= 0) {
    return undefined;
  }
  const startMs = Date.parse(requestedAtIso);
  if (!Number.isFinite(startMs)) {
    return undefined;
  }
  return new Date(startMs + mins * 60_000).toISOString();
}

/**
 * Determine whether a pending approval has reached or passed its `expiresAt` deadline.
 */
export function isApprovalExpired(
  pending?: PendingApprovalInfo | null,
  nowMs: number = Date.now()
): boolean {
  if (!pending?.expiresAt) return false;
  const expMs = Date.parse(pending.expiresAt);
  return Number.isFinite(expMs) && expMs <= nowMs;
}

/**
 * Determine whether `ctx` is allowed to view historical approval decisions for a workflow run.
 */
export function canUserSeeApprovalHistory(
  ctx: EffectiveAccessContext | null | undefined,
  history: ApprovalRecord[] | undefined
): boolean {
  if (!ctx || !ctx.sub || ctx.sub === "anonymous") return false;
  if (!Array.isArray(history) || history.length === 0) return false;
  if (ctx.isAdmin) return true;

  return history.some((rec) => {
    if (!rec) return false;
    if (rec.decidedBy?.sub && rec.decidedBy.sub === ctx.sub) return true;
    const grp = normalizeGroupName(rec.group || "");
    if (!grp) return false;
    return (ctx.activeGrants || []).some((grant) => groupCoversTag(grant.group, grp));
  });
}

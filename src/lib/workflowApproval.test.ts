import { describe, expect, it } from "bun:test";
import { buildAccessContext } from "~/lib/groupAuth";
import {
  canUserSeeApprovalHistory,
  computeApprovalExpiresAt,
  evaluateApprovalPermission,
  isApprovalExpired,
  type PendingApprovalInfo,
} from "./workflowApproval";

function makePending(overrides: Partial<PendingApprovalInfo> = {}): PendingApprovalInfo {
  return {
    stepId: "step_approve",
    group: "ops.approvers",
    title: "Deploy Production",
    message: "Please review and approve.",
    disallowSelf: false,
    requestedAt: "2026-12-04T12:00:00.000Z",
    requestedBy: { sub: "user_requester", username: "requester" },
    ...overrides,
  };
}

describe("workflowApproval", () => {
  it("allows direct members of the configured group", () => {
    const ctx = buildAccessContext({
      sub: "user_1",
      username: "alice",
      idpRole: "user",
      dbClaims: ["ops.approvers:use"],
    });
    const res = evaluateApprovalPermission(ctx, makePending());
    expect(res).toEqual({
      allowed: true,
      inGroup: true,
      blockedBySelfApproval: false,
    });
  });

  it("allows parent group members via hierarchical inheritance", () => {
    const ctx = buildAccessContext({
      sub: "user_parent",
      username: "bob",
      idpRole: "user",
      dbClaims: ["ops:view"],
    });
    const res = evaluateApprovalPermission(ctx, makePending({ group: "ops.approvers.eu" }));
    expect(res.allowed).toBe(true);
    expect(res.inGroup).toBe(true);
  });

  it("allows global admins regardless of explicit group grant", () => {
    const ctx = buildAccessContext({
      sub: "admin_1",
      username: "rootadmin",
      idpRole: "admin",
    });
    const res = evaluateApprovalPermission(ctx, makePending({ group: "finance.release" }));
    expect(res.allowed).toBe(true);
    expect(res.inGroup).toBe(true);
  });

  it("denies users whose matching group grant is disabled/simulated out", () => {
    const ctx = buildAccessContext({
      sub: "user_sim",
      username: "carol",
      idpRole: "user",
      dbClaims: ["ops.approvers:use"],
      disabledGroups: ["ops.approvers"],
    });
    const res = evaluateApprovalPermission(ctx, makePending());
    expect(res.allowed).toBe(false);
    expect(res.inGroup).toBe(false);
  });

  it("denies users outside the configured group and anonymous callers", () => {
    const outsider = buildAccessContext({
      sub: "user_other",
      username: "dave",
      idpRole: "creator",
      dbClaims: ["marketing:manager"],
    });
    const resOutsider = evaluateApprovalPermission(outsider, makePending());
    expect(resOutsider.allowed).toBe(false);
    expect(resOutsider.inGroup).toBe(false);
    expect(resOutsider.reason).toContain("ops.approvers");

    const anon = buildAccessContext({ sub: "anonymous", idpRole: "viewer" });
    const resAnon = evaluateApprovalPermission(anon, makePending());
    expect(resAnon.allowed).toBe(false);
    expect(resAnon.inGroup).toBe(false);
  });

  it("enforces disallowSelf when requester matches approver", () => {
    const requesterCtx = buildAccessContext({
      sub: "user_requester",
      username: "requester",
      idpRole: "admin",
      dbClaims: ["ops.approvers:manager"],
    });

    const allowedWhenDisabled = evaluateApprovalPermission(
      requesterCtx,
      makePending({ disallowSelf: false })
    );
    expect(allowedWhenDisabled.allowed).toBe(true);
    expect(allowedWhenDisabled.blockedBySelfApproval).toBe(false);

    const blockedWhenEnabled = evaluateApprovalPermission(
      requesterCtx,
      makePending({ disallowSelf: true })
    );
    expect(blockedWhenEnabled.allowed).toBe(false);
    expect(blockedWhenEnabled.inGroup).toBe(true);
    expect(blockedWhenEnabled.blockedBySelfApproval).toBe(true);
  });

  it("computes and evaluates expiration timeouts accurately", () => {
    const baseIso = "2026-12-04T12:00:00.000Z";
    expect(computeApprovalExpiresAt(baseIso, undefined)).toBeUndefined();
    expect(computeApprovalExpiresAt(baseIso, 0)).toBeUndefined();
    expect(computeApprovalExpiresAt(baseIso, -5)).toBeUndefined();

    const expiresAt = computeApprovalExpiresAt(baseIso, 30);
    expect(expiresAt).toBe("2026-12-04T12:30:00.000Z");

    const pending = makePending({ expiresAt });
    expect(isApprovalExpired(pending, Date.parse("2026-12-04T12:29:59.000Z"))).toBe(false);
    expect(isApprovalExpired(pending, Date.parse("2026-12-04T12:30:00.000Z"))).toBe(true);
    expect(isApprovalExpired(makePending({ expiresAt: undefined }), Date.now())).toBe(false);
  });

  it("filters approval history visibility by group grants and decider", () => {
    const opsCtx = buildAccessContext({
      sub: "user_ops",
      idpRole: "user",
      dbClaims: ["ops:use"],
    });
    const otherCtx = buildAccessContext({
      sub: "user_other",
      idpRole: "user",
      dbClaims: ["sales:use"],
    });
    const history = [
      {
        stepId: "s_app",
        group: "ops.approvers",
        decision: "approved" as const,
        decidedBy: { sub: "approver_1", username: "lead" },
        decidedAt: "2026-12-04T12:10:00.000Z",
        requestedAt: "2026-12-04T12:00:00.000Z",
      },
    ];

    expect(canUserSeeApprovalHistory(opsCtx, history)).toBe(true);
    expect(canUserSeeApprovalHistory(otherCtx, history)).toBe(false);
  });
});

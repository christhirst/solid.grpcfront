import { APIEvent } from "@solidjs/start/server";
import { RecordId } from "surrealdb";
import { getAuthUser, getEffectiveAccessContext } from "~/lib/auth";
import { getDb } from "~/lib/db";
import { expireWorkflowApprovalIfNeeded } from "~/lib/workflowEngine";
import {
  canUserSeeApprovalHistory,
  evaluateApprovalPermission,
  isApprovalExpired,
  type ApprovalRecord,
  type PendingApprovalInfo,
  type RunTriggerOrigin,
} from "~/lib/workflowApproval";
import { normalizeId } from "~/lib/dashboard/triggerHelpers";

export async function GET(event: APIEvent) {
  try {
    const user = await getAuthUser(event.request);
    if (!user || !user.sub || user.sub === "anonymous") {
      return Response.json({ success: false, error: "Authentication required." }, { status: 401 });
    }

    const db = await getDb();
    const ctx = await getEffectiveAccessContext(event.request, db);
    const url = new URL(event.request.url);
    const countOnly = url.searchParams.get("countOnly") === "1";
    const includeHistory = url.searchParams.get("includeHistory") === "1";

    let waitingRows: any[] = [];
    try {
      const res: any = await db.query(
        "SELECT id, workflowId, workflowName, status, startTime, triggerOrigin, pendingApproval FROM workflow_run WHERE status = 'waiting_approval' ORDER BY startTime DESC LIMIT 100;"
      );
      waitingRows = Array.isArray(res?.[0]) ? res[0] : [];
    } catch (err: any) {
      if (!err?.message?.includes("does not exist")) throw err;
    }

    const activePending: Array<{
      run: any;
      runDbId: string;
      perm: ReturnType<typeof evaluateApprovalPermission>;
    }> = [];

    for (const row of waitingRows) {
      if (!row || !row.pendingApproval) continue;
      const runDbId = normalizeId(row.id?.toString() || "");
      if (!runDbId) continue;

      if (isApprovalExpired(row.pendingApproval)) {
        try {
          const fullRes = await db.select(new RecordId("workflow_run", runDbId));
          const fullRun = Array.isArray(fullRes) ? fullRes[0] : fullRes;
          if (fullRun && (await expireWorkflowApprovalIfNeeded(db, fullRun))) {
            continue;
          }
        } catch {
          continue;
        }
      }

      const perm = evaluateApprovalPermission(ctx, row.pendingApproval as PendingApprovalInfo);
      if (perm.inGroup) {
        activePending.push({ run: row, runDbId, perm });
      }
    }

    if (countOnly) {
      const actionableCount = activePending.filter((item) => item.perm.allowed).length;
      return Response.json({
        success: true,
        data: {
          pendingCount: actionableCount,
          totalGroupPending: activePending.length,
        },
      });
    }

    // Hydrate dashboard names & descriptions and workflow names if any run is missing cached metadata
    const dashMetaCache = new Map<string, { name?: string; description?: string }>();
    const wfNameCache = new Map<string, string>();

    const getDashboardMeta = async (rawDashId?: string) => {
      const cleanDashId = normalizeId(rawDashId || "");
      if (!cleanDashId) return undefined;
      if (dashMetaCache.has(cleanDashId)) return dashMetaCache.get(cleanDashId);
      try {
        const res = await db.select(new RecordId("dashboard", cleanDashId));
        const doc = Array.isArray(res) ? res[0] : res;
        const meta = doc
          ? {
              name: doc.name ? String(doc.name) : undefined,
              description: doc.description ? String(doc.description) : undefined,
            }
          : {};
        dashMetaCache.set(cleanDashId, meta);
        return meta;
      } catch {
        dashMetaCache.set(cleanDashId, {});
        return {};
      }
    };

    const getWorkflowName = async (rawWfId?: string) => {
      const cleanWfId = normalizeId(rawWfId || "");
      if (!cleanWfId) return undefined;
      if (wfNameCache.has(cleanWfId)) return wfNameCache.get(cleanWfId);
      try {
        const res = await db.select(new RecordId("workflow", cleanWfId));
        const doc = Array.isArray(res) ? res[0] : res;
        const name = doc?.name ? String(doc.name) : "";
        wfNameCache.set(cleanWfId, name);
        return name || undefined;
      } catch {
        wfNameCache.set(cleanWfId, "");
        return undefined;
      }
    };

    const mapOrigin = async (row: any) => {
      const origin = (row.triggerOrigin || {}) as Partial<RunTriggerOrigin>;
      const cleanDashId = normalizeId(origin.dashboardId || "");
      let dashboardName = origin.dashboardName;
      let dashboardDescription = origin.dashboardDescription;
      if (cleanDashId && (!dashboardName || dashboardDescription === undefined)) {
        const meta = await getDashboardMeta(cleanDashId);
        if (!dashboardName && meta?.name) dashboardName = meta.name;
        if (dashboardDescription === undefined && meta?.description !== undefined) {
          dashboardDescription = meta.description;
        }
      }
      const cleanWfId = normalizeId(row.workflowId || "");
      const workflowName = row.workflowName || (await getWorkflowName(cleanWfId)) || cleanWfId || "Workflow";
      return {
        source: origin.source || (cleanDashId ? "dashboard" : "workflow"),
        dashboardId: cleanDashId ? `dashboard:${cleanDashId}` : undefined,
        dashboardName,
        dashboardDescription,
        buttonLabel: origin.buttonLabel,
        workflowId: cleanWfId ? `workflow:${cleanWfId}` : "",
        workflowName,
      };
    };

    const pending = await Promise.all(
      activePending.map(async ({ run, runDbId, perm }) => {
        const meta = await mapOrigin(run);
        return {
          runId: `workflow_run:${runDbId}`,
          workflowId: meta.workflowId,
          workflowName: meta.workflowName,
          status: "waiting_approval" as const,
          startTime: run.startTime,
          source: meta.source,
          dashboardId: meta.dashboardId,
          dashboardName: meta.dashboardName,
          dashboardDescription: meta.dashboardDescription,
          buttonLabel: meta.buttonLabel,
          pendingApproval: run.pendingApproval,
          canAct: perm.allowed,
          blockedBySelfApproval: perm.blockedBySelfApproval,
          blockedReason: perm.allowed ? undefined : perm.reason,
        };
      })
    );

    let history: Array<Record<string, any>> = [];
    if (includeHistory) {
      let histRows: any[] = [];
      try {
        const hRes: any = await db.query(
          "SELECT id, workflowId, workflowName, status, startTime, endTime, triggerOrigin, approvalHistory FROM workflow_run WHERE approvalHistory != NONE AND array::len(approvalHistory) > 0 ORDER BY startTime DESC LIMIT 40;"
        );
        histRows = Array.isArray(hRes?.[0]) ? hRes[0] : [];
      } catch {
        histRows = [];
      }

      const entries: Array<Record<string, any>> = [];
      for (const row of histRows) {
        if (!canUserSeeApprovalHistory(ctx, row.approvalHistory)) continue;
        const meta = await mapOrigin(row);
        const runDbId = normalizeId(row.id?.toString() || "");
        const list = Array.isArray(row.approvalHistory) ? (row.approvalHistory as ApprovalRecord[]) : [];
        for (const rec of list) {
          entries.push({
            runId: `workflow_run:${runDbId}`,
            workflowId: meta.workflowId,
            workflowName: meta.workflowName,
            runStatus: row.status,
            source: meta.source,
            dashboardId: meta.dashboardId,
            dashboardName: meta.dashboardName,
            dashboardDescription: meta.dashboardDescription,
            buttonLabel: meta.buttonLabel,
            ...rec,
          });
        }
      }
      entries.sort((a, b) => Date.parse(b.decidedAt || "") - Date.parse(a.decidedAt || ""));
      history = entries.slice(0, 30);
    }

    return Response.json({
      success: true,
      data: {
        pending,
        history,
        pendingCount: pending.filter((p) => p.canAct).length,
      },
    });
  } catch (err: any) {
    return Response.json(
      { success: false, error: err?.message || "Failed to load approvals." },
      { status: 500 }
    );
  }
}

import { APIEvent } from "@solidjs/start/server";
import { getDb } from "~/lib/db";
import { expireWorkflowApprovalIfNeeded, runWorkflowBackground } from "~/lib/workflowEngine";
import { isApprovalExpired } from "~/lib/workflowApproval";
import { v4 as uuidv4 } from "uuid";
import { RecordId } from "surrealdb";
import { readJsonBody } from "~/lib/requestUtils";
import { buildWorkflowUserContext, getEffectiveAccessContext } from "~/lib/auth";
import { canAccessObject } from "~/lib/groupAuth";
import { canUseWorkflowViaDashboard } from "~/lib/dashboard/dashboardScope";
import { normalizeId } from "~/lib/dashboard/triggerHelpers";
import { validateWorkflowFormPayload } from "~/lib/formValidator";

export async function POST(event: APIEvent) {
  try {
    const id = event.params.id;
    const db = await getDb();
    const ctx = await getEffectiveAccessContext(event.request, db);
    const url = new URL(event.request.url);

    const dbId = (id || "").replace(/^workflow:/, "").replace(/[⟨⟩]/g, "").trim();

    // Read form, dashboard, and optional unsaved draft payload
    let formPayload: Record<string, any> = {};
    let hasFormBody = false;
    let bodyDashboardId = "";
    let workflowDraft: any = null;
    try {
      const body = await readJsonBody(event);
      if (body && body.form && typeof body.form === "object") {
        formPayload = body.form;
        hasFormBody = Object.keys(body.form).length > 0;
      }
      if (body && (body.dashboard || body.dashboardId)) {
        bodyDashboardId = String(body.dashboard || body.dashboardId);
      }
      if (body && body.workflowDraft && typeof body.workflowDraft === "object" && !Array.isArray(body.workflowDraft)) {
        workflowDraft = body.workflowDraft;
      }
    } catch (e) {
      // Ignored
    }

    const dashboardIdParam = url.searchParams.get("dashboard") || bodyDashboardId;
    let workflow: any;
    let directAllowed = false;
    let dashboardAllowed = false;

    if (dbId === "new") {
      if (!ctx.capabilities.canManageWorkflows) {
        return Response.json(
          { success: false, error: "You do not have permission to execute draft workflows." },
          { status: 403 }
        );
      }
      if (!workflowDraft || !Array.isArray(workflowDraft.steps)) {
        return Response.json(
          { success: false, error: "Draft workflow payload is required when running an unsaved workflow." },
          { status: 400 }
        );
      }
      directAllowed = true;
      workflow = {
        ...workflowDraft,
        id: "workflow:new",
        owner: ctx.sub,
      };
    } else {
      let records: any = [];

      try {
        const recordId = new RecordId("workflow", dbId);
        const result = await db.select(recordId);
        records = Array.isArray(result) ? result : result ? [result] : [];
      } catch (e) {
        records = []; // record doesn't exist
      }

      if (!records || records.length === 0 || !records[0]) {
        return new Response(JSON.stringify({ success: false, error: "Workflow not found" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }

      const savedWorkflow = {
        ...(Array.isArray(records) ? records[0] : records),
        id: `workflow:${dbId}`,
      };

      directAllowed =
        ctx.capabilities.canManageWorkflows &&
        canAccessObject(ctx, savedWorkflow, "workflow", "use");
      dashboardAllowed =
        !directAllowed &&
        Boolean(dashboardIdParam) &&
        (await canUseWorkflowViaDashboard(db, ctx, dashboardIdParam, dbId));

      if (!directAllowed && !dashboardAllowed) {
        return Response.json(
          {
            success: false,
            error: "You do not have permission (use) to execute this workflow.",
          },
          { status: 403 }
        );
      }

      if (workflowDraft && !directAllowed) {
        return Response.json(
          {
            success: false,
            error: "Only workflow editors may run unsaved workflow drafts.",
          },
          { status: 403 }
        );
      }

      // Apply unsaved draft overrides in memory without writing back to SurrealDB
      workflow = workflowDraft
        ? {
            ...savedWorkflow,
            ...workflowDraft,
            id: `workflow:${dbId}`,
            owner: savedWorkflow.owner,
          }
        : savedWorkflow;
    }

    if (hasFormBody || Boolean(dashboardIdParam)) {
      const validation = validateWorkflowFormPayload(workflow, undefined, formPayload);
      if (!validation.valid) {
        return new Response(
          JSON.stringify({
            success: false,
            error: validation.firstError || "Form validation failed",
            errors: validation.errors,
          }),
          {
            status: 400,
            headers: { "Content-Type": "application/json" },
          }
        );
      }
    }

    const runId = `workflow_run:${uuidv4()}`;
    const $user = await buildWorkflowUserContext(event.request, db);
    let triggerOrigin: Record<string, any> = { source: dashboardIdParam ? "dashboard" : "workflow" };
    if (dashboardIdParam) {
      const cleanDashId = normalizeId(dashboardIdParam);
      triggerOrigin.dashboardId = `dashboard:${cleanDashId}`;
      try {
        const dashRes = await db.select(new RecordId("dashboard", cleanDashId));
        const dashDoc = Array.isArray(dashRes) ? dashRes[0] : dashRes;
        if (dashDoc) {
          triggerOrigin.dashboardName = String(dashDoc.name || "Untitled Dashboard");
          triggerOrigin.dashboardDescription = String(dashDoc.description || "");
        }
      } catch {}
    }

    // Kick off the background execution!
    runWorkflowBackground(workflow, runId, {
      form: formPayload,
      $user,
      __triggerOrigin: triggerOrigin,
    }).catch(console.error);

    return new Response(JSON.stringify({ success: true, runId }), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err.message }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
}

function truncatePreviewResponse(response: unknown): unknown {
  if (response === undefined) return undefined;
  try {
    const serialized = JSON.stringify(response);
    if (serialized && serialized.length > 4096) {
      return {
        __truncated: true,
        preview: serialized.slice(0, 1024),
        byteLength: serialized.length,
      };
    }
  } catch {
    return String(response).slice(0, 1024);
  }
  return response;
}

function sanitizeRunLogs(logs: any, allowOutputPreview: boolean): any[] {
  if (!Array.isArray(logs)) return [];
  return logs.map((log: any) => {
    const clean: Record<string, any> = {
      stepId: log?.stepId,
      stepType: log?.stepType,
      status: log?.status,
      error: log?.error,
      latencyMs: log?.latencyMs,
      timestamp: log?.timestamp,
    };
    if (allowOutputPreview && log?.response !== undefined) {
      clean.response = truncatePreviewResponse(log.response);
    }
    return clean;
  });
}

export async function GET(event: APIEvent) {
  try {
    const id = event.params.id;
    const url = new URL(event.request.url);
    const parsedLimit = Number.parseInt(url.searchParams.get("limit") || "20", 10);
    const limit = Number.isFinite(parsedLimit) ? Math.min(50, Math.max(1, parsedLimit)) : 20;
    const dashboardIdParam = url.searchParams.get("dashboard") || "";
    const summaryMode = url.searchParams.get("summary") === "1";
    const includeOutputParam = url.searchParams.get("includeOutput") === "1";

    const db = await getDb();
    const ctx = await getEffectiveAccessContext(event.request, db);
    const rawDbId = id.includes(":") ? id.split(":")[1] : id;
    const dbId = rawDbId.replace(/[⟨⟩]/g, "");
    const recordId = new RecordId("workflow", dbId);

    let wf: any = null;
    try {
      const wfRes = await db.select(recordId);
      wf = Array.isArray(wfRes) ? wfRes[0] : wfRes;
    } catch {
      wf = null;
    }
    if (!wf) {
      return Response.json({ success: false, error: "Workflow not found" }, { status: 404 });
    }

    const directAllowed =
      ctx.capabilities.canManageWorkflows &&
      canAccessObject(ctx, wf, "workflow", "view");
    const dashboardAllowed =
      !directAllowed &&
      Boolean(dashboardIdParam) &&
      (await canUseWorkflowViaDashboard(db, ctx, dashboardIdParam, dbId));

    if (!directAllowed && !dashboardAllowed) {
      return Response.json(
        { success: false, error: "You do not have permission to view runs for this workflow." },
        { status: 403 }
      );
    }

    let allowOutputPreview = directAllowed ? includeOutputParam : false;
    if (!directAllowed && dashboardAllowed && includeOutputParam) {
      try {
        const dashRes = await db.select(new RecordId("dashboard", normalizeId(dashboardIdParam)));
        const dashboard = Array.isArray(dashRes) ? dashRes[0] : dashRes;
        const buttons = Array.isArray(dashboard?.buttons) ? dashboard.buttons : [];
        allowOutputPreview = buttons.some(
          (b: any) =>
            normalizeId(b?.workflowId || "") === dbId &&
            b?.pipelineConfig?.showStepOutput === true
        );
      } catch {
        allowOutputPreview = false;
      }
    }

    const wfIdStr = recordId.toString();
    const cleanWfIdStr = `workflow:${dbId}`;
    const ids = Array.from(new Set([recordId, wfIdStr, cleanWfIdStr, dbId]));

    // Get recent runs for this workflow matching RecordId, chevron string, or clean string
    const query =
      "SELECT * OMIT context FROM workflow_run WHERE workflowId IN $ids ORDER BY startTime DESC LIMIT $limit";
    let results: any = [[]];
    try {
      const raw: any = await db.query(query, { ids, limit });
      const shouldSanitize = !directAllowed || summaryMode;
      const rows = (raw[0] || []) as any[];
      for (const r of rows) {
        if (r?.status === "waiting_approval" && isApprovalExpired(r.pendingApproval)) {
          const rId = r.id?.toString().replace(/^workflow_run:/, "").replace(/[⟨⟩]/g, "").trim();
          if (rId) {
            try {
              const fullRes = await db.select(new RecordId("workflow_run", rId));
              const fullRun = Array.isArray(fullRes) ? fullRes[0] : fullRes;
              if (fullRun && (await expireWorkflowApprovalIfNeeded(db, fullRun))) {
                r.status = fullRun.status;
                r.endTime = fullRun.endTime;
                r.pendingApproval = null;
                r.logs = fullRun.logs;
              }
            } catch {}
          }
        }
      }
      results = [
        rows.map((r: any) => ({
          ...r,
          id: r.id?.toString().replace(/[⟨⟩]/g, ""),
          pendingApproval:
            shouldSanitize && r.pendingApproval
              ? {
                  stepId: r.pendingApproval.stepId,
                  group: r.pendingApproval.group,
                  title: r.pendingApproval.title,
                  message: r.pendingApproval.message,
                  requestedAt: r.pendingApproval.requestedAt,
                  expiresAt: r.pendingApproval.expiresAt,
                  disallowSelf: r.pendingApproval.disallowSelf,
                }
              : r.pendingApproval,
          logs: shouldSanitize ? sanitizeRunLogs(r.logs, allowOutputPreview) : r.logs,
        })),
      ];
    } catch (e: any) {
      if (!e.message?.includes("does not exist")) throw e;
    }

    return new Response(JSON.stringify({ success: true, data: results[0] }), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err.message }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
}

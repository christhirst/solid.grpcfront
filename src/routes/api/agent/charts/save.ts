import type { APIEvent } from "@solidjs/start/server";
import { RecordId } from "surrealdb";
import { v4 as uuidv4 } from "uuid";
import { getEffectiveAccessContext } from "~/lib/auth";
import { getDb } from "~/lib/db";
import { canAccessObject } from "~/lib/groupAuth";
import { parseRawEChartsOption } from "~/lib/dashboard/rawECharts";
import { readJsonBody } from "~/lib/requestUtils";

function cleanRecordKey(raw: string, table: string): string {
  return String(raw || "")
    .trim()
    .replace(new RegExp(`^${table}:`), "")
    .replace(/[⟨⟩`]/g, "")
    .trim();
}

function computeNextGridY(buttons: any[]): number {
  let maxBottom = 0;
  for (const btn of buttons) {
    if (!btn || typeof btn !== "object") continue;
    const y = Number.isFinite(Number(btn.y)) ? Number(btn.y) : 0;
    const h = Number.isFinite(Number(btn.h)) && Number(btn.h) > 0 ? Number(btn.h) : 3;
    maxBottom = Math.max(maxBottom, y + h);
  }
  return maxBottom;
}

export async function POST(event: APIEvent) {
  try {
    const db = await getDb();
    const ctx = await getEffectiveAccessContext(event.request, db);

    if (!ctx || ctx.sub === "anonymous") {
      return Response.json(
        { success: false, error: "Sign in to save charts to a dashboard." },
        { status: 401 }
      );
    }
    if (!ctx.capabilities.canEditDashboards) {
      return Response.json(
        { success: false, error: "Your role does not permit editing dashboards." },
        { status: 403 }
      );
    }

    const body = await readJsonBody(event);
    if (!body || typeof body !== "object") {
      return Response.json(
        { success: false, error: "Invalid JSON body." },
        { status: 400 }
      );
    }

    const label = String(body.label || body.title || "AI Chart").trim();
    if (!label) {
      return Response.json(
        { success: false, error: "Chart title/label is required." },
        { status: 400 }
      );
    }

    const isECharts =
      body.kind === "echarts" ||
      String(body.chartType || "").trim().toLowerCase() === "echarts" ||
      body.echartsOption !== undefined ||
      body.echarts_option !== undefined;
    const chartType = isECharts
      ? "echarts"
      : String(body.chartType || "bar").trim().toLowerCase() || "bar";
    const xKey = typeof body.xKey === "string" ? body.xKey.trim() : "";
    const yKey = typeof body.yKey === "string" ? body.yKey.trim() : "";
    const chartSeries = Array.isArray(body.chartSeries) ? body.chartSeries : undefined;
    const data = Array.isArray(body.data) ? body.data : [];
    const sourceQuery =
      typeof body.source?.query === "string" ? body.source.query.trim() : "";
    const sourceDatabase =
      typeof body.source?.database === "string" ? body.source.database.trim() : "";
    const sourceNamespace =
      typeof body.source?.namespace === "string" ? body.source.namespace.trim() : "";
    const sourceConnectionId =
      typeof body.source?.connectionId === "string"
        ? body.source.connectionId.trim()
        : typeof body.source?.connection_id === "string"
          ? body.source.connection_id.trim()
          : "";

    let validatedEChartsOption: Record<string, any> | undefined;
    if (isECharts) {
      const parsed = parseRawEChartsOption(body.echartsOption ?? body.echarts_option);
      if (!parsed.option) {
        return Response.json(
          { success: false, error: parsed.error || "Invalid ECharts 6 option JSON." },
          { status: 400 }
        );
      }
      validatedEChartsOption = parsed.option;
    }

    const useLiveQuery = Boolean(sourceQuery && ctx.capabilities.canManageDatabase);
    if (!isECharts && !useLiveQuery && data.length === 0) {
      return Response.json(
        {
          success: false,
          error: "Chart must contain data rows (or a SurrealQL query for admins).",
        },
        { status: 400 }
      );
    }

    const dashboardIdRaw = typeof body.dashboardId === "string" ? body.dashboardId.trim() : "";
    const dashboardName =
      typeof body.dashboardName === "string" ? body.dashboardName.trim() : "";

    if (!dashboardIdRaw && !dashboardName) {
      return Response.json(
        {
          success: false,
          error: "Select an existing dashboard or enter a new dashboard name.",
        },
        { status: 400 }
      );
    }

    const now = new Date().toISOString();
    let dashKey = "";
    let existingDash: any = null;

    if (dashboardIdRaw) {
      dashKey = cleanRecordKey(dashboardIdRaw, "dashboard");
      const dashRes = await db.select(new RecordId("dashboard", dashKey)).catch(() => null);
      existingDash = Array.isArray(dashRes) ? dashRes[0] : dashRes;
      if (!existingDash) {
        return Response.json(
          { success: false, error: "Selected dashboard was not found." },
          { status: 404 }
        );
      }
      if (!canAccessObject(ctx, existingDash, "dashboard", "write")) {
        return Response.json(
          { success: false, error: "You do not have write permission on this dashboard." },
          { status: 403 }
        );
      }
    }

    // 1. Create backing workflow (2-step live SurrealQL or 1-step static chart)
    const wfKey = uuidv4();
    const workflowId = `workflow:${wfKey}`;
    const steps = useLiveQuery
      ? [
          {
            id: "step_1",
            name: `${label} Query`,
            type: "database",
            category: "source",
            direction: "read",
            databaseName: sourceDatabase,
            ...(sourceNamespace ? { databaseNs: sourceNamespace } : {}),
            ...(sourceConnectionId ? { connectionId: sourceConnectionId } : {}),
            requestBodyTemplate: sourceQuery,
          },
          {
            id: "step_2",
            name: `${label} Chart`,
            type: "chart",
            category: "target",
            sourceStepIds: ["step_1"],
            requestBodyTemplate: "",
            dataPath: "",
            xKey,
            yKey,
            chartType,
            ...(validatedEChartsOption ? { echartsOption: validatedEChartsOption } : {}),
          },
        ]
      : [
          {
            id: "step_1",
            name: `${label} Chart`,
            type: "chart",
            category: "target",
            sourceStepIds: [],
            requestBodyTemplate: isECharts ? "" : JSON.stringify(data),
            dataPath: "",
            xKey,
            yKey,
            chartType,
            ...(validatedEChartsOption ? { echartsOption: validatedEChartsOption } : {}),
          },
        ];

    const graph = useLiveQuery
      ? {
          nodes: [
            { stepId: "step_1", position: { x: 80, y: 140 } },
            { stepId: "step_2", position: { x: 460, y: 140 } },
          ],
          connections: [
            {
              id: `conn_${uuidv4().slice(0, 8)}`,
              source: "step_1",
              target: "step_2",
              sourceOutput: "output",
              targetInput: "input",
            },
          ],
          zoom: 1,
          position: [0, 0],
        }
      : {
          nodes: [{ stepId: "step_1", position: { x: 140, y: 140 } }],
          connections: [],
          zoom: 1,
          position: [0, 0],
        };

    const wfData = {
      name: `Chart: ${label}`,
      description: `Saved from AI Helper (${useLiveQuery ? "live SurrealQL query" : "snapshot data"})`,
      owner: ctx.sub,
      direction: "read",
      visibility: "private",
      tags: Array.isArray(existingDash?.tags) ? existingDash.tags : [],
      steps,
      graph,
      created_at: now,
      updated_at: now,
    };

    await db.query("CREATE $id CONTENT $data;", {
      id: new RecordId("workflow", wfKey),
      data: wfData,
    });

    // 2. Append chart widget to existing or newly created dashboard
    const existingButtons = Array.isArray(existingDash?.buttons) ? existingDash.buttons : [];
    const widgetId = `btn_${uuidv4().replace(/-/g, "").slice(0, 12)}`;
    const width = Math.min(Math.max(Math.floor(Number(body.width) || 6), 1), 12);
    const height = Math.min(Math.max(Math.floor(Number(body.height) || 4), 2), 12);

    const newWidget: Record<string, any> = {
      id: widgetId,
      label,
      widgetType: "chart",
      workflowId,
      color: typeof body.color === "string" && body.color.trim() ? body.color.trim() : "purple",
      chartType,
      xKey,
      yKey,
      dataPath: "",
      streamActive: true,
      x: 0,
      y: computeNextGridY(existingButtons),
      w: width,
      h: height,
    };
    if (chartSeries) {
      newWidget.chartSeries = chartSeries;
    }
    if (validatedEChartsOption) {
      newWidget.echartsOption = validatedEChartsOption;
    }

    const nextButtons = [...existingButtons, newWidget];

    if (existingDash) {
      await db.query(
        "UPDATE $id MERGE { buttons: $buttons, updated_at: $updatedAt };",
        {
          id: new RecordId("dashboard", dashKey),
          buttons: nextButtons,
          updatedAt: now,
        }
      );
    } else {
      dashKey = uuidv4();
      const dashData = {
        name: dashboardName,
        description: "Created from SolidFlow AI Helper",
        owner: ctx.sub,
        isPublic: false,
        tags: [],
        buttons: nextButtons,
        created_at: now,
        updated_at: now,
      };
      await db.query("CREATE $id CONTENT $data;", {
        id: new RecordId("dashboard", dashKey),
        data: dashData,
      });
    }

    return Response.json({
      success: true,
      data: {
        dashboardId: `dashboard:${dashKey}`,
        dashboardUrl: `/dashboards/${dashKey}`,
        widgetId,
        workflowId,
      },
    });
  } catch (err: any) {
    return Response.json(
      { success: false, error: err?.message || "Failed to save chart to dashboard." },
      { status: 500 }
    );
  }
}

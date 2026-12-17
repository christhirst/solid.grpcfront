import { APIEvent } from "@solidjs/start/server";
import { getDb } from "~/lib/db";
import { v4 as uuidv4 } from "uuid";
import { RecordId } from "surrealdb";
import { scheduleWorkflow } from "~/lib/workflowScheduler";
import { getEffectiveAccessContext, getOwnerFromRequest } from "~/lib/auth";
import {
  canAccessObject,
  getObjectPermissions,
  normalizeTagList,
} from "~/lib/groupAuth";
import { readJsonBody } from "~/lib/requestUtils";
import { attachVoteSummaries } from "~/lib/votes";
import { computeWorkflowListEtag, isEtagMatch } from "~/lib/listFingerprint";
import { sanitizeWebhookConfigForClient } from "~/lib/workflowWebhooks";
import { mergePreservedWebhookSecrets } from "~/lib/workflowWebhooks.server";

export async function GET(event: APIEvent) {
  try {
    const db = await getDb();
    const ctx = await getEffectiveAccessContext(event.request, db);
    if (!ctx.capabilities.canManageWorkflows) {
      return Response.json(
        {
          success: false,
          error: "Creator or Admin role is required to view workflows.",
        },
        { status: 403 }
      );
    }
    const url = new URL(event.request.url);
    const q = url.searchParams.get("q")?.trim() || "";

    const etag = await computeWorkflowListEtag(db, ctx, q);
    if (isEtagMatch(event.request, etag)) {
      return new Response(null, {
        status: 304,
        headers: {
          ETag: etag,
          "Cache-Control": "no-cache",
        },
      });
    }

    let workflows: any[] = [];
    try {
      let result;
      if (q) {
        result = await db.query(
          "SELECT * OMIT protoContent, graph FROM workflow WHERE (string::lowercase(name) CONTAINS string::lowercase($q) OR $q INSIDE tags) ORDER BY updated_at DESC",
          { q }
        );
      } else {
        result = await db.query("SELECT * OMIT protoContent, graph FROM workflow ORDER BY updated_at DESC");
      }
      const raw = ((result[0] as any[]) || []).map((w: any) => ({
        ...w,
        id: w.id?.toString().replace(/[⟨⟩]/g, ""),
      }));

      workflows = raw
        .filter((w: any) => canAccessObject(ctx, w, "workflow", "view"))
        .map((w: any) => {
          const { protoContent: _pc, graph: _g, ...restWf } = w;
          const lightSteps = Array.isArray(w.steps)
            ? w.steps.map((s: any) => {
                if (!s || typeof s !== "object") return s;
                const {
                  grpcDescriptorSet: _ds,
                  grpcParsedProto: _pp,
                  protoContent: _spc,
                  ...restStep
                } = s;
                return restStep;
              })
            : w.steps;
          return {
            ...restWf,
            ...(w.webhook ? { webhook: sanitizeWebhookConfigForClient(w.webhook) } : {}),
            steps: lightSteps,
            tags: normalizeTagList(w.tags),
            permissions: getObjectPermissions(ctx, w, "workflow"),
          };
        });

      workflows = await attachVoteSummaries(db, "workflow", workflows, ctx);
    } catch (e: any) {
      if (!e.message?.includes("does not exist")) throw e;
    }

    return new Response(JSON.stringify({ success: true, data: workflows }), {
      headers: {
        "Content-Type": "application/json",
        ETag: etag,
        "Cache-Control": "no-cache",
      },
    });
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err.message }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
}

export async function POST(event: APIEvent) {
  try {
    const db = await getDb();
    const body = await readJsonBody(event);
    const owner = await getOwnerFromRequest(event.request);
    const ctx = await getEffectiveAccessContext(event.request, db);
    if (ctx.sub !== "anonymous" && !ctx.capabilities.canManageWorkflows) {
      return Response.json(
        { success: false, error: "Creator or Admin role is required to create workflows." },
        { status: 403 }
      );
    }

    // Generate ID if not present
    const rawId = body.id || `workflow:${uuidv4()}`;
    const dbId = rawId.includes(":") ? rawId.split(":")[1] : rawId;
    const now = new Date().toISOString();
    const tags = normalizeTagList(body.tags);

    const sanitizedIncomingWebhook = body?.webhook
      ? mergePreservedWebhookSecrets(undefined, body.webhook)
      : undefined;
    const workflow = {
      ...body,
      ...(sanitizedIncomingWebhook ? { webhook: sanitizedIncomingWebhook } : {}),
      description: typeof body.description === "string" ? body.description : "",
      id: rawId,
      owner,
      tags,
      visibility: body.visibility || (tags.length > 0 ? "group" : "private"),
      created_at: body.created_at || now,
      updated_at: now,
    };

    const { id: _, permissions: _p, ...dataWithoutId } = workflow;
    const recordId = new RecordId("workflow", dbId);
    const result = await db.query("CREATE $id CONTENT $data", { id: recordId, data: dataWithoutId });
    const records = Array.isArray(result) ? result[0] || result : result;
    const record = Array.isArray(records) ? records[0] : records;
    if (record) {
      record.id = `workflow:${dbId}`;
      if (record.webhook) {
        record.webhook = sanitizeWebhookConfigForClient(record.webhook);
      }
      record.permissions = getObjectPermissions(ctx, record, "workflow");
      // Schedule the workflow if it has a cron expression
      scheduleWorkflow(record);
    }

    return new Response(JSON.stringify({ success: true, data: record }), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err.message }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
}

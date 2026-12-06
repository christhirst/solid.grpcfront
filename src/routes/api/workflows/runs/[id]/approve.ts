import { APIEvent } from "@solidjs/start/server";
import { getAuthUser, getEffectiveAccessContext } from "~/lib/auth";
import { getDb } from "~/lib/db";
import { decideWorkflowApproval, type ApprovalDecision } from "~/lib/workflowEngine";
import { readJsonBody } from "~/lib/requestUtils";

function normalizeDecision(raw: unknown): ApprovalDecision | null {
  const val = String(raw || "").trim().toLowerCase();
  if (val === "approved" || val === "approve") return "approved";
  if (val === "rejected" || val === "reject") return "rejected";
  return null;
}

export async function POST(event: APIEvent) {
  try {
    const user = await getAuthUser(event.request);
    if (!user || !user.sub || user.sub === "anonymous") {
      return Response.json({ success: false, error: "Authentication required." }, { status: 401 });
    }

    const body = await readJsonBody(event).catch(() => ({} as any));
    const decision = normalizeDecision(body?.decision);
    if (!decision) {
      return Response.json(
        { success: false, error: 'Invalid decision. Expected "approved" or "rejected".' },
        { status: 400 }
      );
    }

    const comment = typeof body?.comment === "string" ? body.comment : undefined;
    const db = await getDb();
    const ctx = await getEffectiveAccessContext(event.request, db);

    const result = await decideWorkflowApproval({
      db,
      runId: event.params.id,
      decision,
      comment,
      ctx,
    });

    if (!result.ok) {
      return Response.json(
        { success: false, error: result.error || "Unable to process approval." },
        { status: result.status }
      );
    }

    return Response.json({
      success: true,
      data: {
        runId: result.run?.id,
        decision: result.decision,
        status: result.runStatus,
      },
    });
  } catch (err: any) {
    return Response.json(
      { success: false, error: err?.message || "Failed to process approval." },
      { status: 500 }
    );
  }
}

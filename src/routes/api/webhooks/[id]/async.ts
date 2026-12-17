import type { APIEvent } from "@solidjs/start/server";
import { executeWebhookRequest } from "~/lib/workflowWebhooks.server";

export async function POST(event: APIEvent) {
  return executeWebhookRequest(event, event.params.id, "async");
}

export async function PUT(event: APIEvent) {
  return executeWebhookRequest(event, event.params.id, "async");
}

export async function GET(event: APIEvent) {
  return executeWebhookRequest(event, event.params.id, "async");
}

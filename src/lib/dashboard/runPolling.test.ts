import { describe, expect, test } from "bun:test";
import { extractRunErrorMessage } from "./runPolling";

describe("extractRunErrorMessage", () => {
  test("extracts the failing step error instead of generic message", () => {
    const run = {
      status: "failed",
      logs: [
        { stepId: "step_1", status: "success", response: { ok: true } },
        {
          stepId: "step_2",
          stepType: "grpc_stream",
          status: "error",
          error:
            "gRPC transport error (DEADLINE_EXCEEDED / 4) calling 127.0.0.1:50051 svc/Watch: Deadline exceeded after 3.000s",
        },
      ],
    };

    expect(extractRunErrorMessage(run)).toContain("DEADLINE_EXCEEDED");
    expect(extractRunErrorMessage(run)).not.toBe("Workflow failed.");
  });

  test("falls back to run.error and then generic message", () => {
    expect(extractRunErrorMessage({ status: "failed", error: "Auth Setup Error", logs: [] })).toBe(
      "Auth Setup Error"
    );
    expect(extractRunErrorMessage({ status: "failed", logs: [] })).toBe("Workflow failed.");
  });
});

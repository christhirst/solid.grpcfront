import { describe, expect, test } from "bun:test";
import {
  SseFrameParser,
  attachPageContextToPrompt,
  parseAgentStreamFrame,
  stripPageContextPrefix,
} from "./aiAgentSse";

describe("aiAgentSse", () => {
  test("SseFrameParser handles split chunks, CRLF, heartbeats, and all agent events", () => {
    const parser = new SseFrameParser();

    const chunk1 = ": heartbeat\n\nevent: run_started\r\ndata: {\"event\":\"run_started\",\"run_id\":\"r1\",";
    const chunk2 = "\"session_id\":\"s1\",\"timestamp\":\"2026-01-01T00:00:00Z\"}\r\n\r\n";
    const chunk3 = "event: tool_call_started\ndata: {\"event\":\"tool_call_started\",\"run_id\":\"r1\",\"session_id\":\"s1\",\"call_id\":\"c1\",\"app_id\":\"a1\",\"app_slug\":\"solid-api\",\"tool_name\":\"ListDashboards\",\"protocol\":\"grpc\",\"arguments\":{},\"timestamp\":\"2026-01-01T00:00:01Z\"}\n\n";
    const chunk4 = "event: completed\ndata: {\"event\":\"completed\",\"run_id\":\"r1\",\"session_id\":\"s1\",\"final_response\":\"Done!\",\"timestamp\":\"2026-01-01T00:00:02Z\"}\n\n";

    expect(parser.push(chunk1)).toEqual([]);

    const frames2 = parser.push(chunk2);
    expect(frames2).toHaveLength(1);
    const evStarted = parseAgentStreamFrame(frames2[0]);
    expect(evStarted?.event).toBe("run_started");
    if (evStarted?.event === "run_started") {
      expect(evStarted.session_id).toBe("s1");
    }

    const frames3 = parser.push(chunk3 + chunk4);
    expect(frames3).toHaveLength(2);
    const evTool = parseAgentStreamFrame(frames3[0]);
    expect(evTool?.event).toBe("tool_call_started");
    if (evTool?.event === "tool_call_started") {
      expect(evTool.app_slug).toBe("solid-api");
      expect(evTool.tool_name).toBe("ListDashboards");
    }

    const evDone = parseAgentStreamFrame(frames3[1]);
    expect(evDone?.event).toBe("completed");
    if (evDone?.event === "completed") {
      expect(evDone.final_response).toBe("Done!");
    }
  });

  test("SseFrameParser supports multi-line data and flush()", () => {
    const parser = new SseFrameParser();
    expect(parser.push("event: failed\ndata: {\"event\":\"failed\",\ndata: \"error\":\"boom\"}")).toEqual([]);
    const flushed = parser.flush();
    expect(flushed).toHaveLength(1);
    expect(flushed[0].event).toBe("failed");
    const parsed = parseAgentStreamFrame(flushed[0]);
    expect(parsed?.event).toBe("failed");
    if (parsed?.event === "failed") {
      expect(parsed.error).toBe("boom");
    }
  });

  test("attachPageContextToPrompt and stripPageContextPrefix round-trip cleanly", () => {
    const wrapped = attachPageContextToPrompt("Summarize this page", {
      path: "/workflows/wf-123",
      title: "Workflow Editor",
      username: "alice",
      role: "admin",
    });

    expect(wrapped).toContain("[SolidFlow Context]");
    expect(wrapped).toContain("path: /workflows/wf-123");
    expect(wrapped).toContain("Summarize this page");

    expect(stripPageContextPrefix(wrapped)).toBe("Summarize this page");
    expect(stripPageContextPrefix("plain prompt")).toBe("plain prompt");
  });
});

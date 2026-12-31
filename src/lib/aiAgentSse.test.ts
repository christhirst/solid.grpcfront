import { describe, expect, test } from "bun:test";
import {
  SseFrameParser,
  attachPageContextToPrompt,
  buildAgentSystemPrompt,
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

  test("parseAgentStreamFrame parses tool_call_progress events", () => {
    const parser = new SseFrameParser();
    const raw =
      'event: tool_call_progress\ndata: {"event":"tool_call_progress","run_id":"r1","session_id":"s1","call_id":"c1","app_id":"a2","app_slug":"ai-agent","tool_name":"ResearchDataset","elapsed_ms":15200,"message":"Running deep web search (15s elapsed)","timestamp":"2026-01-01T00:00:15Z"}\n\n';
    const frames = parser.push(raw);
    expect(frames).toHaveLength(1);
    const parsed = parseAgentStreamFrame(frames[0]);
    expect(parsed?.event).toBe("tool_call_progress");
    if (parsed?.event === "tool_call_progress") {
      expect(parsed.call_id).toBe("c1");
      expect(parsed.app_slug).toBe("ai-agent");
      expect(parsed.tool_name).toBe("ResearchDataset");
      expect(parsed.elapsed_ms).toBe(15200);
      expect(parsed.message).toBe("Running deep web search (15s elapsed)");
    }
  });

  test("buildAgentSystemPrompt emits orchestration instructions and optional page context", () => {
    const basePrompt = buildAgentSystemPrompt();
    expect(basePrompt).toContain("ai-agent");
    expect(basePrompt).toContain("ResearchDataset");
    expect(basePrompt).toContain("StartAutonomousResearch");
    expect(basePrompt).toContain("GetAutonomousResearchStatus");
    expect(basePrompt).toContain("solid-api");
    expect(basePrompt).toContain("BuildChart");
    expect(basePrompt).toContain("AddChartWidget");
    expect(basePrompt).toContain("CreateDashboard");
    expect(basePrompt).toContain("matrix");
    expect(basePrompt).toContain("watermark");
    expect(basePrompt).toContain("spreadsheet");
    expect(basePrompt).toContain("namespace");
    expect(basePrompt).toContain("suggested_query");
    expect(basePrompt).toContain("/dashboards/<id>");
    expect(basePrompt).not.toContain("Current SolidFlow Context:");

    const withContext = buildAgentSystemPrompt({
      path: "/dashboards/main",
      title: "Dashboards",
      username: "alice",
      role: "admin",
    });
    expect(withContext).toContain("Current SolidFlow Context:");
    expect(withContext).toContain("path: /dashboards/main");
    expect(withContext).toContain("page_title: Dashboards");
    expect(withContext).toContain("user: alice");
    expect(withContext).toContain("role: admin");
  });
});

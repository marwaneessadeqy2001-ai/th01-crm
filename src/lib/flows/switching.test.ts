import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeTables } from "./fake-db.test-helper";

const h = vi.hoisted(() => ({
  tables: {} as Record<string, Record<string, unknown>[]>,
  sent: [] as { id: string; what: string; filename?: string }[],
}));

vi.mock("./admin-client", async () => {
  const { createFakeDb } = await import("./fake-db.test-helper");
  return { supabaseAdmin: () => createFakeDb(h.tables as FakeTables) };
});
vi.mock("./meta-send", () => {
  const rec = (what: string, filename?: string) => {
    const id = `wamid.${h.sent.length + 1}`;
    h.sent.push({ id, what, filename });
    return { whatsapp_message_id: id };
  };
  return {
    engineSendText: async (a: { text: string }) => rec(a.text),
    engineSendMedia: async (a: { filename?: string }) => rec("media", a.filename),
    engineSendInteractiveButtons: async (a: { bodyText: string }) => rec(a.bodyText),
    engineSendInteractiveList: async () => rec("list"),
  };
});

import { dispatchInboundToFlows, documentFilename, matchesKeywordTrigger } from "./engine";
import { checkRunTimeout } from "./timeout";
import { validateFlowForActivation } from "./validate";

const flow = (id: string, keyword: string, extra: Record<string, unknown> = {}) => ({
  id,
  account_id: "a1",
  user_id: "u1",
  name: id,
  status: "active",
  trigger_type: "keyword",
  trigger_config: { keywords: [keyword], match_type: "exact", interrupts_active_run: true, ...extra },
  entry_node_id: `${id}-menu`,
  fallback_policy: { on_unknown_reply: "ignore", on_timeout_hours: 24 },
  created_at: id,
});
const menu = (id: string, extra: Record<string, unknown> = {}) => [
  {
    flow_id: id,
    node_key: `${id}-menu`,
    node_type: "send_buttons",
    config: { text: `${id} menu`, buttons: [{ reply_id: `${id}-buy`, title: "Buy", next_node_key: `${id}-pay` }], ...extra },
  },
  { flow_id: id, node_key: `${id}-pay`, node_type: "send_message", config: { text: `${id} pay`, next_node_key: `${id}-end` } },
  { flow_id: id, node_key: `${id}-end`, node_type: "end", config: {} },
];

let n = 0;
const dispatch = (message: Record<string, unknown>) =>
  dispatchInboundToFlows({
    accountId: "a1",
    userId: "u1",
    contactId: "c1",
    conversationId: "v1",
    isFirstInboundMessage: false,
    message: { meta_message_id: `in${++n}`, ...message } as never,
  });
const type = (text: string, extra = {}) => dispatch({ kind: "text", text, ...extra });
const tap = (flowId: string, contextId: string) =>
  dispatch({ kind: "interactive_reply", reply_id: `${flowId}-buy`, reply_title: "Buy", context_message_id: contextId });
const texts = () => h.sent.map((s) => s.what);
const statuses = () => h.tables.flow_runs.map((r) => r.status);

beforeEach(() => {
  h.sent = [];
  h.tables = {
    flows: [flow("one", "ONE"), flow("two", "TWO")],
    flow_nodes: [...menu("one", { reply_wait_minutes: 120 }), ...menu("two")],
    flow_runs: [],
    flow_run_events: [],
    messages: [],
  };
});

describe("switching products", () => {
  it("leaves the running flow when another flow's keyword is typed", async () => {
    await type("ONE");
    await type("TWO");
    expect(texts()).toEqual(["one menu", "two menu"]);
    expect(statuses()).toEqual(["cancelled", "active"]);
  });

  it("does not switch unless the target opted in", async () => {
    h.tables.flows[1] = flow("two", "TWO", { interrupts_active_run: false });
    await type("ONE");
    await type("TWO");
    expect(texts()).toEqual(["one menu"]);
    expect(statuses()).toEqual(["active"]);
  });

  it("never duplicates the run that is already active", async () => {
    await type("ONE");
    await type("ONE");
    expect(texts()).toEqual(["one menu"]);
    expect(statuses()).toEqual(["active"]);
  });

  it("allows re-entry after completion but not from a redelivered message", async () => {
    await type("ONE", { meta_message_id: "first" });
    await tap("one", "wamid.1");
    await type("ONE", { meta_message_id: "first" });
    expect(statuses()).toEqual(["completed"]);
    await type("ONE");
    expect(statuses()).toEqual(["completed", "active"]);
  });
});

describe("stale button replies", () => {
  it("ignores a tap on the prompt of a cancelled flow", async () => {
    await type("ONE");
    await type("TWO");
    const result = await tap("one", "wamid.1");
    expect(result).toMatchObject({ consumed: true, outcome: "stale_reply_ignored" });
    expect(texts()).toEqual(["one menu", "two menu"]);
    expect(statuses()).toEqual(["cancelled", "active"]);
  });

  it("ignores it even when the title or id would match an entry keyword", async () => {
    h.tables.flows[0] = flow("one", "Buy");
    await type("Buy");
    h.tables.flow_runs[0].status = "paused_by_agent";
    expect((await tap("one", "wamid.1")).outcome).toBe("stale_reply_ignored");
    expect(h.tables.flow_runs).toHaveLength(1);
  });

  it("still advances on a tap on the current prompt", async () => {
    await type("ONE");
    await tap("one", "wamid.1");
    expect(texts()).toEqual(["one menu", "one pay"]);
  });
});

describe("per-node wait", () => {
  const age = (minutes: number) => {
    h.tables.flow_runs[0].last_advanced_at = new Date(Date.now() - minutes * 60_000).toISOString();
  };

  it.each([
    [119, ["one menu", "one pay"], "completed"],
    [121, ["one menu"], "timed_out"],
  ])("a tap %i minutes into a 120 minute wait", async (minutes, sent, status) => {
    await type("ONE");
    age(minutes);
    await tap("one", "wamid.1");
    expect(texts()).toEqual(sent);
    expect(statuses()).toEqual([status]);
  });

  it("falls back to the flow timeout when the node sets none", async () => {
    await type("TWO");
    age(23 * 60);
    await tap("two", "wamid.1");
    expect(statuses()).toEqual(["completed"]);
    expect(checkRunTimeout(new Date(0).toISOString(), {}, new Date(3600_000), 30).timedOut).toBe(true);
  });

  it("rejects a non-positive wait at activation", () => {
    const issues = validateFlowForActivation(
      flow("one", "ONE") as never,
      menu("one", { reply_wait_minutes: 0 }) as never,
    );
    expect(issues.map((i) => i.field)).toContain("reply_wait_minutes");
  });
});

describe("keyword matching and filenames", () => {
  it("exact ignores surrounding space and case; contains matches inside a sentence", () => {
    expect(matchesKeywordTrigger(" wa-eps ", { keywords: ["WA-EPS"], match_type: "exact" })).toBe(true);
    expect(matchesKeywordTrigger("hi WA-EPS", { keywords: ["WA-EPS"], match_type: "exact" })).toBe(false);
    expect(matchesKeywordTrigger("hi WA-EPS", { keywords: ["WA-EPS"], match_type: "contains" })).toBe(true);
  });

  it("keeps a custom name and adds the missing extension", async () => {
    expect(documentFilename("معاينة الحزمة", "/api/media/flow-media/x/a.pdf")).toBe("معاينة الحزمة.pdf");
    expect(documentFilename("v2.final.PDF", "/x/a.pdf")).toBe("v2.final.PDF");
    expect(documentFilename("  ", "/x/a.pdf")).toBeUndefined();
    h.tables.flows = [flow("doc", "DOC")];
    h.tables.flow_nodes = [
      { flow_id: "doc", node_key: "doc-menu", node_type: "send_media", config: { media_type: "document", media_url: "/x/a.pdf", filename: "Pack", next_node_key: "doc-end" } },
      { flow_id: "doc", node_key: "doc-end", node_type: "end", config: {} },
    ];
    await type("DOC");
    expect(h.sent[0].filename).toBe("Pack.pdf");
  });
});

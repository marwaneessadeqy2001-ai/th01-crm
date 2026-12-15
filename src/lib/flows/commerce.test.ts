import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeTables } from "./fake-db.test-helper";

const h = vi.hoisted(() => ({
  tables: {} as Record<string, Record<string, unknown>[]>,
  sent: [] as string[],
  read: [] as string[],
  failing: new Set<string>(),
  orders: [] as Record<string, unknown>[],
  orderError: false,
}));

vi.mock("./admin-client", async () => {
  const { createFakeDb } = await import("./fake-db.test-helper");
  return {
    supabaseAdmin: () => {
      const db = createFakeDb(h.tables as FakeTables, h.failing);
      return {
        ...db,
        // As flow_start_run: the run plus the quoted price.
        rpc: async (name: string, args: Record<string, unknown>) => {
          if (name === "order_record_flow_step") {
            h.orders.push(args);
            return { data: null, error: h.orderError ? { message: "down" } : null };
          }
          if (name !== "flow_start_run") return { data: null, error: null };
          const run = { id: "r1", flow_id: "f1", account_id: "a1", user_id: "u1", contact_id: "c1", conversation_id: "v1", status: "active", current_node_key: "menu", vars: {}, reprompt_count: 0, transition_seq: 0 };
          h.tables.flow_runs.push(run);
          return { data: { ...run }, error: null };
        },
        from: (table: string) => {
          h.read.push(table);
          return db.from(table);
        },
      };
    },
  };
});
vi.mock("./meta-send", () => {
  const rec = (text: string) => ({ whatsapp_message_id: `wamid.${h.sent.push(text)}` });
  return {
    engineSendText: async (a: { text: string }) => rec(a.text),
    engineSendMedia: async (a: { caption?: string }) => rec(a.caption ?? "media"),
    engineSendInteractiveButtons: async (a: { bodyText: string }) => rec(a.bodyText),
    engineSendInteractiveList: async () => rec("list"),
  };
});

import { dispatchInboundToFlows } from "./engine";
import { validateFlowForActivation } from "./validate";

const PRODUCT = {
  id: "p1", account_id: "a1", code: "alpha", name: "Alpha", description: null,
  price: 99, currency: "MAD", kind: "ready_made", delivery_mode: "manual", is_active: true,
};
const METHOD = {
  id: "m1", account_id: "a1", product_id: null, code: "bank", label: "Bank",
  instructions: "PAY TO TEST-000", position: 0, is_active: true,
};

const nodes = [
  {
    flow_id: "f1", node_key: "menu", node_type: "send_buttons",
    config: { text: "Price {{product.price}}", buttons: [{ reply_id: "buy", title: "Buy", next_node_key: "pay" }] },
  },
  { flow_id: "f1", node_key: "pay", node_type: "send_message", config: { text: "{{payment.bank}}", next_node_key: "end" } },
  { flow_id: "f1", node_key: "end", node_type: "end", config: {} },
];
const flow = {
  id: "f1", account_id: "a1", user_id: "u1", name: "f1", status: "active", product_id: "p1",
  trigger_type: "keyword", trigger_config: { keywords: ["GO"], match_type: "exact" },
  entry_node_id: "menu", fallback_policy: { on_unknown_reply: "ignore", on_timeout_hours: 24 }, created_at: "1",
};

let n = 0;
const dispatch = (message: Record<string, unknown>, context?: unknown) =>
  dispatchInboundToFlows({
    accountId: "a1", userId: "u1", contactId: "c1", conversationId: "v1",
    isFirstInboundMessage: false,
    message: { meta_message_id: `in${++n}`, ...message } as never,
    ...(context ? { context: context as never } : {}),
  });
const start = () => dispatch({ kind: "text", text: "GO" });
const buy = () => dispatch({ kind: "interactive_reply", reply_id: "buy", reply_title: "Buy" });

beforeEach(() => {
  h.sent = [];
  h.read = [];
  h.failing = new Set();
  h.orders = [];
  h.orderError = false;
  h.tables = {
    flows: [structuredClone(flow)],
    flow_nodes: structuredClone(nodes),
    flow_runs: [],
    flow_run_events: [],
    messages: [],
    conversations: [{ id: "v1", status: "open" }],
    products: [{ ...PRODUCT }],
    payment_methods: [{ ...METHOD }],
  };
});

describe("catalog values in flows", () => {
  it("sends the product price and the payment instructions", async () => {
    await start();
    await buy();
    expect(h.sent).toEqual(["Price 99", "PAY TO TEST-000"]);
    expect(h.tables.flow_runs[0].quote).toEqual({ product_id: "p1", price: 99, currency: "MAD" });
  });

  it("keeps the quoted price when the price changes mid-run", async () => {
    await start();
    h.tables.products[0].price = 120;
    h.tables.flow_nodes[1].config = { text: "Total {{product.price}}", next_node_key: "end" };
    await buy();
    expect(h.sent).toEqual(["Price 99", "Total 99"]);
  });

  it("sends nothing and hands to a person when a value is missing", async () => {
    await start();
    h.tables.payment_methods = [];
    await buy();
    expect(h.sent).toEqual(["Price 99"]);
    expect(h.tables.flow_runs[0].status).toBe("failed");
    expect(h.tables.conversations[0].status).toBe("pending");
  });

  it("fails closed when the catalog cannot be read", async () => {
    h.failing = new Set(["products"]);
    await start();
    expect(h.sent).toEqual([]);
    expect(h.tables.flow_runs[0].status).toBe("failed");
  });

  it("does not read the catalog when it arrived with the message", async () => {
    await dispatch(
      { kind: "text", text: "GO" },
      {
        runs: [], duplicate: false, prompt_run_id: null,
        flows: h.tables.flows, nodes: h.tables.flow_nodes,
        products: [PRODUCT], payment_methods: [METHOD],
      },
    );
    expect(h.sent).toEqual(["Price 99"]);
    expect(h.read).not.toContain("products");
    expect(h.read).not.toContain("payment_methods");
  });

  it("does not read the catalog for a flow that does not use it", async () => {
    h.tables.flows[0].product_id = null;
    h.tables.flow_nodes[0].config = { ...nodes[0].config, text: "Hello" };
    await start();
    expect(h.sent).toEqual(["Hello"]);
    expect(h.read).not.toContain("products");
  });
});

describe("activation check", () => {
  const input = { name: "f", trigger_type: "keyword" as const, trigger_config: { keywords: ["GO"] }, entry_node_id: "menu" };
  const catalog = { products: [PRODUCT as never], paymentMethods: [METHOD as never] };

  it("passes when every placeholder resolves", () => {
    expect(validateFlowForActivation(input, nodes, { catalog, productId: "p1" })).toEqual([]);
  });

  it("blocks an unlinked product and an unknown method", () => {
    const issues = validateFlowForActivation(input, nodes, {
      catalog: { ...catalog, paymentMethods: [] },
      productId: null,
    });
    expect(issues.map((i) => i.node_key)).toEqual(["menu", "pay"]);
  });

  it("checks Meta's limits against the rendered text", () => {
    const long = structuredClone(nodes);
    (long[0].config as { buttons: { title: string }[] }).buttons[0].title = "Buy {{product.name}}";
    const named = { ...catalog, products: [{ ...PRODUCT, name: "A very long product name" } as never] };
    expect(validateFlowForActivation(input, long, { catalog: named, productId: "p1" })).not.toEqual([]);
    // Without the catalog (the builder) a placeholder is not counted as text.
    expect(validateFlowForActivation(input, long)).toEqual([]);
  });
});

describe("order stages from flow steps", () => {
  it("records payment instructions, with the method, after they are sent", async () => {
    await start();
    expect(h.orders).toEqual([]);
    await buy();
    expect(h.orders).toEqual([
      { p_run_id: expect.any(String), p_stage: "payment_info_sent", p_node_key: "pay", p_payment_code: "bank" },
    ]);
  });

  it("records the stage chosen on a step", async () => {
    h.tables.flow_nodes[0].config = { ...(h.tables.flow_nodes[0].config as object), order_stage: "preview_sent" };
    await start();
    expect(h.orders).toMatchObject([{ p_stage: "preview_sent", p_node_key: "menu", p_payment_code: null }]);
  });

  it("records nothing when the message was not sent", async () => {
    await start();
    h.tables.payment_methods = [];
    await buy();
    expect(h.orders).toEqual([]);
  });

  it("records nothing for a flow without a product", async () => {
    h.tables.flows[0].product_id = null;
    h.tables.flow_nodes[0].config = { text: "Menu", order_stage: "preview_sent", buttons: [{ reply_id: "buy", title: "Buy", next_node_key: "pay" }] };
    await start();
    expect(h.orders).toEqual([]);
  });

  it("still completes the reply when order tracking fails", async () => {
    h.orderError = true;
    await start();
    await buy();
    expect(h.sent).toEqual(["Price 99", "PAY TO TEST-000"]);
    expect(h.tables.flow_runs[0].status).toBe("completed");
    expect(h.tables.flow_run_events).toContainEqual(
      expect.objectContaining({ payload: expect.objectContaining({ reason: "order_tracking_failed" }) }),
    );
  });
});

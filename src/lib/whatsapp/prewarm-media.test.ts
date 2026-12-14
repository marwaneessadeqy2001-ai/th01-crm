import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ mode: "live", uploads: [] as string[] }));

vi.mock("@/lib/flows/admin-client", () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      const data =
        table === "flows"
          ? [{ id: "f1", account_id: "11111111-2222-3333-4444-555555555555" }]
          : table === "flow_nodes"
            ? [
                { flow_id: "f1", config: { media_type: "document", media_url: "/api/media/flow-media/account-11111111-2222-3333-4444-555555555555/x.pdf", filename: "G.pdf" } },
                { flow_id: "f1", config: { media_type: "image", media_url: "/api/media/flow-media/account-11111111-2222-3333-4444-555555555555/x.png" } },
              ]
            : { phone_number_id: "pn", access_token: "enc", outbound_mode: h.mode };
      const chain: Record<string, unknown> = {
        then: (resolve: (v: unknown) => void) => resolve({ data, error: null }),
      };
      for (const m of ["select", "eq", "in", "single"]) chain[m] = () => chain;
      return chain;
    },
  }),
}));
vi.mock("./encryption", () => ({ decrypt: () => "tok" }));
vi.mock("./meta-media-cache", () => ({
  resolveMetaMediaId: async (a: { ref: { path: string }; upload: (f: Blob) => Promise<string> }) => {
    await a.upload(new Blob());
    return { id: "m" };
  },
}));
vi.mock("./meta-api", () => ({
  uploadMetaMedia: async (a: { filename: string }) => {
    h.uploads.push(a.filename);
    return "m";
  },
}));

import { prewarmFlowMedia } from "./prewarm-media";

beforeEach(() => {
  h.mode = "live";
  h.uploads = [];
});
afterEach(() => vi.unstubAllEnvs());

describe("prewarmFlowMedia", () => {
  it("uploads only the stored documents of active flows", async () => {
    expect(await prewarmFlowMedia()).toBe(1);
    expect(h.uploads).toEqual(["G.pdf"]);
  });

  it("uploads nothing with the kill switch on", async () => {
    vi.stubEnv("WHATSAPP_OUTBOUND_KILL_SWITCH", "on");
    expect(await prewarmFlowMedia()).toBe(0);
    expect(h.uploads).toEqual([]);
  });

  it("uploads nothing for a receive-only number", async () => {
    h.mode = "shadow";
    expect(await prewarmFlowMedia()).toBe(0);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ACCOUNT = "11111111-2222-3333-4444-555555555555";
const OTHER = "99999999-8888-7777-6666-555555555555";
const LINK = `/api/media/flow-media/account-${ACCOUNT}/1-doc.pdf`;
const BYTES = new Uint8Array([37, 80, 68, 70, 0, 255, 10]);

const h = vi.hoisted(() => ({
  etag: "v1",
  downloads: 0,
  uploads: [] as { pn: string; name: string; bytes: number[]; type: string }[],
  sends: [] as { document: Record<string, string> }[],
  /** Responses to force on the next /messages or /media calls. */
  sendErrors: [] as (Response | Error)[],
  uploadErrors: [] as (Response | Error)[],
}));

vi.mock("@/lib/flows/admin-client", () => ({
  supabaseAdmin: () => ({
    storage: {
      from: () => ({
        info: async () => ({ data: { etag: h.etag }, error: null }),
        download: async () => {
          h.downloads++;
          return { data: new Blob([BYTES], { type: "application/pdf" }), error: null };
        },
      }),
    },
  }),
}));

import { sendMediaMessage } from "./meta-api";
import { clearMetaMediaCache, MEDIA_ID_TTL_MS } from "./meta-media-cache";

beforeEach(() => {
  h.etag = "v1";
  h.downloads = 0;
  h.uploads = [];
  h.sends = [];
  h.sendErrors = [];
  h.uploadErrors = [];
  clearMetaMediaCache();
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/media")) {
      const forced = h.uploadErrors.shift();
      if (forced instanceof Error) throw forced;
      if (forced) return forced;
      const form = init.body as FormData;
      const file = form.get("file") as File;
      h.uploads.push({
        pn: url.split("/").at(-2)!,
        name: file.name,
        bytes: [...new Uint8Array(await file.arrayBuffer())],
        type: file.type,
      });
      return Response.json({ id: `media-${h.uploads.length}` });
    }
    const forced = h.sendErrors.shift();
    if (forced instanceof Error) throw forced;
    if (forced) return forced;
    h.sends.push(JSON.parse(init.body as string));
    return Response.json({ messages: [{ id: "wamid.1" }] });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

const send = (over: Partial<Parameters<typeof sendMediaMessage>[0]> = {}) =>
  sendMediaMessage({
    phoneNumberId: "pn1",
    accessToken: "tok",
    to: "15551230000",
    accountId: ACCOUNT,
    kind: "document",
    link: LINK,
    filename: "Guide.pdf",
    caption: "c",
    ...over,
  });
const metaError = (code: number, message: string, status = 400) =>
  Response.json({ error: { code, message } }, { status });
const ids = () => h.sends.map((s) => s.document.id);

describe("documents sent by Meta media id", () => {
  it("uploads the stored bytes unchanged and sends the id, never a link", async () => {
    await send();
    expect(h.uploads).toEqual([{ pn: "pn1", name: "Guide.pdf", bytes: [...BYTES], type: "application/pdf" }]);
    expect(h.sends[0].document).toEqual({ id: "media-1", filename: "Guide.pdf", caption: "c" });
  });

  it("reuses the id, also across concurrent sends", async () => {
    await Promise.all([send(), send(), send()]);
    await send();
    expect(h.uploads).toHaveLength(1);
    expect(h.downloads).toBe(1);
    expect(ids()).toEqual(["media-1", "media-1", "media-1", "media-1"]);
  });

  it("uploads again for another number, a changed file or an expired id", async () => {
    await send();
    await send({ phoneNumberId: "pn2" });
    h.etag = "v2";
    await send();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + MEDIA_ID_TTL_MS + 1000);
    await send();
    expect(ids()).toEqual(["media-1", "media-2", "media-3", "media-4"]);
  });

  it("re-uploads once when Meta rejects a reused id", async () => {
    await send();
    h.sendErrors = [metaError(131053, "Media upload error")];
    await send();
    expect(ids()).toEqual(["media-1", "media-2"]);
  });

  it("does not resend after a failure that may have delivered or is unrelated", async () => {
    await send();
    for (const failure of [new Error("socket hang up"), metaError(131053, "x", 500), metaError(131047, "Re-engagement")]) {
      h.sendErrors = [failure];
      await expect(send()).rejects.toThrow();
    }
    expect(h.sends).toHaveLength(1);
    expect(h.uploads).toHaveLength(1);
  });

  it("gives up after a fresh id is rejected", async () => {
    h.sendErrors = [metaError(131053, "Media upload error")];
    await expect(send()).rejects.toThrow(/Media upload/);
    expect(h.uploads).toHaveLength(1);
    expect(h.sends).toHaveLength(0);
  });

  it("retries a transient upload failure once and caches nothing on failure", async () => {
    h.uploadErrors = [new Error("reset")];
    await send();
    expect(h.uploads).toHaveLength(1);
    clearMetaMediaCache();
    h.uploadErrors = [metaError(100, "bad file")];
    await expect(send()).rejects.toThrow("bad file");
    await send();
    expect(h.uploads).toHaveLength(2);
  });

  it("uploads nothing while the kill switch is on", async () => {
    vi.stubEnv("WHATSAPP_OUTBOUND_KILL_SWITCH", "on");
    await expect(send()).rejects.toThrow(/kill_switch/);
    expect(h.downloads).toBe(0);
    expect(h.uploads).toHaveLength(0);
  });

  it("refuses another account's file, even after it was cached", async () => {
    await send();
    await expect(send({ accountId: OTHER })).rejects.toThrow(/another account/);
    expect(h.sends).toHaveLength(1);
  });

  it("keeps external links as links", async () => {
    await send({ link: "https://cdn.example.com/a.pdf" });
    expect(h.sends[0].document.link).toBe("https://cdn.example.com/a.pdf");
    expect(h.uploads).toHaveLength(0);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CoexistenceProtectionError,
  getSubscribedApps,
  registerPhoneNumber,
  subscribeWabaToApp,
} from './meta-api';

function okResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function errorResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('registerPhoneNumber', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue(okResponse({ success: true }));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('POSTs to /{phone_number_id}/register with messaging_product + pin', async () => {
    const result = await registerPhoneNumber({
      phoneNumberId: 'PNID_123',
      accessToken: 'tok',
      pin: '123456',
    });
    expect(result).toEqual({ success: true, alreadyRegistered: false });
    const [checkUrl, checkInit] = fetchMock.mock.calls[0];
    expect(checkUrl).toContain('/PNID_123?fields=is_on_biz_app');
    expect(checkInit.method ?? 'GET').toBe('GET');
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toContain('/PNID_123/register');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer tok');
    expect(JSON.parse(init.body)).toEqual({
      messaging_product: 'whatsapp',
      pin: '123456',
    });
  });

  it('treats "already registered" as success (idempotent re-save)', async () => {
    // This is the silent-failure case we're guarding against — Meta
    // returns 400 + "Phone number is already registered" when the
    // number was previously registered to THIS app. From the user's
    // POV that's the desired outcome, surface it as success.
    fetchMock.mockResolvedValueOnce(okResponse({ is_on_biz_app: false })).mockResolvedValueOnce(
      errorResponse(400, {
        error: {
          message: 'Phone number is already registered to this app.',
          code: 133005,
        },
      }),
    );
    const result = await registerPhoneNumber({
      phoneNumberId: 'PNID_123',
      accessToken: 'tok',
      pin: '123456',
    });
    expect(result).toEqual({ success: true, alreadyRegistered: true });
  });

  it("surfaces Meta's PIN-required error verbatim so the UI can show it", async () => {
    fetchMock.mockResolvedValueOnce(okResponse({ is_on_biz_app: false })).mockResolvedValueOnce(
      errorResponse(400, {
        error: {
          message:
            "Two-step verification PIN required. Set one in Meta WhatsApp Manager → Two-step verification.",
          code: 133007,
        },
      }),
    );
    await expect(
      registerPhoneNumber({
        phoneNumberId: 'P',
        accessToken: 't',
        pin: '000000',
      }),
    ).rejects.toThrow(/Two-step verification PIN required/);
  });

  it('surfaces generic Meta errors as throw', async () => {
    fetchMock.mockResolvedValueOnce(okResponse({ is_on_biz_app: false })).mockResolvedValueOnce(
      errorResponse(500, {
        error: { message: 'Internal Meta error' },
      }),
    );
    await expect(
      registerPhoneNumber({
        phoneNumberId: 'P',
        accessToken: 't',
        pin: '123456',
      }),
    ).rejects.toThrow(/Internal Meta error/);
  });

  it('refuses to /register a number shared with the WhatsApp Business app (Coexistence)', async () => {
    fetchMock.mockResolvedValueOnce(okResponse({ is_on_biz_app: true, platform_type: 'CLOUD_API' }));
    await expect(
      registerPhoneNumber({ phoneNumberId: 'PNID_COEX', accessToken: 'tok', pin: '123456' }),
    ).rejects.toBeInstanceOf(CoexistenceProtectionError);
    // Only the read-only status GET ran; no POST /register.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).not.toContain('/register');
  });

  it('fails closed: does not /register when the Coexistence status cannot be read', async () => {
    fetchMock.mockResolvedValueOnce(errorResponse(500, { error: { message: 'status unavailable' } }));
    await expect(
      registerPhoneNumber({ phoneNumberId: 'P', accessToken: 't', pin: '123456' }),
    ).rejects.toThrow(/status unavailable/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('subscribeWabaToApp', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue(okResponse({ success: true }));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('POSTs to /{waba_id}/subscribed_apps with bearer token', async () => {
    fetchMock.mockResolvedValueOnce(okResponse({ data: [{ id: 'P1', is_on_biz_app: false }] }));
    await subscribeWabaToApp({ wabaId: 'WABA_1', accessToken: 'tok' });
    expect(fetchMock.mock.calls[0][0]).toContain('/WABA_1/phone_numbers?fields=id,is_on_biz_app');
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toContain('/WABA_1/subscribed_apps');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer tok');
  });

  it('throws on non-OK', async () => {
    fetchMock.mockResolvedValueOnce(okResponse({ data: [] })).mockResolvedValueOnce(
      errorResponse(403, { error: { message: 'Insufficient permissions' } }),
    );
    await expect(
      subscribeWabaToApp({ wabaId: 'WABA_1', accessToken: 'tok' }),
    ).rejects.toThrow(/Insufficient permissions/);
  });

  it('refuses to subscribe a WABA whose number is on the WhatsApp Business app', async () => {
    fetchMock.mockResolvedValueOnce(
      okResponse({ data: [{ id: 'P1', is_on_biz_app: false }, { id: 'P2', is_on_biz_app: true }] }),
    );
    await expect(
      subscribeWabaToApp({ wabaId: 'WABA_COEX', accessToken: 'tok' }),
    ).rejects.toBeInstanceOf(CoexistenceProtectionError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).not.toContain('subscribed_apps');
  });

  it('subscribes a Coexistence WABA only when explicitly allow-listed', async () => {
    vi.stubEnv('COEXISTENCE_ALLOW_SUBSCRIBE_WABA_IDS', 'OTHER, WABA_COEX');
    try {
      await subscribeWabaToApp({ wabaId: 'WABA_COEX', accessToken: 'tok' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toContain('/WABA_COEX/subscribed_apps');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('getSubscribedApps', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns the list of subscribed apps', async () => {
    fetchMock.mockResolvedValueOnce(
      okResponse({
        data: [
          {
            whatsapp_business_api_data: {
              id: 'APP1',
              name: 'wacrm',
              link: 'https://example.com/app',
            },
          },
        ],
      }),
    );
    const apps = await getSubscribedApps({
      wabaId: 'WABA_1',
      accessToken: 'tok',
    });
    expect(apps).toHaveLength(1);
    expect(apps[0].whatsapp_business_api_data?.name).toBe('wacrm');
  });

  it('returns empty array when Meta returns no data field', async () => {
    fetchMock.mockResolvedValueOnce(okResponse({}));
    const apps = await getSubscribedApps({
      wabaId: 'WABA_1',
      accessToken: 'tok',
    });
    expect(apps).toEqual([]);
  });

  it('throws on non-OK', async () => {
    fetchMock.mockResolvedValueOnce(
      errorResponse(401, { error: { message: 'Invalid OAuth token' } }),
    );
    await expect(
      getSubscribedApps({ wabaId: 'WABA_1', accessToken: 'tok' }),
    ).rejects.toThrow(/Invalid OAuth token/);
  });
});

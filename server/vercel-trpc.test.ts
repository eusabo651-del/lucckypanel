import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

function makeResponse() {
  return {
    headers: {} as Record<string, string>,
    statusCode: 200,
    body: "",
    setHeader(name: string, value: string) { this.headers[name] = value; },
    end(value: string) { this.body = value; },
  };
}

async function invoke(path: string, input: Record<string, unknown>, cookie = "") {
  const handler = (await import("../api/trpc")).default;
  const res = makeResponse();
  const headers: Record<string, string> = { "x-forwarded-for": "203.0.113.7, 10.0.0.1", "user-agent": "Unit Test Browser" };
  if (cookie) headers.cookie = cookie.split(";")[0];
  await handler({ url: `/api/trpc?path=${encodeURIComponent(path)}`, method: "POST", headers, body: { json: input } }, res);
  return res;
}

function responseData(response: ReturnType<typeof makeResponse>) {
  return JSON.parse(response.body).result.data.json;
}

function apiUrl(input: RequestInfo | URL) {
  return new URL(String(input));
}

const token = "test-only-purpou-sync-token";

describe("Vercel admin login", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("RBXIS_ADMIN_KEY", "correct-admin-key");
    vi.stubEnv("DISCORD_ADMIN_LOGIN_WEBHOOK", "https://discord.com/api/webhooks/123/test-token");
    vi.stubEnv("LICENSES_API_URL", "https://purpou.example/licencas");
    vi.stubEnv("CLEAN_SENSI_SYNC_TOKEN", token);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("notifies Discord only for an incorrect admin key and never includes the submitted key", async () => {
    const res = await invoke("auth.adminLogin", { adminKey: "wrong-admin-key" });
    const fetchMock = vi.mocked(globalThis.fetch);
    expect(res.statusCode).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://discord.com/api/webhooks/123/test-token");
    const payload = JSON.parse(String(init?.body));
    expect(payload.embeds[0].title).toContain("inválida");
    expect(JSON.stringify(payload)).toContain("203.0.113.7");
    expect(JSON.stringify(payload)).not.toContain("wrong-admin-key");
    expect(JSON.stringify(payload)).not.toContain("correct-admin-key");
    expect(payload.allowed_mentions).toEqual({ parse: [] });
  });

  it("does not notify Discord when the admin key is correct", async () => {
    const res = await invoke("auth.adminLogin", { adminKey: "correct-admin-key" });
    expect(res.statusCode).toBe(200);
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it("creates requested keys through one authenticated Purpou import batch", async () => {
    let rows: Record<string, unknown>[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = apiUrl(input);
      if ((init?.method ?? "GET") === "GET") return new Response(JSON.stringify(rows), { status: 200, headers: { "content-type": "application/json" } });
      if (init?.method === "POST" && url.pathname === "/api/import") {
        const payload = JSON.parse(String(init.body)) as Record<string, unknown>[];
        rows = payload.map((record, index) => ({ id: `purpou-${index + 1}`, ...record }));
        return new Response(JSON.stringify({ success: true, count: rows.length, items: rows }), { status: 201, headers: { "content-type": "application/json" } });
      }
      throw new Error(`Unexpected Purpou request: ${init?.method} ${url.pathname}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const login = await invoke("auth.adminLogin", { adminKey: "correct-admin-key" });
    const created = await invoke("admin.createLicense", { username: "batch_test", planId: "monthly", durationValue: 30, durationUnit: "days", quantity: 10 }, login.headers["Set-Cookie"]);
    expect(created.statusCode, created.body).toBe(200);
    const result = responseData(created);
    expect(result.count).toBe(10);
    expect(result.failed).toBe(0);
    expect(result.keys).toHaveLength(10);
    expect(new Set(result.keys.map((key: { accessKey: string }) => key.accessKey)).size).toBe(10);
    expect(result.keys.every((key: { accessKey: string }) => key.accessKey.startsWith("LUCK-monthly-"))).toBe(true);

    const writes = fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(writes).toHaveLength(1);
    const [writeUrl, writeInit] = writes[0];
    expect(apiUrl(writeUrl).pathname).toBe("/api/import");
    expect(new Headers(writeInit?.headers).get("x-api-key")).toBe(token);
    const postedRows = JSON.parse(String(writeInit?.body)) as Array<Record<string, unknown>>;
    expect(postedRows).toHaveLength(10);
    expect(postedRows.every(row => row.type === "monthly" && row.expire === 30 && row.username === "batch_test")).toBe(true);
  });

  it("reports activation only on the first successful user login and updates the same Purpou record", async () => {
    let row: Record<string, unknown> = { id: "101", key: "LUCK-hourly-test", username: "test", used: false, device: "", expire: 1, type: "hourly", createdAt: 1_800_000_000, activatedAt: 0, expiresAt: 0, status: "active", onlineAt: 0, history: [] };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = apiUrl(input);
      if ((init?.method ?? "GET") === "GET") return new Response(JSON.stringify([row]), { status: 200, headers: { "content-type": "application/json" } });
      if (init?.method === "PATCH" && url.pathname === "/licencas/101") {
        row = { ...row, ...JSON.parse(String(init.body)) };
        expect(new Headers(init.headers).get("x-api-key")).toBe(token);
        return new Response(JSON.stringify(row), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`Unexpected Purpou request: ${init?.method} ${url.pathname}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const first = await invoke("auth.login", { accessKey: "LUCK-hourly-test", deviceId: "device-1234" });
    const second = await invoke("auth.login", { accessKey: "LUCK-hourly-test", deviceId: "device-1234" });
    expect(first.statusCode).toBe(200);
    expect(responseData(first).activatedNow).toBe(true);
    expect(second.statusCode).toBe(200);
    expect(responseData(second).activatedNow).toBe(false);
    expect(row).toMatchObject({ used: true, device: "device-1234" });
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH")).toHaveLength(2);
  });

  it("resets only LUCK keys through the atomic protected batch endpoint", async () => {
    let rows: Record<string, unknown>[] = [
      { id: "201", key: "LUCK-daily-one", used: false, device: "", expire: 1, type: "daily", createdAt: 1, activatedAt: 0, expiresAt: 0, status: "active" },
      { id: "202", key: "LUCK-weekly-two", used: true, device: "hwid", expire: 7, type: "weekly", createdAt: 2, activatedAt: 2, expiresAt: 3, status: "active" },
      { id: "203", key: "CLEAN-SENSI-daily-shared", used: false, device: "", expire: 1, type: "daily", createdAt: 3, activatedAt: 0, expiresAt: 0, status: "active" },
    ];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = apiUrl(input);
      const method = init?.method ?? "GET";
      if (method === "GET") return new Response(JSON.stringify(rows), { status: 200, headers: { "content-type": "application/json" } });
      if (method === "POST" && url.pathname === "/api/delete-batch") {
        expect(new Headers(init?.headers).get("x-api-key")).toBe(token);
        const { ids } = JSON.parse(String(init?.body));
        const before = rows.length;
        rows = rows.filter(row => !ids.includes(String(row.id)));
        return new Response(JSON.stringify({ success: true, count: ids.length, deleted: before - rows.length }), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`Unexpected Purpou request: ${method} ${url.pathname}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const login = await invoke("auth.adminLogin", { adminKey: "correct-admin-key" });
    const reset = await invoke("admin.resetAll", { confirm: true }, login.headers["Set-Cookie"]);
    expect(reset.statusCode).toBe(200);
    expect(responseData(reset)).toEqual({ success: true, count: 2 });
    expect(rows.map(row => row.id)).toEqual(["203"]);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(0);
    const [deleteCall] = fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(deleteCall[1]?.body)).ids).toEqual(["201", "202"]);
  });

  it("does not fall back to sequential deletes when Purpou lacks delete-batch", async () => {
    const rows = [{ id: "201", key: "LUCK-daily-one", used: false, device: "", expire: 1, type: "daily", createdAt: 1, activatedAt: 0, expiresAt: 0, status: "active" }];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = apiUrl(input);
      if ((init?.method ?? "GET") === "GET") return new Response(JSON.stringify(rows), { status: 200 });
      if (init?.method === "POST" && url.pathname === "/api/delete-batch") return new Response("not found", { status: 404 });
      throw new Error(`Unexpected Purpou request: ${init?.method} ${url.pathname}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const login = await invoke("auth.adminLogin", { adminKey: "correct-admin-key" });
    const reset = await invoke("admin.resetAll", { confirm: true }, login.headers["Set-Cookie"]);
    expect(reset.statusCode).toBe(404);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(0);
    expect(rows).toHaveLength(1);
  });

  it("keeps login handling functional when the webhook environment variable is absent", async () => {
    vi.stubEnv("DISCORD_ADMIN_LOGIN_WEBHOOK", "");
    const res = await invoke("auth.adminLogin", { adminKey: "wrong-admin-key" });
    expect(res.statusCode).toBe(401);
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});

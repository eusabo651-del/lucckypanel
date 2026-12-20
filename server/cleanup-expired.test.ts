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

function mockPurpou(rows: Record<string, unknown>[]) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if ((init?.method ?? "GET") === "GET" && url.pathname === "/licencas") {
      return new Response(JSON.stringify(rows), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (init?.method === "POST" && url.pathname === "/api/delete-batch") {
      expect(new Headers(init.headers).get("x-api-key")).toBe("unit-test-sync-token");
      const { ids } = JSON.parse(String(init.body));
      const before = rows.length;
      for (let index = rows.length - 1; index >= 0; index--) if (ids.includes(String(rows[index].id))) rows.splice(index, 1);
      return new Response(JSON.stringify({ success: true, count: ids.length, deleted: before - rows.length }), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error(`Unexpected Purpou request: ${init?.method} ${url.pathname}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const complete = (values: Record<string, unknown>) => ({ username: "user", used: false, device: "", expire: 0, type: "daily", createdAt: 0, activatedAt: 0, expiresAt: 0, status: "active", onlineAt: 0, history: [], ...values });

describe("expired-license cleanup cron", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("CRON_SECRET", "unit-test-cron-secret");
    vi.stubEnv("CLEAN_SENSI_SYNC_TOKEN", "unit-test-sync-token");
    vi.stubEnv("LICENSES_API_URL", "https://purpou.example/licencas");
    vi.stubEnv("EXPIRED_LICENSE_CLEANUP_ENABLED", "true");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("requires CRON_SECRET and does not contact Purpou when unauthorized", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const handler = (await import("../api/cleanup-expired")).default;
    const response = makeResponse();
    await handler({ method: "GET", headers: {} }, response);
    expect(response.statusCode).toBe(401);
    expect(JSON.parse(response.body).success).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not contact Purpou or delete anything until cleanup is explicitly enabled", async () => {
    vi.stubEnv("EXPIRED_LICENSE_CLEANUP_ENABLED", "false");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const handler = (await import("../api/cleanup-expired")).default;
    const response = makeResponse();
    await handler({ method: "GET", headers: { authorization: "Bearer unit-test-cron-secret" } }, response);
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ success: true, enabled: false, scanned: 0, deleted: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("deletes records with confirmed expired timestamps and preserves ambiguous, unactivated, valid, and permanent records", async () => {
    const now = Math.floor(Date.now() / 1000);
    const rows = [
      complete({ id: "expired-explicit", key: "LUCK-EXPIRED-EXPLICIT", type: "monthly", expire: 30, activatedAt: now - 31 * 86400, expiresAt: now - 1 }),
      complete({ id: "expired-legacy-hourly", key: "LUCK-EXPIRED-HOURLY", type: "hourly", expire: 1, activatedAt: now - 3601, expiresAt: 0 }),
      complete({ id: "expired-legacy-daily", key: "LUCK-EXPIRED-DAILY", type: "daily", expire: 1, activatedAt: now - 86401, expiresAt: 0 }),
      complete({ id: "expired-legacy-used", key: "LUCK-EXPIRED-LEGACY", type: "daily", expire: 1, used: true, device: "legacy-device", createdAt: now - 2 * 86400, activatedAt: 0, expiresAt: 0 }),
      complete({ id: "unactivated", key: "LUCK-NOT-ACTIVATED", type: "daily", expire: 1, activatedAt: 0, expiresAt: 0 }),
      complete({ id: "still-valid", key: "LUCK-STILL-VALID", type: "monthly", expire: 30, activatedAt: now, expiresAt: now + 29 * 86400 }),
      complete({ id: "permanent", key: "LUCK-PERMANENT", type: "perm", expire: 0, activatedAt: 0, expiresAt: now - 100 }),
      complete({ id: "other-panel", key: "CLEAN-SENSI-EXPIRED", type: "daily", expire: 1, activatedAt: now - 86401, expiresAt: now - 1 }),
    ];
    const fetchMock = mockPurpou(rows);
    const handler = (await import("../api/cleanup-expired")).default;
    const response = makeResponse();
    await handler({ method: "GET", headers: { authorization: "Bearer unit-test-cron-secret" } }, response);
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ success: true, scanned: 7, deleted: 3 });
    expect(rows.map(row => row.id)).toEqual(["expired-legacy-used", "unactivated", "still-valid", "permanent", "other-panel"]);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  });

  it("does not report success or alter records when atomic deletion is rate-limited", async () => {
    const now = Math.floor(Date.now() / 1000);
    const rows = [complete({ id: "expired", key: "LUCK-EXPIRED", type: "hourly", expire: 1, used: true, device: "old-device", createdAt: now - 3601, activatedAt: now - 3601, expiresAt: now - 1 })];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "GET") return new Response(JSON.stringify(rows), { status: 200 });
      return new Response("limited", { status: 429, headers: { "retry-after": "30" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const handler = (await import("../api/cleanup-expired")).default;
    const response = makeResponse();
    await handler({ method: "GET", headers: { authorization: "Bearer unit-test-cron-secret" } }, response);
    expect(response.statusCode).toBe(429);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(response.body).success).toBe(false);
  });

  it("requires Purpou batch-delete support and never falls back to per-ID writes", async () => {
    const now = Math.floor(Date.now() / 1000);
    const rows = [complete({ id: "expired", key: "LUCK-EXPIRED", type: "hourly", expire: 1, used: true, device: "old-device", createdAt: now - 3601, activatedAt: now - 3601, expiresAt: now - 1 })];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "GET") return new Response(JSON.stringify(rows), { status: 200 });
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const handler = (await import("../api/cleanup-expired")).default;
    const response = makeResponse();
    await handler({ method: "GET", headers: { authorization: "Bearer unit-test-cron-secret" } }, response);
    expect(response.statusCode).toBe(503);
    expect(JSON.parse(response.body).error).toContain("/api/delete-batch");
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(0);
    expect(rows).toHaveLength(1);
  });

  it("refuses to perform cleanup when more than 1,000 records are returned", async () => {
    const rows = Array.from({ length: 1001 }, (_, index) => complete({ id: String(index), key: `LUCK-${index}` }));
    const fetchMock = mockPurpou(rows);
    const handler = (await import("../api/cleanup-expired")).default;
    const response = makeResponse();
    await handler({ method: "GET", headers: { authorization: "Bearer unit-test-cron-secret" } }, response);
    expect(response.statusCode).toBe(413);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
  });
});

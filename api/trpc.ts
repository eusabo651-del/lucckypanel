import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import superjson from "superjson";
import {
  createLicenses,
  deleteLicenseById,
  deleteLicensesByIds,
  LicenseApiError,
  licenseRecordToProductLicense,
  listLucckyLicenses as listLicenses,
  updateLicenseById,
  type LicenseRecord,
} from "../server/licenses-api.js";

const ADMIN_KEY = process.env.RBXIS_ADMIN_KEY?.trim() || "LUCKADMIN00";
const SESSION_COOKIE = "rbxis_session_v3";
const secret = () => process.env.RBXIS_SESSION_SECRET || "rbxis-session-secret-change-this-in-vercel";
const encode = (value: string) => Buffer.from(value).toString("base64url");
const sign = (payload: string) => createHmac("sha256", secret()).update(payload).digest("base64url");

type Session = { role: "admin" | "user"; username?: string; accessKey?: string; expiresAt: number };

function tokenForAdmin() {
  const payload = encode(JSON.stringify({ role: "admin", username: ADMIN_KEY, expiresAt: Date.now() + 2_592_000_000 }));
  return `${payload}.${sign(payload)}`;
}

function tokenForUser(key: LicenseRecord) {
  const expiresAt = key.expiresAt ? key.expiresAt * 1000 : Date.now() + 31_536_000_000;
  const payload = encode(JSON.stringify({ role: "user", accessKey: key.key, username: key.key, expiresAt }));
  return `${payload}.${sign(payload)}`;
}

function readSession(req: any): Session | null {
  const authorization = req.headers?.authorization;
  const cookie = req.headers?.cookie ?? "";
  const token = typeof authorization === "string" && authorization.startsWith("Bearer ")
    ? authorization.slice(7).trim()
    : String(cookie).split(";").map((part: string) => part.trim()).find((part: string) => part.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);
  if (!token) return null;
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;
  const expected = sign(payload);
  const a = Buffer.from(expected), b = Buffer.from(signature);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const session = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Session;
    return (session.role === "admin" || session.role === "user") && session.expiresAt > Date.now() ? session : null;
  } catch {
    return null;
  }
}

function readAdminSession(req: any) {
  const session = readSession(req);
  return session?.role === "admin" ? session : null;
}

const listAllLicenses = () => listLicenses();
const asLicense = (value: LicenseRecord) => licenseRecordToProductLicense(value);
const numericId = (value: LicenseRecord) => asLicense(value).id;
function bodyInput(input: any) {
  if (input && typeof input === "object" && input["0"] !== undefined) return input["0"]?.json ?? input["0"] ?? {};
  return input?.json ?? input ?? {};
}
function durationDays(value: number, unit: string) {
  return unit === "hours" ? value / 24 : unit === "days" ? value : unit === "weeks" ? value * 7 : unit === "months" ? value * 30 : value * 365;
}
function addDuration(start: Date, value: number, unit: string) {
  const date = new Date(start);
  if (unit === "hours") date.setTime(date.getTime() + value * 60 * 60 * 1000);
  else if (unit === "days") date.setDate(date.getDate() + value);
  else if (unit === "weeks") date.setDate(date.getDate() + value * 7);
  else if (unit === "months") date.setMonth(date.getMonth() + value);
  else date.setFullYear(date.getFullYear() + value);
  return Math.floor(date.getTime() / 1000);
}
function activationExpirySeconds(type: string, expire: number, activatedAt: number) {
  if (type === "perm") return 0;
  const secondsPerUnit = type === "hourly" ? 60 * 60 : 24 * 60 * 60;
  return activatedAt + Math.max(1, Number(expire) || 1) * secondsPerUnit;
}

async function notifyInvalidAdminLogin(req: any) {
  const webhook = process.env.DISCORD_ADMIN_LOGIN_WEBHOOK?.trim();
  if (!webhook) return;

  let url: URL;
  try {
    url = new URL(webhook);
    if (url.protocol !== "https:" || !["discord.com", "discordapp.com"].includes(url.hostname) || !url.pathname.startsWith("/api/webhooks/")) return;
  } catch {
    return;
  }

  const forwarded = req.headers?.["x-forwarded-for"] ?? req.headers?.["x-real-ip"] ?? "";
  const ip = String(forwarded).split(",")[0].trim().slice(0, 64) || "indisponível";
  const userAgent = String(req.headers?.["user-agent"] ?? "indisponível").replace(/[\r\n]/g, " ").slice(0, 180);
  const timestamp = new Date().toISOString();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2500);

  try {
    await fetch(url.toString(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        embeds: [{
          title: "Tentativa de login administrativo inválida",
          color: 0x777777,
          fields: [
            { name: "Horário (UTC)", value: timestamp, inline: true },
            { name: "IP de origem", value: ip, inline: true },
            { name: "Navegador", value: userAgent },
          ],
          timestamp,
        }],
        allowed_mentions: { parse: [] },
      }),
      signal: controller.signal,
    });
  } catch {
    // A indisponibilidade do webhook nunca deve impedir a resposta de login.
  } finally {
    clearTimeout(timeout);
  }
}

function buildSensitivity(seed: string, device = "") {
  const digest = createHash("sha256").update(seed).digest();
  const n = (index: number) => digest[index] ?? 0;
  const normalized = device.toLowerCase();
  const isOther = normalized.includes("outros");
  const isIos = normalized.includes("iphone") || normalized.includes("iph");
  const isHighEnd = /s24|rog|poco x6|iphone 15|iphone 14|edge 40/.test(normalized);
  const base = isOther ? (isIos ? 134 : 126) : isHighEnd ? 142 : isIos ? 132 : 118;
  const spread = isOther ? 45 : 34;
  const value = (index: number, offset: number) => Math.min(200, Math.max(1, base - offset + (n(index) % spread)));
  return { general: value(0, 0), redDot: value(1, 7), scope2x: value(2, 15), scope4x: value(3, 25), awm: value(4, 37) };
}
function currentUserKey(session: Session, rows: LicenseRecord[]) {
  return rows.find(item => item.key === session.accessKey);
}

function respond(res: any, status: number, value: unknown) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  // httpBatchLink sends even a single mutation as a batch request.
  res.end(JSON.stringify(res.__trpcBatch ? [value] : value));
}
function ok(res: any, value: unknown) { return respond(res, 200, { result: { data: superjson.serialize(value) } }); }
function fail(res: any, status: number, message: string) { return respond(res, status, { error: { json: { message } } }); }

export default async function trpc(req: any, res: any) {
  try {
    const url = new URL(req.url ?? "/api/trpc", `https://${req.headers?.host ?? "localhost"}`);
    res.__trpcBatch = url.searchParams.get("batch") === "1";
    const path = decodeURIComponent(url.searchParams.get("path") ?? url.pathname.replace(/^\/api\/trpc\/?/, ""));
    let input: any = req.body ?? {};
    if (typeof input === "string") input = JSON.parse(input);
    const data = bodyInput(input);

    if (path === "auth.adminLogin") {
      if (String(data.adminKey ?? "").trim() !== ADMIN_KEY) {
        await notifyInvalidAdminLogin(req);
        return fail(res, 401, "Chave administrativa inválida");
      }
      const sessionToken = tokenForAdmin();
      res.setHeader("Set-Cookie", `${SESSION_COOKIE}=${sessionToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`);
      return ok(res, { success: true, username: ADMIN_KEY, sessionToken });
    }

    if (path === "auth.login") {
      const accessKey = String(data.accessKey ?? "").trim();
      const deviceId = String(data.deviceId ?? "").trim().slice(0, 160);
      if (!accessKey || deviceId.length < 8) return fail(res, 400, "Informe uma key válida e permita a identificação do dispositivo");
      const key = (await listAllLicenses()).find(item => item.key === accessKey);
      if (!key) return fail(res, 401, "Key inválida");
      if (key.status === "blocked") return fail(res, 403, "Esta key foi bloqueada pelo administrador");
      if (key.status === "revoked") return fail(res, 403, "Esta key foi revogada");
      if (key.expiresAt && key.expiresAt <= Math.floor(Date.now() / 1000)) return fail(res, 403, "Esta key expirou");
      if (key.device && key.device !== deviceId) return fail(res, 403, "Esta key já está vinculada a outro dispositivo");
      const activatedNow = !key.activatedAt;
      const now = Math.floor(Date.now() / 1000);
      const activatedAt = key.activatedAt || now;
      const expiresAt = key.expiresAt || activationExpirySeconds(key.type, Number(key.expire || 1), activatedAt);
      const updated = await updateLicenseById(key.id ?? "", { device: deviceId, used: true, activatedAt, expiresAt, onlineAt: now });
      const sessionToken = tokenForUser(updated);
      res.setHeader("Set-Cookie", `${SESSION_COOKIE}=${sessionToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`);
      return ok(res, { success: true, username: updated.key, expiresAt: updated.expiresAt ? new Date(updated.expiresAt * 1000) : null, sessionToken, activatedNow });
    }

    if (path === "auth.me") {
      const session = readSession(req);
      if (!session) return ok(res, null);
      if (session.role === "admin") return ok(res, { role: "admin", username: ADMIN_KEY, name: ADMIN_KEY, email: null });
      const key = (await listAllLicenses()).find(item => item.key === session.accessKey);
      if (!key || key.status === "revoked" || key.status === "blocked" || (key.expiresAt && key.expiresAt <= Math.floor(Date.now() / 1000))) return ok(res, null);
      return ok(res, { role: "user", username: key.key, name: key.key, email: null, planId: key.type, expiresAt: key.expiresAt ? new Date(key.expiresAt * 1000) : new Date("2099-12-31T23:59:59Z"), deviceId: key.device || null });
    }

    if (path === "auth.logout") {
      res.setHeader("Set-Cookie", `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
      return ok(res, { success: true });
    }

    if (["generator.generate", "generator.history", "generator.favorites", "generator.toggleFavorite"].includes(path)) {
      const session = readSession(req);
      if (!session || session.role !== "user") return fail(res, 403, "O gerador é exclusivo para usuários");
      const userKey = currentUserKey(session, await listAllLicenses());
      if (!userKey) return fail(res, 403, "A licença não está ativa");
      const license = asLicense(userKey);
      if (license.status !== "active" || license.expiresAt.getTime() <= Date.now()) return fail(res, 403, "A licença não está ativa");
      const history = Array.isArray(userKey.history) ? userKey.history as Array<Record<string, any>> : [];
      if (path === "generator.history" || path === "generator.favorites") return ok(res, history.filter(item => path === "generator.history" || item.favorite));
      if (path === "generator.toggleFavorite") {
        const id = Number(data.historyId);
        const next = history.map(item => item.id === id ? { ...item, favorite: !item.favorite } : item);
        await updateLicenseById(userKey.id ?? "", { history: next });
        return ok(res, { success: true });
      }
      const values = buildSensitivity(`${userKey.key}:${data.operatingSystem}:${data.device}:${data.performance}`, String(data.device ?? ""));
      const record = { id: Date.now(), operatingSystem: data.operatingSystem, device: data.device, performance: data.performance, ...values, favorite: false, createdAt: new Date().toISOString() };
      await updateLicenseById(userKey.id ?? "", { history: [record, ...history].slice(0, 100), onlineAt: Math.floor(Date.now() / 1000) });
      return ok(res, { values, historyId: record.id });
    }

    if (!readAdminSession(req)) return fail(res, 401, "Sessão administrativa inválida");

    if (path === "admin.createLicense") {
      const planId = String(data.planId ?? "daily");
      const durationValue = Number(data.durationValue);
      const durationUnit = String(data.durationUnit ?? "days");
      const quantity = Number(data.quantity ?? 1);
      const username = String(data.username ?? "").trim();
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20) return fail(res, 400, "A quantidade precisa ser de 1 a 20 keys");
      if (username.length < 2 || username.length > 60) return fail(res, 400, "O nome de usuário precisa ter entre 2 e 60 caracteres");
      if (planId === "hourly" && (durationValue !== 1 || durationUnit !== "hours")) return fail(res, 400, "O plano de 1 hora precisa ter duração fixa de 1 hora");
      if (planId === "monthly" && (durationValue !== 30 || durationUnit !== "days")) return fail(res, 400, "O plano de 30 dias tem duração fixa de 30 dias");
      if (planId !== "hourly" && durationUnit === "hours") return fail(res, 400, "A unidade horas é reservada ao plano de 1 hora");
      const type = planId === "hourly" ? "hourly" : planId === "weekly" ? "weekly" : planId === "monthly" ? "monthly" : planId === "yearly" ? "yearly" : planId === "perm" ? "perm" : "daily";
      const expire = type === "perm" ? 0 : type === "hourly" ? durationValue : durationDays(durationValue, durationUnit);
      const now = Math.floor(Date.now() / 1000);
      const records = await createLicenses(Array.from({ length: quantity }, () => ({ username, type, expire, now })));
      const keys = records.map(asLicense);
      return ok(res, { keys, count: keys.length, failed: 0 });
    }

    const raw = await listAllLicenses();
    if (path === "admin.licenses") return ok(res, raw.map(asLicense));
    if (path === "admin.stats") {
      const licenses = raw.map(asLicense);
      return ok(res, { totalLicenses: licenses.length, activeLicenses: licenses.filter(item => item.status === "active").length, revokedLicenses: licenses.filter(item => item.status === "revoked").length, blockedLicenses: licenses.filter(item => item.status === "blocked").length, boundDevices: licenses.filter(item => Boolean(item.deviceId)).length });
    }
    if (path === "admin.resetAll") {
      if (data.confirm !== true) return fail(res, 400, "Confirme o reset total antes de excluir as keys");
      const result = await deleteLicensesByIds(raw.map(key => key.id ?? ""));
      return ok(res, { success: true, count: result.count });
    }

    const current = raw.find(value => numericId(value) === Number(data.id));
    if (!current) return fail(res, 404, "Licença não encontrada");
    if (path === "admin.deleteLicense") {
      await deleteLicenseById(current.id ?? "");
      return ok(res, { success: true });
    }

    const patch: Partial<LicenseRecord> = {};
    if (path === "admin.revokeLicense") patch.status = "revoked";
    else if (path === "admin.blockLicense") patch.status = "blocked";
    else if (path === "admin.resetDevice") {
      patch.device = "";
      patch.activatedAt = 0;
      patch.used = false;
      patch.expiresAt = 0;
      patch.onlineAt = 0;
    } else if (path === "admin.extendLicense") {
      const now = Math.floor(Date.now() / 1000);
      const start = current.expiresAt > now ? new Date(current.expiresAt * 1000) : new Date();
      patch.expiresAt = addDuration(start, Number(data.durationValue), String(data.durationUnit));
      patch.status = "active";
    } else if (path === "admin.updateLicense") {
      if (data.status && ["active", "revoked", "blocked"].includes(String(data.status))) patch.status = data.status;
      if (data.planId) {
        const nextType = String(data.planId);
        patch.type = nextType;
        if (nextType === "hourly" && current.type !== "hourly") patch.expire = 1;
        else if (nextType === "weekly") patch.expire = 7;
        else if (nextType === "monthly") patch.expire = 30;
        else if (nextType === "yearly") patch.expire = 365;
        else if (nextType === "perm") patch.expire = 0;
        if (current.activatedAt) patch.expiresAt = activationExpirySeconds(nextType, Number(patch.expire ?? current.expire), current.activatedAt);
      }
      if (data.durationValue && data.durationUnit) {
        patch.expire = (data.planId === "hourly" || (!data.planId && current.type === "hourly")) && data.durationUnit === "hours" ? Number(data.durationValue) : durationDays(Number(data.durationValue), String(data.durationUnit));
        patch.expiresAt = addDuration(new Date(), Number(data.durationValue), String(data.durationUnit));
      }
    } else return fail(res, 404, `Procedure not found: ${path}`);

    return ok(res, asLicense(await updateLicenseById(current.id ?? "", patch)));
  } catch (error: unknown) {
    if (error instanceof LicenseApiError) return fail(res, error.httpStatus, error.message);
    return fail(res, 500, "Internal server error");
  }
}

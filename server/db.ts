import type { InsertProductLicense, InsertSensitivityHistory, InsertUser, ProductLicense } from "../drizzle/schema";
import { activationExpirySeconds, DURATION_UNITS } from "../shared/rbxis";
import {
  createLicenses,
  deleteLicenseById,
  deleteLicensesByIds,
  findLicenseByKey,
  licenseRecordToProductLicense,
  listLucckyLicenses as listLicenses,
  updateLicenseById,
  type LicenseRecord,
} from "./licenses-api";

type DurationUnit = (typeof DURATION_UNITS)[number];
type HistoryRecord = {
  id: number;
  userId: number;
  licenseId: number;
  operatingSystem: "android" | "ios";
  device: string;
  performance: "low" | "medium" | "high";
  general: number;
  redDot: number;
  scope2x: number;
  scope4x: number;
  awm: number;
  favorite: boolean;
  createdAt: string;
};

type PanelLicense = ProductLicense & { used: boolean; history: unknown[] };
const toProductLicense = (record: LicenseRecord) => licenseRecordToProductLicense(record) as PanelLicense;

function planType(planId: string) {
  if (planId === "hour" || planId === "hourly") return "hourly";
  if (planId === "week" || planId === "weekly") return "weekly";
  if (planId === "month" || planId === "monthly") return "monthly";
  if (planId === "year" || planId === "yearly") return "yearly";
  return planId;
}

function expireValue(value: number, unit: DurationUnit, type: string) {
  if (type === "perm") return 0;
  if (type === "hourly") return value;
  if (unit === "hours") return value / 24;
  if (unit === "weeks") return value * 7;
  if (unit === "months") return value * 30;
  if (unit === "years") return value * 365;
  return value;
}

export async function getDb() { return null; }
export async function upsertUser(_user: InsertUser): Promise<void> { return; }
export async function getUserByOpenId(_openId: string) { return undefined; }

export async function createProductLicenses(input: {
  username: string;
  planId: string;
  durationValue: number;
  durationUnit: DurationUnit;
}, quantity = 1) {
  const type = planType(input.planId);
  const records = await createLicenses(Array.from({ length: quantity }, () => ({
    username: input.username,
    type,
    expire: expireValue(input.durationValue, input.durationUnit, type),
  })));
  return records.map(toProductLicense);
}

export async function createProductLicense(input: {
  username: string;
  planId: string;
  durationValue: number;
  durationUnit: DurationUnit;
  expiresAt: Date;
}) {
  const [license] = await createProductLicenses(input, 1);
  return license;
}

export async function getLicenseByCredentials(_username: string, accessKey: string) {
  const key = await findLicenseByKey(accessKey);
  if (!key) return undefined;
  const license = toProductLicense(key);
  return { license, user: { id: license.userId } as any };
}

export async function getActiveLicenseSession(userId: number, licenseId: number) {
  const keys = await listLicenses();
  const key = keys.find(item => {
    const license = toProductLicense(item);
    return license.id === licenseId && license.userId === userId;
  });
  if (!key) return undefined;
  const license = toProductLicense(key);
  if (license.status !== "active" || license.expiresAt.getTime() <= Date.now()) return undefined;
  return { license, user: { id: license.userId } as any };
}

export async function markLicenseLoggedIn(id: number, deviceId: string) {
  const key = (await listLicenses()).find(item => toProductLicense(item).id === id);
  if (!key?.id) return;
  const now = Math.floor(Date.now() / 1000);
  const activatedAt = key.activatedAt || now;
  const expiresAt = key.expiresAt || activationExpirySeconds(key.type, key.expire, activatedAt);
  await updateLicenseById(key.id, { device: deviceId, used: true, activatedAt, expiresAt, onlineAt: now });
}

export async function listProductLicenses() {
  return (await listLicenses()).map(toProductLicense).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

export async function getProductLicense(id: number) {
  const key = (await listLicenses()).find(item => toProductLicense(item).id === id);
  return key ? toProductLicense(key) : undefined;
}

export async function updateProductLicense(id: number, values: Partial<Pick<ProductLicense, "status" | "planId" | "durationValue" | "expiresAt" | "deviceId" | "lastLoginAt">> & { durationUnit?: DurationUnit }) {
  const key = (await listLicenses()).find(item => toProductLicense(item).id === id);
  if (!key?.id) throw new Error("Licença não encontrada");
  const patch: Partial<LicenseRecord> = {};

  if (values.status !== undefined) patch.status = values.status;
  if (values.deviceId !== undefined) {
    patch.device = values.deviceId ?? "";
    if (values.deviceId === null) {
      patch.used = false;
      patch.activatedAt = 0;
      patch.expiresAt = 0;
      patch.onlineAt = 0;
    }
  }
  if (values.lastLoginAt !== undefined) patch.activatedAt = values.lastLoginAt ? Math.floor(new Date(values.lastLoginAt).getTime() / 1000) : 0;
  if (values.expiresAt !== undefined) patch.expiresAt = values.expiresAt ? Math.floor(new Date(values.expiresAt).getTime() / 1000) : 0;

  const nextType = values.planId === undefined ? key.type : planType(values.planId);
  if (values.planId !== undefined) patch.type = nextType;
  if (values.durationValue !== undefined || values.durationUnit !== undefined || values.planId !== undefined) {
    const defaultDuration = nextType === "perm" ? 0 : nextType === "hourly" ? 1 : nextType === "weekly" ? 7 : nextType === "monthly" ? 30 : nextType === "yearly" ? 365 : key.expire;
    const value = values.durationValue ?? (nextType === key.type ? key.expire : defaultDuration);
    const unit = values.durationUnit ?? (nextType === "hourly" ? "hours" : "days");
    patch.expire = expireValue(value, unit, nextType);
    if (values.expiresAt === undefined && key.activatedAt) {
      patch.expiresAt = activationExpirySeconds(nextType, patch.expire, key.activatedAt);
    }
  }

  return toProductLicense(await updateLicenseById(key.id, patch));
}

export async function deleteProductLicense(id: number) {
  const key = (await listLicenses()).find(item => toProductLicense(item).id === id);
  if (!key?.id) throw new Error("Licença não encontrada");
  return deleteLicenseById(key.id);
}

export async function deleteAllProductLicenses() {
  const keys = await listLicenses();
  if (!keys.length) return { success: true as const, count: 0 };
  const result = await deleteLicensesByIds(keys.map(key => key.id ?? ""));
  return { success: true as const, count: result.count };
}

async function keyForUser(userId: number) {
  return (await listLicenses()).find(item => toProductLicense(item).userId === userId);
}

function keyHistory(key: LicenseRecord | undefined): HistoryRecord[] {
  return Array.isArray(key?.history) ? key.history as HistoryRecord[] : [];
}

export async function listHistoryForUser(userId: number, favoritesOnly = false) {
  const history = keyHistory(await keyForUser(userId));
  return history.filter(item => !favoritesOnly || Boolean(item.favorite)).sort((a, b) => new Date(String(b.createdAt)).getTime() - new Date(String(a.createdAt)).getTime());
}

export async function createHistory(values: InsertSensitivityHistory) {
  const key = await keyForUser(Number(values.userId));
  if (!key?.id) throw new Error("Licença não encontrada");
  const history = keyHistory(key);
  const record: HistoryRecord = { ...values, id: Date.now(), favorite: Boolean(values.favorite), createdAt: new Date().toISOString() } as HistoryRecord;
  await updateLicenseById(key.id, { history: [record, ...history].slice(0, 100) });
  return record;
}

export async function toggleHistoryFavorite(userId: number, historyId: number) {
  const key = await keyForUser(userId);
  if (!key?.id) return undefined;
  const history = keyHistory(key);
  const updated = history.map(item => item.id === historyId ? { ...item, favorite: !Boolean(item.favorite) } : item);
  await updateLicenseById(key.id, { history: updated });
  return updated.find(item => item.id === historyId);
}

export async function getAdminStats() {
  const licenses = await listProductLicenses();
  return { total: licenses.length, active: licenses.filter(item => item.status === "active").length, revoked: licenses.filter(item => item.status === "revoked").length, blocked: licenses.filter(item => item.status === "blocked").length };
}

import { invoke } from "@tauri-apps/api/core";

import {
  applyFullLanSyncOverwrite,
  buildCloudLedgerSections,
  collectSyncItemValues,
  createLanSyncPayload,
  CLOUD_LOCAL_ONLY_KEYS,
  CLOUD_REV_INCREMENTAL,
  CLOUD_SYNC_KEYS,
  isSilentWrite,
  LAN_SYNC_KEYS,
  parseCloudLedger,
  notifyConfigMerged,
  parseLanSyncPayload,
  reconcileCloudSync,
  stableConfigFingerprint,
  type CloudLedger,
  type LanSyncPayload
} from "./lanSync";

export const CLOUD_SYNC_FILE_NAME = "config-sync.json";
export const CLOUD_SYNC_DIR = "dtv/";

export const CLOUD_SYNC_SETTINGS_KEY = "dtv_cloud_sync_settings_v1";
export const CLOUD_SYNC_STATE_KEY = "dtv_cloud_sync_state_v1";
export const CLOUD_SYNC_LEDGER_KEY = "dtv_cloud_sync_ledger_v1";

export const CHANGE_TRIGGER_KEYS: readonly string[] = CLOUD_SYNC_KEYS;

export const CHANGE_SYNC_DEBOUNCE_MS = 5_000;

/** 心跳校对的最小周期：哪怕用户把 intervalHours 设成 1 小时，也至少 24 小时才读一次云端。 */
export const HEARTBEAT_MIN_HOURS = 24;

export interface OssSettings {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  accessKeySecret: string;
  objectKey: string;
}

export interface WebDavSettings {
  url: string;
  username: string;
  password: string;
}

export interface CloudSyncSettings {
  provider: "" | "oss" | "webdav";
  oss: OssSettings;
  webdav: WebDavSettings;
  autoSync: boolean;
  intervalHours: number;
}

export interface CloudSyncState {
  lastPushAt: number | null;
  lastPullAt: number | null;
  lastAutoSyncAt: number | null;
  lastChangeSyncAt: number | null;
  localConfigAt: number | null;
  cloudConfigAt: number | null;
  lastConfigFingerprint: string | null;
  lastSyncFingerprint: string | null;
  lastError: string | null;
}

export const DEFAULT_CLOUD_SYNC_SETTINGS: CloudSyncSettings = {
  provider: "",
  oss: {
    endpoint: "https://oss-cn-hangzhou.aliyuncs.com",
    bucket: "",
    accessKeyId: "",
    accessKeySecret: "",
    objectKey: CLOUD_SYNC_DIR
  },
  webdav: { url: "", username: "", password: "" },
  autoSync: false,
  intervalHours: HEARTBEAT_MIN_HOURS
};

export function normalizeOssDir(raw: string): string {
  let dir = raw.trim().replace(/^\/+/, "");
  if (dir.endsWith(CLOUD_SYNC_FILE_NAME)) dir = dir.slice(0, -CLOUD_SYNC_FILE_NAME.length);
  if (!dir.replace(/\//g, "")) return CLOUD_SYNC_DIR;
  return `${dir.replace(/\/+$/, "")}/`;
}

export function normalizeWebdavDir(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return trimmed;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return trimmed;
  let path = url.pathname;
  if (path.endsWith(`/${CLOUD_SYNC_FILE_NAME}`)) path = path.slice(0, -(CLOUD_SYNC_FILE_NAME.length + 1));
  if (!path.replace(/\//g, "")) path = `/${CLOUD_SYNC_DIR}`;
  if (!path.endsWith("/")) path += "/";
  url.pathname = path;
  return url.toString();
}

function normalizeCloudSyncSettings(settings: CloudSyncSettings): CloudSyncSettings {
  return {
    ...settings,
    oss: { ...settings.oss, objectKey: normalizeOssDir(settings.oss.objectKey) },
    webdav: { ...settings.webdav, url: normalizeWebdavDir(settings.webdav.url) }
  };
}

function readJson<T>(key: string): T | null {
  if (typeof window === "undefined" || !window.localStorage) return null;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function loadCloudSyncSettings(): CloudSyncSettings {
  const stored = readJson<Partial<CloudSyncSettings> & { intervalMinutes?: number }>(CLOUD_SYNC_SETTINGS_KEY);
  if (!stored) return { ...DEFAULT_CLOUD_SYNC_SETTINGS, oss: { ...DEFAULT_CLOUD_SYNC_SETTINGS.oss }, webdav: { ...DEFAULT_CLOUD_SYNC_SETTINGS.webdav } };
  let intervalHours =
    typeof stored.intervalHours === "number" && Number.isFinite(stored.intervalHours)
      ? stored.intervalHours
      : typeof stored.intervalMinutes === "number" && Number.isFinite(stored.intervalMinutes)
        ? Math.max(1, Math.round(stored.intervalMinutes / 60))
        : DEFAULT_CLOUD_SYNC_SETTINGS.intervalHours;
  // 显示值与实际行为保持一致：老配置里可能存着 1 小时，但心跳最小周期是 HEARTBEAT_MIN_HOURS。
  intervalHours = Math.max(HEARTBEAT_MIN_HOURS, intervalHours);
  return normalizeCloudSyncSettings({
    ...DEFAULT_CLOUD_SYNC_SETTINGS,
    ...stored,
    intervalHours,
    oss: { ...DEFAULT_CLOUD_SYNC_SETTINGS.oss, ...(stored.oss ?? {}) },
    webdav: { ...DEFAULT_CLOUD_SYNC_SETTINGS.webdav, ...(stored.webdav ?? {}) }
  });
}

export function saveCloudSyncSettings(settings: CloudSyncSettings) {
  if (typeof window === "undefined" || !window.localStorage) return;
  window.localStorage.setItem(CLOUD_SYNC_SETTINGS_KEY, JSON.stringify(normalizeCloudSyncSettings(settings)));
}

export function loadCloudSyncState(): CloudSyncState {
  const stored = readJson<Partial<CloudSyncState> & { lastAutoPushAt?: number | null }>(CLOUD_SYNC_STATE_KEY);
  return {
    lastPushAt: stored?.lastPushAt ?? null,
    lastPullAt: stored?.lastPullAt ?? null,
    lastAutoSyncAt: stored?.lastAutoSyncAt ?? stored?.lastAutoPushAt ?? null,
    lastChangeSyncAt: stored?.lastChangeSyncAt ?? null,
    localConfigAt: stored?.localConfigAt ?? null,
    cloudConfigAt: stored?.cloudConfigAt ?? null,
    lastConfigFingerprint: stored?.lastConfigFingerprint ?? null,
    lastSyncFingerprint: stored?.lastSyncFingerprint ?? null,
    lastError: stored?.lastError ?? null
  };
}

export function saveCloudSyncState(state: CloudSyncState) {
  if (typeof window === "undefined" || !window.localStorage) return;
  window.localStorage.setItem(CLOUD_SYNC_STATE_KEY, JSON.stringify(state));
}

function patchState(patch: Partial<CloudSyncState>): CloudSyncState {
  const next = { ...loadCloudSyncState(), ...patch };
  saveCloudSyncState(next);
  return next;
}

function loadCloudLedger(): CloudLedger {
  return parseCloudLedger(readJson<unknown>(CLOUD_SYNC_LEDGER_KEY));
}

export function saveCloudLedger(ledger: CloudLedger) {
  if (typeof window === "undefined" || !window.localStorage) return;
  try {
    window.localStorage.setItem(CLOUD_SYNC_LEDGER_KEY, JSON.stringify(ledger));
  } catch {
  }
}

function ledgerSeedAt(): number | null {
  const ledger = loadCloudLedger();
  const hasItems = Object.values(ledger.items).some((bucket) => Object.keys(bucket).length > 0);
  if (hasItems) return null;
  return loadCloudSyncState().localConfigAt;
}

export function buildCloudPayload(appVersion?: string | null): LanSyncPayload {
  const base = createLanSyncPayload(window.localStorage, { client: "desktop", appVersion: appVersion ?? null });
  for (const localOnlyKey of CLOUD_LOCAL_ONLY_KEYS) delete base.entries[localOnlyKey];
  const now = Date.now();
  const { ledger, itemAt, deletions } = buildCloudLedgerSections(loadCloudLedger(), collectSyncItemValues(window.localStorage), now, ledgerSeedAt());
  saveCloudLedger(ledger);
  return { ...base, rev: CLOUD_REV_INCREMENTAL, itemAt, deletions };
}

function applyCloudPayload(payload: LanSyncPayload) {
  const now = Date.now();
  // 合并前先按本地现状落一次 ledger：取关/删分组这类本地删除必须先变成墓碑，
  // 否则紧随其后的 pull 合并会把云端旧条目当新增复活（墓碑只在 push 时落盘就晚了）。
  reStampLedger(now);
  const result = reconcileCloudSync(window.localStorage, payload, loadCloudLedger(), now, ledgerSeedAt());
  saveCloudLedger(result.ledger);
  return { changed: result.changed, ...result.stats, now };
}

function reStampLedger(now: number) {
  const { ledger } = buildCloudLedgerSections(loadCloudLedger(), collectSyncItemValues(window.localStorage), now, ledgerSeedAt());
  saveCloudLedger(ledger);
}

function summarizeMerge(stats: { addedItems: number; removedItems: number; replacedItems: number; changedKeys: number; tombstones: number }): string {
  const parts: string[] = [];
  if (stats.addedItems) parts.push(`新增 ${stats.addedItems}`);
  if (stats.replacedItems) parts.push(`覆盖 ${stats.replacedItems}`);
  if (stats.removedItems) parts.push(`删除 ${stats.removedItems}`);
  const detail = parts.length ? parts.join("、") : "没有条目变化";
  return `${detail}；写入 ${stats.changedKeys} 个键，墓碑 ${stats.tombstones} 条`;
}

function cloudLog(msg: string) {
  try {
    void invoke("frontend_log", { msg }).catch(() => {});
  } catch {
  }
}

export async function cloudSyncPush(appVersion?: string | null, remoteExportedAt?: number | null): Promise<string> {
  const settings = loadCloudSyncSettings();
  const pushedFingerprint = configFingerprint();
  const payload = buildCloudPayload(appVersion);
  const message = (await invoke<string>("cloud_sync_push", {
    settings,
    payloadJson: JSON.stringify(payload)
  })) as string;
  const payloadAt = Date.parse(payload.exportedAt);
  const pushedAt = typeof remoteExportedAt === "number" && Number.isFinite(remoteExportedAt)
    ? remoteExportedAt
    : Number.isFinite(payloadAt)
      ? payloadAt
      : Date.now();
  const now = Date.now();
  patchState({
    lastPushAt: now,
    // 本地时间戳必须锚到云端对象自己的 exportedAt：这里若用 Date.now()，localConfigAt 会永远比云端晚一个网络往返，
    // 于是每一轮都被判定成「本机较新」而重复上传。
    localConfigAt: pushedAt,
    lastConfigFingerprint: configFingerprint(),
    lastSyncFingerprint: pushedFingerprint,
    lastError: null
  });
  return message;
}

export async function cloudSyncPull(appVersion?: string | null): Promise<string> {
  const settings = loadCloudSyncSettings();
  const remote = (await invoke<string | null>("cloud_sync_pull", { settings })) as string | null;
  if (!remote) {
    return "远端还没有配置文件，先点「上传到云端」";
  }
  const payload = parseLanSyncPayload(JSON.parse(remote));
  // 空远端保护：远端对象解析成功但条目全空（损坏/被清空的云端文件）而本地有数据时拒绝覆盖，
  // 避免一次手动拉取把本地配置整片删光（onenote 186 / todo 空远端保护同型）。非空的部分缩水照常覆盖。
  if (Object.keys(payload.entries).length === 0 && LAN_SYNC_KEYS.some((key) => window.localStorage.getItem(key) !== null)) {
    throw new Error("云端配置为空，已保留本地数据；如确认要用空云端覆盖，请先在云端上传有效配置。");
  }
  const result = applyFullLanSyncOverwrite(window.localStorage, payload.entries);
  const now = Date.now();
  const cloudAt = Date.parse(payload.exportedAt);
  reStampLedger(now);
  notifyConfigMerged({ appliedKeys: result.appliedKeys, removedKeys: result.removedKeys });
  patchState({
    lastPullAt: now,
    // 手动拉取后本地内容就等于云端那份，时间戳同样锚到云端 exportedAt，避免被后续轮次当成「本机较新」。
    localConfigAt: Number.isFinite(cloudAt) ? cloudAt : now,
    cloudConfigAt: Number.isFinite(cloudAt) ? cloudAt : null,
    lastConfigFingerprint: configFingerprint(),
    lastSyncFingerprint: configFingerprint(),
    lastError: null
  });
  void appVersion;
  return `已从云端完整覆盖：写入 ${result.appliedKeys} 项、删除 ${result.removedKeys} 项`;
}

export async function cloudSyncTest(): Promise<string> {
  const settings = loadCloudSyncSettings();
  return (await invoke<string>("cloud_sync_test", { settings })) as string;
}

function configFingerprint(): string {
  return stableConfigFingerprint(window.localStorage);
}

/** 本地配置内容被改过（指纹变化）时把本地时间戳推到 now，让本机的修改能参与「谁新覆盖谁」。 */
export function refreshLocalConfigTimestamp(): boolean {
  const fingerprint = configFingerprint();
  const state = loadCloudSyncState();
  if (state.lastConfigFingerprint === fingerprint) return false;
  if (state.localConfigAt == null) {
    patchState({ lastConfigFingerprint: fingerprint });
    return false;
  }
  patchState({ localConfigAt: Date.now(), lastConfigFingerprint: fingerprint });
  return true;
}

type CloudSyncReason = "interval" | "change";

async function runCloudSyncPass(appVersion: string | null | undefined, reason: CloudSyncReason): Promise<string | null> {
  const settings = loadCloudSyncSettings();
  if (!settings.provider || !settings.autoSync) return null;

  const entryFingerprint = configFingerprint();
  const lastSyncFingerprint = loadCloudSyncState().lastSyncFingerprint;
  const unchanged = entryFingerprint === lastSyncFingerprint;
  if (reason === "change" && unchanged) {
    cloudLog(`[cloud] skip, 内容与已同步的一致，本轮不发请求, reason: ${reason}, fingerprint: ${entryFingerprint}`);
    return null;
  }
  // 心跳轮即使本地内容没变也要读一次云端，否则收不到别台设备推上去的变更。
  cloudLog(`[cloud] recv, reason: ${reason}, 本地内容与上次同步一致: ${unchanged}, fingerprint: ${entryFingerprint}`);

  const localChanged = refreshLocalConfigTimestamp();
  const seedLocalAt = loadCloudSyncState().localConfigAt;

  try {
    const remote = (await invoke<string | null>("cloud_sync_pull", { settings })) as string | null;
    const now = Date.now();
    const stamp = (extra: Partial<CloudSyncState>) => ({ ...(reason === "interval" ? { lastAutoSyncAt: now } : { lastChangeSyncAt: now }), ...extra });

    if (!remote) {
      await cloudSyncPush(appVersion, null);
      // 刚上传的对象里 exportedAt 就是我们本机内容的落盘时间，云端配置时间直接沿用它，别再取一次 Date.now()。
      patchState(stamp({ cloudConfigAt: loadCloudSyncState().localConfigAt, lastError: null }));
      cloudLog(`[cloud] PUT done, 云端还没有配置文件已首次上传, reason: ${reason}, fingerprint: ${entryFingerprint}`);
      return "云端还没有配置文件，已把本机配置上传";
    }

    const payload = parseLanSyncPayload(JSON.parse(remote));
    const cloudAt = Date.parse(payload.exportedAt);
    const merged = applyCloudPayload(payload);
    if (merged.skippedKeys.length || merged.foldedFolderIds.length) {
      cloudLog(`[cloud] skip, 云端的重复身份没有并入本机, 同昵称不同id的主播: ${merged.skippedKeys.join(", ") || "无"}, 按名字折进本机分组的云端分组: ${merged.foldedFolderIds.join(", ") || "无"}`);
    }
    const nextFingerprint = configFingerprint();
    const seedLocal = seedLocalAt == null ? (Number.isFinite(cloudAt) ? cloudAt : now) : seedLocalAt;
    const localAt = merged.changed || localChanged || seedLocalAt == null ? now : seedLocal;

    patchState(
      stamp({
        lastPullAt: now,
        cloudConfigAt: Number.isFinite(cloudAt) ? cloudAt : null,
        localConfigAt: localAt,
        lastConfigFingerprint: nextFingerprint,
        lastError: null
      })
    );

    if (nextFingerprint === lastSyncFingerprint) {
      cloudLog(`[cloud] skip, 内容与云端一致不需要上传, reason: ${reason}, changedKeys: ${merged.changedKeys}, fingerprint: ${nextFingerprint}`);
      return merged.changed ? `已合并云端配置：${summarizeMerge(merged)}` : "两端配置一致，无需同步";
    }

    await cloudSyncPush(appVersion, Number.isFinite(cloudAt) ? cloudAt : null);
    patchState({ cloudConfigAt: Date.now(), lastError: null });
    cloudLog(`[cloud] PUT done, 内容有变化已上传云端, reason: ${reason}, changedKeys: ${merged.changedKeys}, 新增: ${merged.addedItems}, 覆盖: ${merged.replacedItems}, 删除: ${merged.removedItems}, fingerprint: ${lastSyncFingerprint} -> ${nextFingerprint}`);
    return merged.changed ? `已合并云端配置（${summarizeMerge(merged)}），本机较新已回传云端` : "本机配置更新，已上传云端";
  } catch (error) {
    patchState({ lastError: String((error as any)?.message ?? error) });
    cloudLog(`[cloud] fail, 本轮同步未完成, reason: ${reason}, err: ${String((error as any)?.message ?? error)}`);
    return null;
  }
}

let passInFlight: Promise<string | null> | null = null;

function guardedCloudSyncPass(appVersion: string | null | undefined, reason: CloudSyncReason): Promise<string | null> {
  if (passInFlight) return passInFlight;
  const run = runCloudSyncPass(appVersion, reason).finally(() => {
    passInFlight = null;
  });
  passInFlight = run;
  return run;
}

export async function autoCloudSyncTick(appVersion?: string | null): Promise<string | null> {
  const settings = loadCloudSyncSettings();
  if (!settings.provider || !settings.autoSync) return null;
  refreshLocalConfigTimestamp();
  const state = loadCloudSyncState();
  const intervalMs = Math.max(HEARTBEAT_MIN_HOURS, Math.round(settings.intervalHours)) * 3_600_000;
  if (Date.now() - (state.lastAutoSyncAt ?? 0) < intervalMs) return null;
  return guardedCloudSyncPass(appVersion, "interval");
}

let storageHooksInstalled = false;
const writeListeners = new Set<() => void>();

function notifyConfigWrite(key: string | null | undefined) {
  if (!key || !CHANGE_TRIGGER_KEYS.includes(key)) return;
  // 合并回写是同步自己产生的落盘，不能再当成一次用户改动去触发下一轮同步（否则一次变更要跑两轮、传两次）。
  if (isSilentWrite(key)) return;
  for (const listener of writeListeners) listener();
}

function installStorageHooks() {
  if (storageHooksInstalled) return;
  if (typeof window === "undefined" || !window.localStorage) return;
  const proto = Object.getPrototypeOf(window.localStorage) as Storage | null;
  if (!proto || typeof proto.setItem !== "function") return;
  const originalSetItem = proto.setItem;
  const originalRemoveItem = proto.removeItem;
  proto.setItem = function (key: string, value: string) {
    originalSetItem.call(this, key, value);
    notifyConfigWrite(String(key));
  };
  proto.removeItem = function (key: string) {
    originalRemoveItem.call(this, key);
    notifyConfigWrite(String(key));
  };
  storageHooksInstalled = true;
}

export function startCloudSyncChangeWatcher(getAppVersion: () => string | null, onResult?: (message: string | null) => void): () => void {
  if (typeof window === "undefined" || !window.localStorage) return () => {};
  installStorageHooks();

  let timer: ReturnType<typeof setTimeout> | null = null;
  let rerunPending = false;
  let stopped = false;

  const schedule = () => {
    if (stopped || timer != null) return;
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, CHANGE_SYNC_DEBOUNCE_MS);
  };

  const flush = async () => {
    if (stopped) return;
    const settings = loadCloudSyncSettings();
    if (!settings.provider || !settings.autoSync) return;
    if (passInFlight) {
      rerunPending = true;
      return;
    }
    try {
      const message = await guardedCloudSyncPass(getAppVersion(), "change");
      if (message) onResult?.(message);
    } catch {
    } finally {
      if (rerunPending && !stopped) {
        rerunPending = false;
        schedule();
      }
    }
  };

  const listener = () => schedule();
  writeListeners.add(listener);

  return () => {
    stopped = true;
    writeListeners.delete(listener);
    if (timer != null) {
      clearTimeout(timer);
      timer = null;
    }
  };
}

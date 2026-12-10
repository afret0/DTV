"use client";

import React, { useCallback, useEffect, useState } from "react";
import { CloudDownload, CloudUpload, PlugZap } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";

import styles from "./navbar.module.css";
import {
  cloudSyncPull,
  cloudSyncPush,
  cloudSyncTest,
  HEARTBEAT_MIN_HOURS,
  loadCloudSyncSettings,
  loadCloudSyncState,
  saveCloudSyncSettings,
  type CloudSyncSettings,
  type CloudSyncState
} from "@/services/cloud_sync";

function formatTime(ts: number | null): string {
  if (!ts) return "从未";
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 云同步配置面板：可独立成弹窗，也可嵌入「数据同步」弹窗作为页签。 */
export function CloudSyncPanel({ appVersion }: { appVersion?: string }) {
  const [settings, setSettings] = useState<CloudSyncSettings>(() => loadCloudSyncSettings());
  const [state, setState] = useState<CloudSyncState>(() => loadCloudSyncState());
  const [busy, setBusy] = useState<"" | "test" | "push" | "pull">("");
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // 每次挂载（弹窗打开/切到云同步页签）都重新读一遍本地配置与状态。
  useEffect(() => {
    setSettings(loadCloudSyncSettings());
    setState(loadCloudSyncState());
    setMessage(null);
    setError(null);
    setBusy("");
  }, []);

  const patch = useCallback((next: Partial<CloudSyncSettings>) => {
    setSettings((prev) => {
      const merged = { ...prev, ...next };
      saveCloudSyncSettings(merged);
      return merged;
    });
  }, []);

  const patchOss = useCallback(
    (next: Partial<CloudSyncSettings["oss"]>) => {
      setSettings((prev) => {
        const merged = { ...prev, oss: { ...prev.oss, ...next } };
        saveCloudSyncSettings(merged);
        return merged;
      });
    },
    []
  );

  const patchWebdav = useCallback(
    (next: Partial<CloudSyncSettings["webdav"]>) => {
      setSettings((prev) => {
        const merged = { ...prev, webdav: { ...prev.webdav, ...next } };
        saveCloudSyncSettings(merged);
        return merged;
      });
    },
    []
  );

  const run = useCallback(
    async (kind: "test" | "push" | "pull") => {
      setBusy(kind);
      setMessage(null);
      setError(null);
      try {
        const result =
          kind === "test"
            ? await cloudSyncTest()
            : kind === "push"
              ? await cloudSyncPush(appVersion)
              : await cloudSyncPull(appVersion);
        setMessage(result);
        invoke("frontend_log", {
          msg: `[cloud] done, 手动${kind === "push" ? "上传云端" : kind === "pull" ? "从云端覆盖本机" : "连通性测试"}完成, result: ${result}`
        }).catch(() => {});
        setState(loadCloudSyncState());
        setSettings(loadCloudSyncSettings());
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        setError(msg);
        setState(loadCloudSyncState());
        setSettings(loadCloudSyncSettings());
      } finally {
        setBusy("");
      }
    },
    [appVersion]
  );

  return (
    <>
      <div className={styles.overlayBody} style={{ padding: 0 }}>
              <div className={styles.syncField}>
                <span className={styles.syncLabel}>同步方式</span>
                <div className={styles.syncTabs}>
                  <button
                    type="button"
                    className={`${styles.syncTab} ${styles.syncBtnGlass} ${settings.provider === "oss" ? styles.syncTabActive : ""}`}
                    onClick={() => {
                      saveCloudSyncSettings({ ...settings, provider: settings.provider === "oss" ? "" : "oss" });
                      setSettings(loadCloudSyncSettings());
                    }}
                  >
                    阿里云 OSS
                  </button>
                  <button
                    type="button"
                    className={`${styles.syncTab} ${styles.syncBtnGlass} ${settings.provider === "webdav" ? styles.syncTabActive : ""}`}
                    onClick={() => {
                      saveCloudSyncSettings({ ...settings, provider: settings.provider === "webdav" ? "" : "webdav" });
                      setSettings(loadCloudSyncSettings());
                    }}
                  >
                    WebDAV
                  </button>
                </div>
              </div>

              {settings.provider === "oss" && (
                <>
                  <div className={styles.syncField}>
                    <span className={styles.syncLabel}>Endpoint</span>
                    <input
                      className={styles.syncInput}
                      value={settings.oss.endpoint}
                      placeholder="https://oss-cn-hangzhou.aliyuncs.com"
                      onChange={(e) => patchOss({ endpoint: e.target.value })}
                    />
                  </div>
                  <div className={styles.syncField}>
                    <span className={styles.syncLabel}>Bucket</span>
                    <input className={styles.syncInput} value={settings.oss.bucket} placeholder="my-bucket" onChange={(e) => patchOss({ bucket: e.target.value })} />
                  </div>
                  <div className={styles.syncField}>
                    <span className={styles.syncLabel}>AccessKey ID</span>
                    <input className={styles.syncInput} value={settings.oss.accessKeyId} onChange={(e) => patchOss({ accessKeyId: e.target.value })} />
                  </div>
                  <div className={styles.syncField}>
                    <span className={styles.syncLabel}>AccessKey Secret</span>
                    <input
                      className={styles.syncInput}
                      type="password"
                      value={settings.oss.accessKeySecret}
                      onChange={(e) => patchOss({ accessKeySecret: e.target.value })}
                    />
                  </div>
                  <div className={styles.syncField}>
                    <span className={styles.syncLabel}>对象目录</span>
                    <input
                      className={styles.syncInput}
                      value={settings.oss.objectKey}
                      placeholder="dtv/"
                      onChange={(e) => patchOss({ objectKey: e.target.value })}
                      onBlur={() => setSettings(loadCloudSyncSettings())}
                    />
                  </div>
                </>
              )}

              {settings.provider === "webdav" && (
                <>
                  <div className={styles.syncField}>
                    <span className={styles.syncLabel}>WebDAV 目录</span>
                    <input
                      className={styles.syncInput}
                      value={settings.webdav.url}
                      placeholder="https://dav.example.com/dtv/"
                      onChange={(e) => patchWebdav({ url: e.target.value })}
                      onBlur={() => setSettings(loadCloudSyncSettings())}
                    />
                  </div>
                  <div className={styles.syncField}>
                    <span className={styles.syncLabel}>用户名</span>
                    <input className={styles.syncInput} value={settings.webdav.username} onChange={(e) => patchWebdav({ username: e.target.value })} />
                  </div>
                  <div className={styles.syncField}>
                    <span className={styles.syncLabel}>密码</span>
                    <input className={styles.syncInput} type="password" value={settings.webdav.password} onChange={(e) => patchWebdav({ password: e.target.value })} />
                  </div>
                </>
              )}

              <div className={styles.syncField}>
                <label className={styles.syncLabel} style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={settings.autoSync}
                    onChange={(e) => patch({ autoSync: e.target.checked })}
                  />
                  自动同步（配置有实际变动才上传，内容没变不发请求；并按设定周期校对云端，哪个新就保留哪个）
                </label>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <input
                    className={styles.syncInput}
                    style={{ width: 88 }}
                    type="number"
                    min={HEARTBEAT_MIN_HOURS}
                    step={1}
                    value={settings.intervalHours}
                    disabled={!settings.autoSync}
                    onChange={(e) => {
                      const hours = Number(e.target.value);
                      patch({ intervalHours: Number.isFinite(hours) && hours >= HEARTBEAT_MIN_HOURS ? Math.floor(hours) : HEARTBEAT_MIN_HOURS });
                    }}
                  />
                  <span className={styles.syncMetaKey}>小时校对一次（最少 {HEARTBEAT_MIN_HOURS} 小时，校对只在云端有别人设备的新配置时才上传）</span>
                </div>
              </div>

              <div className={styles.syncMetaGrid}>
                <div className={styles.syncMetaItem}>
                  <span className={styles.syncMetaKey}>本机配置时间</span>
                  <span className={styles.syncMetaVal}>{formatTime(state.localConfigAt)}</span>
                </div>
                <div className={styles.syncMetaItem}>
                  <span className={styles.syncMetaKey}>云端配置时间</span>
                  <span className={styles.syncMetaVal}>{formatTime(state.cloudConfigAt)}</span>
                </div>
                <div className={styles.syncMetaItem}>
                  <span className={styles.syncMetaKey}>上次上传</span>
                  <span className={styles.syncMetaVal}>{formatTime(state.lastPushAt)}</span>
                </div>
                <div className={styles.syncMetaItem}>
                  <span className={styles.syncMetaKey}>上次下载</span>
                  <span className={styles.syncMetaVal}>{formatTime(state.lastPullAt)}</span>
                </div>
                <div className={styles.syncMetaItem}>
                  <span className={styles.syncMetaKey}>上次自动同步</span>
                  <span className={styles.syncMetaVal}>{formatTime(state.lastAutoSyncAt)}</span>
                </div>
                <div className={styles.syncMetaItem}>
                  <span className={styles.syncMetaKey}>上次变更同步</span>
                  <span className={styles.syncMetaVal}>{formatTime(state.lastChangeSyncAt)}</span>
                </div>
              </div>

              {message && <div className={styles.syncHint}>{message}</div>}
              {error && (
                <div className={styles.syncHint} style={{ color: "#ff7b72" }}>
                  {error}
                </div>
              )}
              {state.lastError && !error && (
                <div className={styles.syncHint} style={{ color: "#ff7b72" }}>
                  最近一次自动同步失败：{state.lastError}
                </div>
              )}

              <div className={styles.syncActionsRow}>
                <button type="button" className={`${styles.syncBtnGlass} ${styles.secondaryBtn}`} disabled={!settings.provider || busy !== ""} onClick={() => void run("test")}>
                  <PlugZap size={15} />
                  {busy === "test" ? "测试中…" : "测试连接"}
                </button>
                <button type="button" className={`${styles.syncBtnGlass} ${styles.primaryBtn}`} disabled={!settings.provider || busy !== ""} onClick={() => void run("push")}>
                  <CloudUpload size={15} />
                  {busy === "push" ? "上传中…" : "上传到云端"}
                </button>
                <button type="button" className={`${styles.syncBtnGlass} ${styles.primaryBtn}`} disabled={!settings.provider || busy !== ""} onClick={() => void run("pull")}>
                  <CloudDownload size={15} />
                  {busy === "pull" ? "下载中…" : "下载并应用"}
                </button>
              </div>
      <div className={styles.syncHint}>
        同步内容：关注列表、分组、自定义分类、弹幕偏好与屏蔽词、各直播间音量。密钥只保存在本机。只配置目录（根目录自动补 dtv/），同步文件固定为 config-sync.json。
      </div>
      </div>
    </>
  );
}

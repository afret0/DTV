"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { listen, type Event as TauriEvent } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { v4 as uuidv4 } from "uuid";
import { AnimatePresence, m } from "framer-motion";
import { POSITIONS } from "xgplayer/es/plugin/plugin.js";

import "xgplayer/dist/index.min.css";
import "./player.css";

import type { DanmakuMessage, DanmuOverlayInstance, RustGetStreamUrlPayload } from "@/components/player/types";
import type { DanmuKeywordBlockPreferences, DanmuUserSettings } from "@/components/player/constants";
import {
  applyDanmuFontFamilyForOS,
  DANMU_BLOCK_KEYWORDS_CHANGED_EVENT,
  ICONS,
  loadDanmuKeywordBlockPreferences,
  loadDanmuPreferences,
  loadStoredVolume,
  persistDanmuKeywordBlockPreferences,
  persistDanmuPreferences,
  sanitizeDanmuArea,
  sanitizeDanmuOpacity
} from "@/components/player/constants";
import { CONFIG_MERGED_EVENT } from "@/services/lanSync";
import { arrangeControlClusters } from "@/components/player/controlLayout";
import { Platform } from "@/platforms/common/types";

import { getDouyuStreamConfig, stopDouyuProxy } from "@/platforms/douyu/playerHelper";
import { stopHuyaProxy } from "@/platforms/huya/playerHelper";
import { fetchAndPrepareDouyinStreamConfig, stopDouyinProxy } from "@/platforms/douyin/playerHelper";
import { getHuyaStreamConfig } from "@/platforms/huya/playerHelper";
import { getBilibiliStreamConfig, stopBilibiliProxy } from "@/platforms/bilibili/playerHelper";
import { BilibiliCookieControls } from "@/components/bilibili/BilibiliCookieControls";
import { PlatformCookieControls } from "@/components/common/PlatformCookieControls";
import { useDlnaDiscovery } from "@/hooks/useDlnaDiscovery";
import { CastDialog } from "@/components/player/CastDialog";
import { useImageProxy } from "@/hooks/useImageProxy";
import { useFollow, type FollowedStreamer, type Platform as FollowPlatform } from "@/state/follow/FollowProvider";
import { usePlayerUi, roomSwitchKey } from "@/state/playerUi/PlayerUiProvider";

declare global {
  // Used to guard against React StrictMode(dev) mount/unmount cycles accidentally stopping a newer player session.
  // eslint-disable-next-line no-var
  var __DTV_PLAYER_MOUNT_GEN: number | undefined;
}

const qualityOptions = ["原画", "高清", "标清"] as const;

const PLAYER_DRAG_EXCLUDED_SELECTOR = [
  // App chrome / topbar (主播信息栏 & 关闭/关注按钮等)
  ".player-topbar",
  ".player-window-controls",
  // Stream error overlay (中间刷新按钮)
  ".retry-btn",
  // Generic interactive elements
  "button",
  "a",
  "input",
  "textarea",
  "select",
  "[role='button']",
  "[role='link']",
  "[contenteditable='true']",
  // xgplayer controls / popups (播放器控制栏及其菜单)
  ".xgplayer-controls",
  ".xgplayer-controls *",
  ".xgplayer-danmu-block-panel",
  ".xgplayer-danmu-settings-panel",
  ".xgplayer-quality-dropdown",
  ".xgplayer-line-dropdown"
].join(", ");

const DEFAULT_DANMU_SETTINGS: DanmuUserSettings = {
  color: "#ffffff",
  strokeColor: "#444444",
  fontSize: "20px",
  duration: 10000,
  area: 0.5,
  mode: "scroll",
  opacity: 1
};

function resolveStoredQuality(platform: Platform) {
  try {
    const saved = window.localStorage.getItem(`${platform}_preferred_quality`);
    if (saved && (qualityOptions as readonly string[]).includes(saved)) return saved;
  } catch {
    // ignore
  }
  return "原画";
}

function isOfflineMessage(msg: string) {
  const s = (msg || "").toLowerCase();
  return s.includes("未开播") || s.includes("主播未开播") || s.includes("房间不存在");
}

function supportsMseType(mime: string) {
  try {
    return typeof MediaSource !== "undefined" && typeof MediaSource.isTypeSupported === "function" && MediaSource.isTypeSupported(mime);
  } catch {
    return false;
  }
}

/** 新流已经接上了：把音量插件切到这个房间，并落上它记忆的音量。
 * 绑定与实际出声分开，切换途中旧直播不会被新房间的音量顶大一下。 */
function applyRoomVolumeFor(plugin: any, roomKey: string) {
  try {
    plugin?.setRoomKey?.(roomKey);
    plugin?.applyRoomVolume?.();
  } catch {
    // ignore
  }
}

function maybeAppendHevcInstallHint(rawMessage: string) {
  const msg = String(rawMessage || "");
  const lower = msg.toLowerCase();
  const looksLikeHevcCodecUnsupported =
    (lower.includes("video/mp4") && (lower.includes("hev1") || lower.includes("hvc1"))) ||
    lower.includes("hevc") ||
    lower.includes("h.265") ||
    lower.includes("h265");
  if (!looksLikeHevcCodecUnsupported) return msg;

  const hev1 = 'video/mp4; codecs="hev1.1.6.L93.B0"';
  const hvc1 = 'video/mp4; codecs="hvc1.1.6.L93.B0"';
  const hev1Supported = supportsMseType(hev1);
  const hvc1Supported = supportsMseType(hvc1);

  if (!hev1Supported && !hvc1Supported) {
    return `${msg}\n\n提示：检测到当前环境不支持 HEVC(H.265) 解码（hev1/hvc1 均不支持）。\n请安装 Microsoft.HEVCVideoExtension 插件后重启软件。\n下载地址：https://github.com/chen-zeong/DTV/releases\n（按 release 提示下载并安装对应插件）`;
  }

  return msg;
}

type UnifiedRustDanmakuPayload = {
  room_id?: string;
  user: string;
  content: string;
  user_level: number;
  fans_club_level: number;
  color?: string | null;
};

const DOUYU_COLORS: Record<number, string> = {
  // 斗鱼官方计算色值。
  1: '#FFFFFF', // 蓝/白
  2: '#70C150', // 绿
  3: '#E04AC0', // 粉
  4: '#D4A113', // 黄
  5: '#8A5BE9', // 紫
  6: '#FF314E', // 红
  7: '#FF314E', // 渐变色在覆盖层中降级为红色
};

function douyuColor(color: string | null | undefined): string | undefined {
  if (!color) return undefined;
  return DOUYU_COLORS[parseInt(color, 10)];
}

type LineOption = { key: string; label: string };
const lineOptionsByPlatform: Partial<Record<Platform, LineOption[]>> = {
  [Platform.DOUYU]: [
    { key: "ws-h5", label: "主线路" },
    { key: "tct-h5", label: "线路5" },
    { key: "ali-h5", label: "线路6" },
    { key: "hs-h5", label: "线路13" }
  ],
  [Platform.HUYA]: [
    { key: "tx", label: "腾讯线路" },
    { key: "al", label: "阿里线路" },
    { key: "hs", label: "字节线路" }
  ]
};

function resolveStoredLine(platform: Platform, options: LineOption[]) {
  if (!options.length) return null;
  try {
    const saved = window.localStorage.getItem(`${platform}_preferred_line`);
    if (saved && options.some((o) => o.key === saved)) return saved;
  } catch {
    // ignore
  }
  return options[0]?.key ?? null;
}

function persistLinePreference(platform: Platform, lineKey: string) {
  try {
    window.localStorage.setItem(`${platform}_preferred_line`, lineKey);
  } catch {
    // ignore
  }
}

function resolveCurrentLineFor(options: LineOption[], currentLine: string | null) {
  if (!options.length) return null;
  if (currentLine && options.some((o) => o.key === currentLine)) return currentLine;
  return options[0]?.key ?? null;
}

const PLATFORM_CN_LABEL: Record<string, string> = {
  DOUYU: "斗鱼",
  HUYA: "虎牙",
  DOUYIN: "抖音",
  BILIBILI: "B站"
};

export function MainPlayer({
  platform,
  roomId,
  onRequestCloseAction
}: {
  platform: Platform;
  roomId: string;
  onRequestCloseAction?: () => void;
}) {
  const router = useRouter();
  const follow = useFollow();
  const { setIsland, clearIsland, setFullscreen, endRoomSwitch } = usePlayerUi();
  const { ensureProxyStarted, getAvatarSrc } = useImageProxy();
  const pageRef = useRef<HTMLDivElement | null>(null);
  const dragStartArmedRef = useRef(false);
  const dragCandidateRef = useRef<null | { pointerId: number; x: number; y: number }>(null);

  const playerContainerRef = useRef<HTMLDivElement | null>(null);
  const playerRef = useRef<any>(null);
  const playbackKindRef = useRef<null | "hls" | "flv">(null);
  // Player events can outlive the closure that created them (room switch
  // without rebuild); keep the current label fresh for diagnostics.
  const streamLabelRef = useRef({ platform, roomId });
  useEffect(() => {
    streamLabelRef.current = { platform, roomId };
  }, [platform, roomId]);
  const danmuOverlayRef = useRef<DanmuOverlayInstance | null>(null);
  const unlistenRef = useRef<null | (() => void)>(null);

  const disposedRef = useRef(false);
  const activeSessionIdRef = useRef(0);
  const sessionSeqRef = useRef(0);
  const mountGenRef = useRef(0);

  const refreshPluginRef = useRef<any>(null);
  const volumePluginRef = useRef<any>(null);
  const sourceBadgeRef = useRef<any>(null);
  const danmuTogglePluginRef = useRef<any>(null);
  const danmuSettingsPluginRef = useRef<any>(null);
  const danmuKeywordBlockPluginRef = useRef<any>(null);
  const qualityPluginRef = useRef<any>(null);
  const linePluginRef = useRef<any>(null);
  const hevcBrandPatchedRef = useRef(false);
  const reconnectAttemptRef = useRef(0);
  // One-shot per player mount: WebViews without HEVC/MSE support (older
  // Android Chrome) reject Douyin 原画; fall back to 高清 (H.264) once.
  const codecFallbackDoneRef = useRef(false);
  const MAX_AUTO_RECONNECT = 5;
  const autoReconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Auto-retry for TRANSIENT stream-load failures (signing throttled, network
  // blip). Without this a single transient failure forced the user to click
  // "再试一次" even though the room was live.
  const loadRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadFailureCountRef = useRef(0);
  const lastLoadKeyRef = useRef<string | null>(null);

  // 音量按直播间记忆：房间一变就换 key，这样切换途中用户拖的滑块会记到新房间。
  // 但此刻**不能改音量**——新流还没接上，正在响的还是旧直播，把新房间记忆的
  // 音量压上去就是「旧声音突然放大一下再切过去」。真正的出声由
  // applyRoomVolumeFor() 在新流接上时落（软切换/重建两条路径都有）。
  useEffect(() => {
    try {
      volumePluginRef.current?.setRoomKey?.(`${platform}/${roomId}`);
    } catch {
      // ignore
    }
  }, [platform, roomId]);

  const [isLoadingStream, setIsLoadingStream] = useState(false);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [isOfflineError, setIsOfflineError] = useState(false);
  const [isFullScreen, setIsFullScreen] = useState(false);

  const [playerTitle, setPlayerTitle] = useState<string | null>(null);
  const [playerAnchorName, setPlayerAnchorName] = useState<string | null>(null);
  const [playerAvatar, setPlayerAvatar] = useState<string | null>(null);
  const [playerIsLive, setPlayerIsLive] = useState<boolean | null>(null);
  const [isWindows, setIsWindows] = useState(false);
  const [isMaximized, setIsMaximized] = useState(false);
  const [castOpen, setCastOpen] = useState(false);
  // Diagnostics only (debug builds / DTV_CAST_AUTO_OPEN): keep the cast dialog
  // open so discovery and pushing can be verified end to end without a
  // synthetic click on the auto-hiding player control bar.
  useEffect(() => {
    let cancelled = false;
    let id: number | undefined;
    (async () => {
      try {
        const on = await invoke<boolean>("cast_auto_open");
        if (!on || cancelled) return;
        invoke("frontend_log", { msg: "[cast] auto-opening dialog (diagnostics)" }).catch(() => {});
        setCastOpen(true);
        id = window.setInterval(() => {
          if (!cancelled) setCastOpen(true);
        }, 4000);
      } catch {
        // diagnostics unavailable: ignore
      }
    })();
    return () => {
      cancelled = true;
      if (id) window.clearInterval(id);
    };
  }, []);

  const lineOptions: LineOption[] = useMemo(() => lineOptionsByPlatform[platform] ?? [], [platform]);
  const [currentQuality, setCurrentQuality] = useState<string>(() =>
    typeof window === "undefined" ? "原画" : resolveStoredQuality(platform)
  );
  const [currentLine, setCurrentLine] = useState<string | null>(() =>
    typeof window === "undefined" ? null : resolveStoredLine(platform, lineOptionsByPlatform[platform] ?? [])
  );
  const currentQualityRef = useRef(currentQuality);
  const currentLineRef = useRef(currentLine);
  const lineOptionsRef = useRef<LineOption[]>(lineOptions);
  currentQualityRef.current = currentQuality;
  currentLineRef.current = currentLine;
  lineOptionsRef.current = lineOptions;
  const proxyLineSyncRef = useRef<string | null>(null);
  const playerIsLiveRef = useRef(playerIsLive);
  playerIsLiveRef.current = playerIsLive;

  const [isDanmuEnabled, setIsDanmuEnabled] = useState(() => {
    if (typeof window === "undefined") return true;
    const stored = loadDanmuPreferences();
    return stored?.enabled ?? true;
  });
  const [danmuSettings, setDanmuSettings] = useState<DanmuUserSettings>(() => {
    if (typeof window === "undefined") return DEFAULT_DANMU_SETTINGS;
    const stored = loadDanmuPreferences();
    return stored?.settings ?? DEFAULT_DANMU_SETTINGS;
  });
  const [danmuKeywordBlock, setDanmuKeywordBlock] = useState<DanmuKeywordBlockPreferences>(() => {
    if (typeof window === "undefined") return { enabled: true, keywords: [] };
    const loaded = loadDanmuKeywordBlockPreferences();
    return loaded ? { enabled: true, keywords: loaded.keywords } : { enabled: true, keywords: [] };
  });
  const danmuKeywordBlockPrefsRef = useRef<DanmuKeywordBlockPreferences>(danmuKeywordBlock);
  useEffect(() => {
    danmuKeywordBlockPrefsRef.current = danmuKeywordBlock;
  }, [danmuKeywordBlock]);

  const danmuKeywordBlockRef = useRef<{ keywordsLower: string[] }>({ keywordsLower: [] });
  useEffect(() => {
    danmuKeywordBlockRef.current = {
      keywordsLower: (danmuKeywordBlock.keywords ?? []).map((k) => String(k || "").trim().toLowerCase()).filter(Boolean)
    };
  }, [danmuKeywordBlock.keywords]);

  useEffect(() => {
    const keywordsEqual = (left: string[], right: string[]) => {
      if (left === right) return true;
      if (left.length !== right.length) return false;
      for (let i = 0; i < left.length; i += 1) {
        if (left[i] !== right[i]) return false;
      }
      return true;
    };

    const onKeywordsChanged = () => {
      const next = loadDanmuKeywordBlockPreferences();
      const nextKeywords = next?.keywords ?? [];
      setDanmuKeywordBlock((prev) => {
        const prevKeywords = prev.keywords ?? [];
        if (keywordsEqual(prevKeywords, nextKeywords)) {
          return prev;
        }
        return { enabled: true, keywords: nextKeywords };
      });
    };

    const onConfigMerged = () => {
      const stored = loadDanmuPreferences();
      if (stored) {
        setIsDanmuEnabled(stored.enabled);
        setDanmuSettings(stored.settings);
      }
      onKeywordsChanged();
    };

    window.addEventListener(DANMU_BLOCK_KEYWORDS_CHANGED_EVENT, onKeywordsChanged as EventListener);
    window.addEventListener(CONFIG_MERGED_EVENT, onConfigMerged as EventListener);
    return () => {
      window.removeEventListener(DANMU_BLOCK_KEYWORDS_CHANGED_EVENT, onKeywordsChanged as EventListener);
      window.removeEventListener(CONFIG_MERGED_EVENT, onConfigMerged as EventListener);
    };
  }, []);

  const [chromeVisible, setChromeVisible] = useState(true);
  const hideChromeTimerRef = useRef<number | null>(null);
  const moveRafRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const osMod: any = await import("@tauri-apps/plugin-os");
        const p = typeof osMod?.platform === "function" ? await osMod.platform() : "";
        if (cancelled) return;
        const platform = String(p).toLowerCase();
        setIsWindows(platform === "windows" || platform === "linux");
      } catch {
        // non-tauri env: ignore
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!isWindows) return;
    let cancelled = false;
    let unlisten: null | (() => void) = null;
    (async () => {
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        const win = getCurrentWindow();
        try {
          const max = await win.isMaximized();
          if (!cancelled) setIsMaximized(!!max);
        } catch {
          // ignore
        }
        try {
          unlisten = await win.onResized(async () => {
            try {
              const max = await win.isMaximized();
              setIsMaximized(!!max);
            } catch {
              // ignore
            }
          });
        } catch {
          // ignore
        }
      } catch {
        // ignore
      }
    })();
    return () => {
      cancelled = true;
      try {
        unlisten?.();
      } catch {
        // ignore
      }
    };
  }, [isWindows]);

  const minimizeWindow = useCallback(async () => {
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().minimize();
    } catch {
      // ignore
    }
  }, []);

  const toggleMaximizeWindow = useCallback(async () => {
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      const win = getCurrentWindow();
      const max = await win.isMaximized();
      if (max) await win.unmaximize();
      else await win.maximize();
      setIsMaximized(!max);
    } catch {
      // ignore
    }
  }, []);

  const closeWindow = useCallback(async () => {
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().close();
    } catch {
      // ignore
    }
  }, []);

  const startWindowDragging = useCallback(async () => {
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().startDragging();
    } catch {
      // ignore
    }
  }, []);

  const isDragExcludedTarget = useCallback((target: HTMLElement) => {
    return !!target.closest(PLAYER_DRAG_EXCLUDED_SELECTOR);
  }, []);

  const onPlayerPointerDownCapture = useCallback(
    (e: React.PointerEvent) => {
      if (e.button !== 0) return;
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const target = e.target as HTMLElement | null;
      if (!target) return;

      const root = pageRef.current;
      if (!root || !root.contains(target)) return;
      if (isDragExcludedTarget(target)) return;

      // Defer dragging until the pointer moves a bit, so normal "click-to-toggle" behaviors still work.
      dragCandidateRef.current = { pointerId: e.pointerId, x: e.clientX, y: e.clientY };
    },
    [isDragExcludedTarget]
  );

  const onPlayerPointerMoveCapture = useCallback(
    (e: React.PointerEvent) => {
      const candidate = dragCandidateRef.current;
      if (!candidate) return;
      if (candidate.pointerId !== e.pointerId) return;
      if (dragStartArmedRef.current) return;

      const dx = e.clientX - candidate.x;
      const dy = e.clientY - candidate.y;
      if (dx * dx + dy * dy < 36) return; // 6px threshold

      const target = e.target as HTMLElement | null;
      const root = pageRef.current;
      if (!target || !root || !root.contains(target)) {
        dragCandidateRef.current = null;
        return;
      }

      if (isDragExcludedTarget(target)) {
        dragCandidateRef.current = null;
        return;
      }

      dragStartArmedRef.current = true;
      dragCandidateRef.current = null;
      e.preventDefault();

      void startWindowDragging().finally(() => {
        window.setTimeout(() => {
          dragStartArmedRef.current = false;
        }, 300);
      });
    },
    [isDragExcludedTarget, startWindowDragging]
  );

  const onPlayerPointerUpCapture = useCallback((e: React.PointerEvent) => {
    const candidate = dragCandidateRef.current;
    if (!candidate) return;
    if (candidate.pointerId !== e.pointerId) return;
    dragCandidateRef.current = null;
  }, []);

  useEffect(() => {
    const armHide = () => {
      if (hideChromeTimerRef.current) window.clearTimeout(hideChromeTimerRef.current);
      hideChromeTimerRef.current = window.setTimeout(() => {
        try {
          const root = pageRef.current;
          const active = typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
          const hasOpenMenu = !!root?.querySelector?.(
            ".xgplayer-danmu-block.menu-open, .xgplayer-danmu-settings.menu-open, .xgplayer-quality-control.menu-open, .xgplayer-line-control.menu-open"
          );
          const isEditingInPopup =
            !!active &&
            !!root &&
            root.contains(active) &&
            !!active.closest?.(
              ".xgplayer-danmu-block-panel, .xgplayer-danmu-settings-panel, .xgplayer-quality-dropdown, .xgplayer-line-dropdown"
            );

          if (hasOpenMenu || isEditingInPopup) {
            setChromeVisible(true);
            armHide();
            return;
          }
        } catch {
          // ignore
        }
        setChromeVisible(false);
      }, 8000);
    };

    // Start hidden-after-idle behavior immediately on mount.
    setChromeVisible(true);
    armHide();

    const onMove = () => {
      if (moveRafRef.current) return;
      moveRafRef.current = window.requestAnimationFrame(() => {
        moveRafRef.current = 0;
        setChromeVisible(true);
        armHide();
      });
    };

    // Listen on `window` to avoid WebView/video layers swallowing pointer events.
    window.addEventListener("mousemove", onMove, { passive: true });
    window.addEventListener("pointermove", onMove, { passive: true });
    return () => {
      window.removeEventListener("mousemove", onMove as any);
      window.removeEventListener("pointermove", onMove as any);
      if (hideChromeTimerRef.current) window.clearTimeout(hideChromeTimerRef.current);
      if (moveRafRef.current) window.cancelAnimationFrame(moveRafRef.current);
      hideChromeTimerRef.current = null;
      moveRafRef.current = 0;
    };
  }, []);

  const chromeHiddenClass = chromeVisible ? "" : " player-chrome-hidden";

  const reloadStreamRef = useRef<
    | null
    | ((
        trigger: "refresh" | "quality" | "line",
        overrides?: { quality?: string; line?: string | null }
      ) => Promise<void>)
  >(null);
  const qualityReloadArmedRef = useRef(false);
  const reloadInFlightRef = useRef(false);
  const pendingReloadRef = useRef<null | { trigger: "refresh" | "quality" | "line"; overrides?: { quality?: string; line?: string | null } }>(
    null
  );

  const isSessionActive = useCallback((sessionId: number) => {
    return !disposedRef.current && activeSessionIdRef.current === sessionId;
  }, []);

  useEffect(() => {
    if (platform === Platform.BILIBILI || platform === Platform.HUYA) {
      void ensureProxyStarted();
    }
  }, [ensureProxyStarted, platform]);

  useEffect(() => {
    setIsland({
      platform,
      roomId,
      anchorName: playerAnchorName,
      title: playerTitle,
      avatarUrl: getAvatarSrc(platform, playerAvatar)
    });
    return () => clearIsland();
  }, [clearIsland, getAvatarSrc, platform, playerAvatar, playerAnchorName, playerTitle, roomId, setIsland]);

  useEffect(() => {
    setFullscreen(isFullScreen);
    return () => setFullscreen(false);
  }, [isFullScreen, setFullscreen]);

  const isFollowed = useMemo(() => {
    const fp: FollowPlatform =
      platform === Platform.DOUYU
        ? "DOUYU"
        : platform === Platform.DOUYIN
          ? "DOUYIN"
          : platform === Platform.HUYA
            ? "HUYA"
            : "BILIBILI";
    return follow.isFollowed(fp, roomId);
  }, [follow, platform, roomId]);

  const destroyPlayer = useCallback(() => {
    // Teardown must never be silent: a stopped stream looks identical to the
    // user whether it was an error, a room switch, or an unmount.
    invoke("frontend_log", { msg: `[player] destroyPlayer [${streamLabelRef.current.platform}/${streamLabelRef.current.roomId}] mounted=${!disposedRef.current}` }).catch(() => {});
    if (autoReconnectTimerRef.current) {
      clearTimeout(autoReconnectTimerRef.current);
      autoReconnectTimerRef.current = null;
    }
    if (loadRetryTimerRef.current) {
      clearTimeout(loadRetryTimerRef.current);
      loadRetryTimerRef.current = null;
    }
    reconnectAttemptRef.current = 0;
    codecFallbackDoneRef.current = false;

    try {
      unlistenRef.current?.();
    } catch {
      // ignore
    }
    unlistenRef.current = null;

    try {
      danmuOverlayRef.current?.clear?.();
      danmuOverlayRef.current?.stop?.();
    } catch {
      // ignore
    }
    danmuOverlayRef.current = null;

    try {
      playerRef.current?.destroy();
    } catch {
      // ignore
    }
    // xgplayer 的 destroy 不保证把容器里的控件 DOM 清干净：残留的控制条会盖在
    // 新播放器上面（现场表现：人在虎牙，右下角来源标记还停在「斗鱼」）。
    try {
      const container = playerContainerRef.current;
      if (container) {
        container.innerHTML = "";
      }
    } catch {
      // ignore
    }
    playerRef.current = null;
    playbackKindRef.current = null;

    refreshPluginRef.current = null;
    volumePluginRef.current = null;
    sourceBadgeRef.current = null;
    danmuTogglePluginRef.current = null;
    danmuSettingsPluginRef.current = null;
    qualityPluginRef.current = null;
    linePluginRef.current = null;

    setIsFullScreen(false);
  }, []);

  const stopAllDanmakuBackends = useCallback(async () => {
    // Business rule: only one room at a time. Stopping all backends is the safest way to avoid cross-platform leaks.
    await Promise.all([
      invoke("stop_danmaku_listener", { roomId: "" }).catch(() => {}),
      invoke("stop_douyin_danmu_listener").catch(() => {}),
      invoke("stop_huya_danmaku_listener", { roomId: "" }).catch(() => {}),
      invoke("stop_bilibili_danmaku_listener").catch(() => {})
    ]);
  }, []);

  const stopAllProxies = useCallback(async () => {
    try { await stopDouyuProxy(); } catch {}
    try { await stopHuyaProxy(); } catch {}
    try { await stopDouyinProxy(); } catch {}
    try { await stopBilibiliProxy(); } catch {}
  }, []);

  const startDanmaku = useCallback(
    async (
      sessionId: number,
      overlay: DanmuOverlayInstance | null,
      platformToStart: Platform,
      roomIdToStart: string,
      roomIdToFilter?: string
    ) => {
      try {
        unlistenRef.current?.();
      } catch {
        // ignore
      }
      unlistenRef.current = null;

       if (!roomIdToStart) return;
       if (!isSessionActive(sessionId)) return;

       try {
         try {
           overlay?.clear?.();
         } catch {
           // ignore
         }
         // Always stop existing backends first (cross-platform), then start the current one.
         await stopAllDanmakuBackends();
         if (!isSessionActive(sessionId)) return;

         if (platformToStart === Platform.DOUYU) {
           await invoke("start_danmaku_listener", { roomId: roomIdToStart });
         } else if (platformToStart === Platform.DOUYIN) {
           const payload: RustGetStreamUrlPayload = { args: { room_id_str: roomIdToStart }, platform: Platform.DOUYIN };
           await invoke("start_douyin_danmu_listener", { payload });
         } else if (platformToStart === Platform.HUYA) {
           await invoke("start_huya_danmaku_listener", { payload: { args: { room_id_str: roomIdToStart } } });
         } else if (platformToStart === Platform.BILIBILI) {
           const cookie = typeof localStorage !== "undefined" ? localStorage.getItem("bilibili_cookie") : null;
           await invoke("start_bilibili_danmaku_listener", {
             payload: { args: { room_id_str: roomIdToStart } },
             cookie: cookie || null
           });
         }
       } catch (e) {
         console.warn("[Player] start danmaku backend failed:", e);
         return;
       }

       const effectiveFilterRoomId = roomIdToFilter || roomIdToStart;
       const unlisten = await listen<UnifiedRustDanmakuPayload>("danmaku-message", (event: TauriEvent<UnifiedRustDanmakuPayload>) => {
        if (!isSessionActive(sessionId)) return;
        const p = event.payload;
        if (!p) return;
        if (p.room_id && p.room_id !== effectiveFilterRoomId) return;

         const msg: DanmakuMessage = {
           id: uuidv4(),
           nickname: p.user || "未知用户",
           content: p.content || "",
           level: String(p.user_level || 0),
           badgeLevel: p.fans_club_level > 0 ? String(p.fans_club_level) : undefined,
           room_id: p.room_id || effectiveFilterRoomId,
           color: douyuColor(p.color)
         };

        const contentLower = (msg.content || "").toLowerCase();
        const block = danmuKeywordBlockRef.current;
        if (block.keywordsLower.length > 0) {
          for (const kw of block.keywordsLower) {
            if (kw && contentLower.includes(kw)) {
              return;
            }
          }
        }

        if (isDanmuEnabled && overlay?.sendComment) {
          try {
            overlay.sendComment({
              id: msg.id,
              txt: msg.content,
              duration: 12000,
              mode: "scroll",
              style: {
                color: msg.color || "#FFFFFF"
              }
            });
          } catch {
            // ignore
          }
        }
      });

      unlistenRef.current = unlisten;
    },
    [isDanmuEnabled, isSessionActive, stopAllDanmakuBackends]
  );

  const mountPlayer = useCallback(
    async (
      sessionId: number,
      url: string,
      streamType: string | undefined,
      danmakuBackendRoomIdOverride?: string | null,
      danmakuFilterRoomIdOverride?: string | null
    ) => {
      if (!isSessionActive(sessionId)) return;
      // 等待 DOM 渲染完成，确保 ref 可用
      let attempts = 0;
      while (!playerContainerRef.current && attempts < 10) {
        await new Promise(resolve => setTimeout(resolve, 50));
        attempts++;
      }

      if (!playerContainerRef.current) {
        console.error("[Player] Player container ref is not available after waiting");
        throw new Error("播放器容器初始化失败，请刷新页面重试。");
      }
      if (!isSessionActive(sessionId)) return;

      const isHlsPlayback = (streamType || "").toLowerCase() === "hls" || url.toLowerCase().includes(".m3u8");

      const [{ default: PlayerCtor }, flvMod, hlsMod, overlayMod, pluginsMod] = await Promise.all([
        import("xgplayer"),
        import("xgplayer-flv"),
        import("xgplayer-hls.js"),
        import("@/components/player/danmuOverlay"),
        import("@/components/player/plugins")
      ]);

      if (!isSessionActive(sessionId)) return;

      const FlvPlugin: any = (flvMod as any).default ?? flvMod;
      const HlsPlugin: any = (hlsMod as any).default ?? hlsMod;
      const { applyDanmuOverlayPreferences, createDanmuOverlay, syncDanmuEnabledState } = overlayMod as any;
      const {
        DanmuKeywordBlockControl,
        DanmuSettingsControl,
        DanmuToggleControl,
        LineControl,
        QualityControl,
        RefreshControl,
        SourceBadgeControl,
        VolumeControl,
        CastControl
      } = pluginsMod as any;

      const playerOptions: any = {
        el: playerContainerRef.current,
        url,
        autoplay: true,
        isLive: true,
        playsinline: true,
        lang: "zh-cn",
        videoFillMode: "contain",
        closeVideoClick: true,
        closeVideoTouch: true,
        keyShortcut: true,
        width: "100%",
        height: "100%",
        volume: false as unknown as number,
        pip: {
          position: POSITIONS.CONTROLS_RIGHT,
          index: 3,
          showIcon: true
        },
        cssFullscreen: {
          index: 2
        },
        playbackRate: false,
        controls: {
          mode: "normal"
        },
        icons: {
          play: ICONS.play,
          pause: ICONS.pause,
          fullscreen: ICONS.maximize2,
          exitFullscreen: ICONS.minimize2,
          cssFullscreen: ICONS.fullscreen,
          exitCssFullscreen: ICONS.minimize2,
          pipIcon: ICONS.pictureInPicture2,
          pipIconExit: ICONS.pictureInPicture2
        }
      };

      if (isHlsPlayback) {
        const hlsFetchOptions: RequestInit = {
          referrer: "https://live.bilibili.com/",
          referrerPolicy: "no-referrer-when-downgrade",
          credentials: "omit",
          mode: "cors"
        };

        playerOptions.plugins = [HlsPlugin];
        playerOptions.useHlsPlugin = true;
        playerOptions.hls = {
          isLive: true,
          retryCount: 3,
          retryDelay: 2000,
          enableWorker: true,
          withCredentials: false,
          lowLatencyMode: false,
          fetchOptions: hlsFetchOptions,
          xhrSetup: (xhr: XMLHttpRequest) => {
            try {
              xhr.withCredentials = false;
              xhr.setRequestHeader("Referer", "https://live.bilibili.com/");
              xhr.setRequestHeader("Origin", "https://live.bilibili.com");
            } catch {
              // ignore
            }
          }
        };
      } else {
        // 弱网/兼容性兜底：部分 WebView2 环境对 `hev1` codec 字符串不支持，但对 `hvc1` 支持。
        // xgplayer-transmuxer 默认会生成 `hev1.*`，这里在运行时探测后做一次 monkey patch。
        const hev1 = 'video/mp4; codecs="hev1.1.6.L93.B0"';
        const hvc1 = 'video/mp4; codecs="hvc1.1.6.L93.B0"';
        if (!hevcBrandPatchedRef.current && !supportsMseType(hev1) && supportsMseType(hvc1)) {
          try {
            const mod: any = await import("xgplayer-transmuxer/es/codec/hevc.js");
            const HEVC: any = mod?.HEVC;
            const orig = HEVC?.parseHEVCDecoderConfigurationRecord;
            if (HEVC && typeof orig === "function") {
              HEVC.parseHEVCDecoderConfigurationRecord = function (data: any, hvcC?: any) {
                const ret = orig.call(this, data, hvcC);
                if (ret && typeof ret.codec === "string" && ret.codec.startsWith("hev1")) {
                  ret.codec = `hvc1${ret.codec.slice(4)}`;
                }
                return ret;
              };
              hevcBrandPatchedRef.current = true;
              console.info("[Player] Patched HEVC codec brand: hev1 -> hvc1 (MSE compatibility).");
            }
          } catch (e) {
            console.warn("[Player] Failed to patch HEVC codec brand:", e);
          }
        }

        playerOptions.plugins = [FlvPlugin];
        playerOptions.flv = {
          isLive: true,
          cors: true,
          autoCleanupSourceBuffer: true,
          enableWorker: true,
          stashInitialSize: 128,
          lazyLoad: true,
          lazyLoadMaxDuration: 30,
          deferLoadAfterSourceOpen: true
        };
      }

      const player = new (PlayerCtor as any)(playerOptions);
      playerRef.current = player;
      if (!isSessionActive(sessionId)) {
        try {
          player.destroy?.();
        } catch {
          // ignore
        }
        if (playerRef.current === player) playerRef.current = null;
        return;
      }
      playbackKindRef.current = isHlsPlayback ? "hls" : "flv";

      try {
        const storedPlayerVolume = loadStoredVolume();
        if (storedPlayerVolume !== null) {
          player.volume = storedPlayerVolume;
          player.muted = storedPlayerVolume === 0;
        }
      } catch {
        // ignore
      }

      try {
        const onFull = (value: boolean) => setIsFullScreen(!!value);
        const onCssFull = (value: boolean) => setIsFullScreen(!!value || !!player.fullscreen);
        player.on?.("fullscreen_change", onFull);
        player.on?.("cssFullscreen_change", onCssFull);
        player.on?.("destroy", () => setIsFullScreen(false));
      } catch {
        // ignore
      }

      const setBuiltinPlayerErrorVisible = (visible: boolean) => {
        playerContainerRef.current?.classList.toggle("dtv-hide-player-error", !visible);
      };

      try {
        player.on?.("playing", () => {
          const { platform: p, roomId: r } = streamLabelRef.current;
          invoke("frontend_log", { msg: `player PLAYING [${p}/${r}] kind=${playbackKindRef.current}` }).catch(() => {});
          endRoomSwitch(roomSwitchKey(String(p), String(r)), "playing");
          if (!disposedRef.current && playerRef.current === player) {
            setIsLoadingStream(false);
            setBuiltinPlayerErrorVisible(true);
          }
        });
        player.on?.("error", (err: any) => {
          // MediaError 的属性是 getter，JSON.stringify 会得到 {}；显式取 code/message。
          const me = err?.mediaError;
          invoke("frontend_log", {
            msg: `player error event: code=${err?.errorCode} type=${err?.errorType} msg=${err?.message} mediaErrorCode=${me?.code ?? "n/a"} mediaErrorMsg=${me?.message ?? "n/a"} currentTime=${err?.currentTime?.toFixed?.(1)} readyState=${err?.readyState} networkState=${err?.networkState}`
          }).catch(() => {});
          const { platform: p, roomId: r } = streamLabelRef.current;
          // 软切换不重建播放器，这些监听会比挂载会话活得久：只跟随当前存活的
          // 播放器实例，绑旧 sessionId 会让 reload 一次后全部自愈失效。
          if (disposedRef.current || playerRef.current !== player) return;
          const errMsg = `${err?.message ?? ""}`;
          if (
            errMsg.includes("addSourceBuffer") &&
            !codecFallbackDoneRef.current &&
            (currentQualityRef.current === "原画" || currentQualityRef.current.startsWith("原画"))
          ) {
            codecFallbackDoneRef.current = true;
            setBuiltinPlayerErrorVisible(false);
            invoke("frontend_log", { msg: `codec fallback: ${currentQualityRef.current} -> 高清 (MediaSource rejected codec)` }).catch(() => {});
            setCurrentQuality("高清");
            if (autoReconnectTimerRef.current) clearTimeout(autoReconnectTimerRef.current);
            autoReconnectTimerRef.current = setTimeout(() => {
              void reloadStreamRef.current?.("quality", { quality: "高清" });
            }, 400);
            return;
          }
          // 解码类错误（5103 / MediaError 3）在直播里是致命的：缓冲里的数据已经
          // 解不出来，等预算/看门狗只会冻结几十秒。直接强制重连（8s 去抖防循环），
          // 不受 MAX_AUTO_RECONNECT 预算限制。
          const isDecodeError = err?.errorCode === 5103 || me?.code === 3;
          if (isDecodeError) {
            if (Date.now() - lastDecodeReloadAt < 8000) {
              setBuiltinPlayerErrorVisible(false);
              return;
            }
            lastDecodeReloadAt = Date.now();
            setBuiltinPlayerErrorVisible(false);
            invoke("frontend_log", { msg: `player decode error -> forced reload [${p}/${r}]` }).catch(() => {});
            if (autoReconnectTimerRef.current) clearTimeout(autoReconnectTimerRef.current);
            autoReconnectTimerRef.current = setTimeout(() => {
              autoReconnectTimerRef.current = null;
              void reloadStreamRef.current?.("refresh");
            }, 200);
            return;
          }
          if (reconnectAttemptRef.current >= MAX_AUTO_RECONNECT) {
            invoke("frontend_log", { msg: `player error retries exhausted [${p}/${r}] -> stop loading, show builtin error` }).catch(() => {});
            setBuiltinPlayerErrorVisible(true);
            setIsLoadingStream(false);
            return;
          }
          reconnectAttemptRef.current++;
          setBuiltinPlayerErrorVisible(false);
          console.log(`[Player] Stream error detected, auto-reconnecting (attempt ${reconnectAttemptRef.current}/${MAX_AUTO_RECONNECT})`);
          if (autoReconnectTimerRef.current) {
            clearTimeout(autoReconnectTimerRef.current);
          }
          autoReconnectTimerRef.current = setTimeout(() => {
            void reloadStreamRef.current?.("refresh");
          }, 2000);
        });

        let lastDecodeReloadAt = 0;
        let waitingTimer: ReturnType<typeof setTimeout> | null = null;
        let lastRenewNudgeAt = 0;
        player.on?.("waiting", () => {
          const { platform: p, roomId: r } = streamLabelRef.current;
          if (disposedRef.current || playerRef.current !== player) return;
          // 转圈 = 播放器缓冲空了。先让代理无缝换一条上游（不断播放位置、不丢
          // 弹幕），8s 去抖；只有换线后还卡才走整体 reload。
          // 起播阶段的 waiting 是正常首缓冲（currentTime 还很小），不能换线。
          const vid: HTMLVideoElement | null =
            playerRef.current?.video ??
            (document.querySelector(".xgplayer video") as HTMLVideoElement | null);
          const startedForAWhile = (vid?.currentTime ?? 0) > 20;
          if (startedForAWhile && Date.now() - lastRenewNudgeAt > 8000) {
            lastRenewNudgeAt = Date.now();
            invoke("proxy_renew_upstream").catch(() => {});
            invoke("frontend_log", {
              msg: `[player] waiting (spinner) [${p}/${r}] -> asked proxy to rotate upstream`
            }).catch(() => {});
          }
          if (reconnectAttemptRef.current >= MAX_AUTO_RECONNECT) return;
          if (waitingTimer) return;
          waitingTimer = setTimeout(() => {
            if (disposedRef.current || playerRef.current !== player) return;
            if (reconnectAttemptRef.current >= MAX_AUTO_RECONNECT) return;
            reconnectAttemptRef.current++;
            console.log(`[Player] Stream stalled (waiting too long), auto-reconnecting (attempt ${reconnectAttemptRef.current}/${MAX_AUTO_RECONNECT})`);
            void reloadStreamRef.current?.("refresh");
          }, 15000);
        });
        // 直播流正常情况下永远不会 ended。一旦 ended，说明代理结束了这条响应
        // （房间/清晰度切换、客户端读得太慢被丢弃、上游重同步等）。立刻重连，
        // 不要等 15s 的看门狗 —— 那样用户会看到十几秒的定格画面。
        let lastEndedReloadAt = 0;
        player.on?.("ended", () => {
          const { platform: p, roomId: r } = streamLabelRef.current;
          if (disposedRef.current || playerRef.current !== player) return;
          // 软切换 URL 时旧流也会 ended；3s 去抖避免自己触发连环重签
          // （斗鱼的新签名会让旧连接立刻断开，反复重签反而把播放搞崩）。
          if (Date.now() - lastEndedReloadAt < 3000) return;
          lastEndedReloadAt = Date.now();
          invoke("frontend_log", {
            msg: `player ENDED on a live stream [${p}/${r}] -> reloading immediately`
          }).catch(() => {});
          if (autoReconnectTimerRef.current) clearTimeout(autoReconnectTimerRef.current);
          autoReconnectTimerRef.current = setTimeout(() => {
            autoReconnectTimerRef.current = null;
            void reloadStreamRef.current?.("refresh");
          }, 300);
        });

        player.on?.("playing", () => {
          // Healthy playback resets both reconnect budgets: a long session with
          // occasional blips must never exhaust them and stop auto-recovering.
          reconnectAttemptRef.current = 0;
          loadFailureCountRef.current = 0;
          if (waitingTimer) {
            clearTimeout(waitingTimer);
            waitingTimer = null;
          }
        });
        player.on?.("pause", () => {
          if (waitingTimer) {
            clearTimeout(waitingTimer);
            waitingTimer = null;
          }
        });
      } catch {
        // ignore
      }

      refreshPluginRef.current = player.registerPlugin?.(RefreshControl, {
        position: POSITIONS.CONTROLS_LEFT,
        index: 2,
        onClick: () => void reloadStreamRef.current?.("refresh")
      });

      volumePluginRef.current = player.registerPlugin?.(VolumeControl, {
        position: POSITIONS.CONTROLS_LEFT,
        index: 3
      });
      // 播放器刚建好、还没出声：此刻就把这个直播间记忆的音量落上去（没调过用全局默认）。
      applyRoomVolumeFor(volumePluginRef.current, `${platform}/${roomId}`);

      danmuTogglePluginRef.current = player.registerPlugin?.(DanmuToggleControl, {
        position: POSITIONS.CONTROLS_RIGHT,
        index: 4,
        getState: () => isDanmuEnabled,
        onToggle: (enabled: boolean) => setIsDanmuEnabled(enabled)
      });

      danmuSettingsPluginRef.current = player.registerPlugin?.(DanmuSettingsControl, {
        position: POSITIONS.CONTROLS_RIGHT,
        index: 4.2,
        getSettings: () => danmuSettings,
        onChange: (partial: Partial<DanmuUserSettings>) => {
          setDanmuSettings((prev) => {
            const next: DanmuUserSettings = { ...prev, ...partial };
            next.area = sanitizeDanmuArea(next.area);
            next.opacity = sanitizeDanmuOpacity(next.opacity);
            if (typeof next.strokeColor !== "string") next.strokeColor = "#444444";
            return next;
          });
        }
      });

      danmuKeywordBlockPluginRef.current = player.registerPlugin?.(DanmuKeywordBlockControl, {
        position: POSITIONS.CONTROLS_RIGHT,
        index: 4.4,
        getPreferences: () => danmuKeywordBlockPrefsRef.current,
        onChange: (next: DanmuKeywordBlockPreferences) => setDanmuKeywordBlock({ enabled: true, keywords: next.keywords ?? [] })
      });

      qualityPluginRef.current = player.registerPlugin?.(QualityControl, {
        position: POSITIONS.CONTROLS_RIGHT,
        index: 5,
        options: [...qualityOptions],
        getCurrent: () => currentQualityRef.current,
        onSelect: (value: string) => {
          if (value === currentQualityRef.current) return;
          setCurrentQuality(value);
          try {
            window.localStorage.setItem(`${platform}_preferred_quality`, value);
          } catch {
            // ignore
          }
        }
      });

      linePluginRef.current = player.registerPlugin?.(LineControl, {
        position: POSITIONS.CONTROLS_RIGHT,
        index: 5.2,
        options: [...lineOptions],
        getCurrentKey: () => resolveCurrentLineFor(lineOptionsRef.current, currentLineRef.current) ?? "",
        getCurrentLabel: () => {
          const key = resolveCurrentLineFor(lineOptionsRef.current, currentLineRef.current);
          return lineOptionsRef.current.find((o) => o.key === key)?.label ?? "线路";
        },
        onSelect: (lineKey: string) => {
          if (lineKey === currentLineRef.current) return;
          setCurrentLine(lineKey);
          persistLinePreference(platform, lineKey);
        }
      });

      player.registerPlugin?.(CastControl, {
        position: POSITIONS.CONTROLS_RIGHT,
        index: 6,
        onClick: () => setCastOpen(true)
      });

      // 投屏按钮右侧的直播来源标记（斗鱼/虎牙/抖音/B站）。
      sourceBadgeRef.current = player.registerPlugin?.(SourceBadgeControl, {
        position: POSITIONS.CONTROLS_RIGHT,
        index: 5.6,
        getLabel: () => PLATFORM_CN_LABEL[streamLabelRef.current?.platform ?? ""] ?? ""
      });
      // 挂载这一刻就把文案落上去：别等软切换/全屏事件才刷新。
      try {
        sourceBadgeRef.current?.updateLabel?.();
      } catch {
        // ignore
      }

      arrangeControlClusters(player);

      // danmu overlay
      const overlay = createDanmuOverlay(player, danmuSettings, isDanmuEnabled) as DanmuOverlayInstance | null;
      danmuOverlayRef.current = overlay;
      try {
        applyDanmuOverlayPreferences?.(overlay, danmuSettings, isDanmuEnabled, player.root as any);
        syncDanmuEnabledState(overlay, danmuSettings, isDanmuEnabled, player.root as any);
      } catch {
        // ignore
      }

      const backendRoomId = danmakuBackendRoomIdOverride || roomId;
      const filterRoomId = danmakuFilterRoomIdOverride || backendRoomId;
      await startDanmaku(sessionId, overlay, platform, backendRoomId, filterRoomId);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [currentLine, currentQuality, danmuSettings, endRoomSwitch, isDanmuEnabled, isSessionActive, lineOptions, platform, roomId, startDanmaku]
  );

  const reloadStream = useCallback(
    async (_trigger: "refresh" | "quality" | "line", overrides?: { quality?: string; line?: string | null }) => {
      if (disposedRef.current) return;
      // 先 bump 会话再排队：快速切房时旧房间的在途加载必须立刻作废（下一个检查点退出），
      // 否则它会继续把旧房间挂载起来，排队的切房要等旧流整套加载完才轮到。
      const sessionId = ++sessionSeqRef.current;
      activeSessionIdRef.current = sessionId;
      if (reloadInFlightRef.current) {
        pendingReloadRef.current = { trigger: _trigger, overrides };
        return;
      }
      reloadInFlightRef.current = true;

      // Fresh room => fresh transient-failure budget; retries of the SAME room
      // keep escalating the backoff instead of restarting at 2.5s every time.
      const loadKey = `${platform}/${roomId}`;
      if (lastLoadKeyRef.current !== loadKey) {
        lastLoadKeyRef.current = loadKey;
        loadFailureCountRef.current = 0;
      }

      let loadFailed = false;

      // 软切换后立刻落新房间的音量：switchURL 的 Promise 一 resolve 音频就可能已经出声，
      // 再等弹幕后端起来才落，会留下一小段「新画面配旧房间音量」的窗口。
      const softSwitchAndApplyVolume = async (nextUrl: string) => {
        const ret = playerRef.current?.switchURL(nextUrl, { seamless: false });
        if (ret && typeof (ret as any).then === "function") await ret;
        if (isSessionActive(sessionId)) {
          applyRoomVolumeFor(volumePluginRef.current, `${platform}/${roomId}`);
        }
      };

      setIsLoadingStream(true);
      setStreamError(null);
      setIsOfflineError(false);
      setPlayerIsLive(null);
      setPlayerTitle(null);
      setPlayerAnchorName(null);
      setPlayerAvatar(null);

      const effectiveQuality = overrides?.quality ?? currentQuality;
      const effectiveLine = typeof overrides?.line !== "undefined" ? overrides.line : currentLine;

      await stopAllDanmakuBackends();
      if (!isSessionActive(sessionId)) return;

      try {
        await applyDanmuFontFamilyForOS();
      } catch {
        // ignore
      }

      try {
        if (platform === Platform.DOUYU) {
          const resolvedLine = resolveCurrentLineFor(lineOptions, effectiveLine);
          void invoke<any>("fetch_douyu_room_info", { roomId })
            .then((info) => {
              if (!isSessionActive(sessionId)) return;
              setPlayerTitle(info?.room_name ?? null);
              setPlayerAnchorName(info?.nickname ?? null);
              setPlayerAvatar(info?.avatar_url ?? null);
            })
            .catch(() => {});
          const { streamUrl, streamType } = await getDouyuStreamConfig(roomId, effectiveQuality, resolvedLine);
          if (!isSessionActive(sessionId)) return;
          setPlayerIsLive(true);
          const nextIsHls = (streamType || "").toLowerCase() === "hls" || streamUrl.toLowerCase().includes(".m3u8");
          const nextKind: "hls" | "flv" = nextIsHls ? "hls" : "flv";
          const player = playerRef.current;
          const canSoftSwitch =
            !!player &&
            !!danmuOverlayRef.current &&
            typeof player.switchURL === "function" &&
            !!playbackKindRef.current &&
            playbackKindRef.current === nextKind;
          if (canSoftSwitch) {
            try {
              await softSwitchAndApplyVolume(streamUrl);
              if (isSessionActive(sessionId)) {
                playbackKindRef.current = nextKind;
                try {
                  sourceBadgeRef.current?.updateLabel?.();
                } catch {
                  // ignore
                }
                await startDanmaku(sessionId, danmuOverlayRef.current, platform, roomId);
              }
            } catch {
              if (!isSessionActive(sessionId)) return;
              destroyPlayer();
              await mountPlayer(sessionId, streamUrl, streamType);
            }
          } else {
            destroyPlayer();
            await mountPlayer(sessionId, streamUrl, streamType);
          }
        } else if (platform === Platform.DOUYIN) {
          const resp = await fetchAndPrepareDouyinStreamConfig(roomId, effectiveQuality);
          if (!isSessionActive(sessionId)) return;
          setPlayerTitle(resp.title ?? null);
          setPlayerAnchorName(resp.anchorName ?? null);
          setPlayerAvatar(resp.avatar ?? null);
          setPlayerIsLive(resp.isLive);
          if (!resp.streamUrl) throw new Error(resp.initialError || "主播未开播或无法获取直播流");
          // Douyin backend expects web_rid/live_id to bootstrap cookies, but emitted danmaku payload uses real room_id.
          const danmakuBackendRoomId = resp.webRid || roomId;
          const danmakuFilterRoomId = resp.normalizedRoomId || roomId;
          const nextIsHls = (resp.streamType || "").toLowerCase() === "hls" || resp.streamUrl.toLowerCase().includes(".m3u8");
          const nextKind: "hls" | "flv" = nextIsHls ? "hls" : "flv";
          const player = playerRef.current;
          const canSoftSwitch =
            !!player &&
            !!danmuOverlayRef.current &&
            typeof player.switchURL === "function" &&
            !!playbackKindRef.current &&
            playbackKindRef.current === nextKind;
          if (canSoftSwitch) {
            try {
              await softSwitchAndApplyVolume(resp.streamUrl);
              if (isSessionActive(sessionId)) {
                playbackKindRef.current = nextKind;
                await startDanmaku(sessionId, danmuOverlayRef.current, platform, danmakuBackendRoomId, danmakuFilterRoomId);
              }
            } catch {
              if (!isSessionActive(sessionId)) return;
              destroyPlayer();
              await mountPlayer(sessionId, resp.streamUrl, resp.streamType, danmakuBackendRoomId, danmakuFilterRoomId);
            }
          } else {
            destroyPlayer();
            await mountPlayer(sessionId, resp.streamUrl, resp.streamType, danmakuBackendRoomId, danmakuFilterRoomId);
          }
        } else if (platform === Platform.HUYA) {
          const resolvedLine = resolveCurrentLineFor(lineOptions, effectiveLine);
          const { streamUrl, streamType, title, anchorName, avatar, isLive } = await getHuyaStreamConfig(
            roomId,
            effectiveQuality,
            resolvedLine
          );
          if (!isSessionActive(sessionId)) return;
          setPlayerTitle(title ?? null);
          setPlayerAnchorName(anchorName ?? null);
          setPlayerAvatar(avatar ?? null);
          setPlayerIsLive(typeof isLive === "boolean" ? isLive : true);
          const nextIsHls = (streamType || "").toLowerCase() === "hls" || streamUrl.toLowerCase().includes(".m3u8");
          const nextKind: "hls" | "flv" = nextIsHls ? "hls" : "flv";
          const player = playerRef.current;
          const canSoftSwitch =
            !!player &&
            !!danmuOverlayRef.current &&
            typeof player.switchURL === "function" &&
            !!playbackKindRef.current &&
            playbackKindRef.current === nextKind;
          if (canSoftSwitch) {
            try {
              await softSwitchAndApplyVolume(streamUrl);
              if (isSessionActive(sessionId)) {
                playbackKindRef.current = nextKind;
                await startDanmaku(sessionId, danmuOverlayRef.current, platform, roomId);
              }
            } catch {
              if (!isSessionActive(sessionId)) return;
              destroyPlayer();
              await mountPlayer(sessionId, streamUrl, streamType);
            }
          } else {
            destroyPlayer();
            await mountPlayer(sessionId, streamUrl, streamType);
          }
        } else if (platform === Platform.BILIBILI) {
          const cookie = typeof localStorage !== "undefined" ? localStorage.getItem("bilibili_cookie") : null;
          void invoke<any>("fetch_bilibili_streamer_info", { payload: { platform, args: { room_id_str: roomId } }, cookie: cookie || null })
            .then((info) => {
              if (!isSessionActive(sessionId)) return;
              setPlayerTitle(info?.title ?? null);
              setPlayerAnchorName(info?.anchor_name ?? null);
              setPlayerAvatar(info?.avatar ?? null);
            })
            .catch(() => {});
          const { streamUrl, streamType } = await getBilibiliStreamConfig(roomId, effectiveQuality, cookie || undefined);
          if (!isSessionActive(sessionId)) return;
          setPlayerIsLive(true);
          const nextIsHls = (streamType || "").toLowerCase() === "hls" || streamUrl.toLowerCase().includes(".m3u8");
          const nextKind: "hls" | "flv" = nextIsHls ? "hls" : "flv";
          const player = playerRef.current;
          const canSoftSwitch =
            !!player &&
            !!danmuOverlayRef.current &&
            typeof player.switchURL === "function" &&
            !!playbackKindRef.current &&
            playbackKindRef.current === nextKind;
          if (canSoftSwitch) {
            try {
              await softSwitchAndApplyVolume(streamUrl);
              if (isSessionActive(sessionId)) {
                playbackKindRef.current = nextKind;
                await startDanmaku(sessionId, danmuOverlayRef.current, platform, roomId);
              }
            } catch {
              if (!isSessionActive(sessionId)) return;
              destroyPlayer();
              await mountPlayer(sessionId, streamUrl, streamType);
            }
          } else {
            destroyPlayer();
            await mountPlayer(sessionId, streamUrl, streamType);
          }
        }
      } catch (e: any) {
        if (!isSessionActive(sessionId)) return;
        loadFailed = true;
        setIsLoadingStream(false);
        try { await invoke("frontend_log", { msg: `reloadStream failed [${platform}/${roomId}]: ${e?.message ?? e}` }); } catch {}
        // When the target room fails to load (e.g. offline), keep UI consistent by clearing any previous playback surface.
        destroyPlayer();
        const msg = e?.message ? String(e.message) : String(e);
        setStreamError(maybeAppendHevcInstallHint(msg));
        // Only a platform-confirmed offline state may show "主播未开播".
        // Mislabelling transient failures (throttled sign API, DNS blip) as
        // offline was what forced users to refresh rooms that were actually live.
        const offline = isOfflineMessage(msg);
        setIsOfflineError(offline);
        endRoomSwitch(roomSwitchKey(platform, roomId), offline ? "offline" : "load failed");
        setPlayerIsLive(offline ? false : null);
        if (!offline) {
          // Transient failure: keep retrying in the background with backoff.
          // True offline rooms are excluded (they'd poll forever for nothing).
          const n = loadFailureCountRef.current++;
          if (!disposedRef.current) {
            // Fast ladder first (2.5s..30s), then a gentle 30s poll until the
            // room loads, switches, or the player closes.
            const delay = Math.min(30000, 2500 * 2 ** Math.min(n, 4));
            if (loadRetryTimerRef.current) clearTimeout(loadRetryTimerRef.current);
            loadRetryTimerRef.current = setTimeout(() => {
              loadRetryTimerRef.current = null;
              // Bail out if a newer reload superseded this session or the
              // player went away.
              if (disposedRef.current || activeSessionIdRef.current !== sessionId) return;
              try { invoke("frontend_log", { msg: `[player] load auto-retry #${n + 1} for [${platform}/${roomId}] after ${delay}ms` }).catch(() => {}); } catch {}
              void reloadStreamRef.current?.("refresh");
            }, delay);
            try { invoke("frontend_log", { msg: `[player] transient load failure, auto-retry #${n + 1} scheduled in ${delay}ms: ${msg.slice(0, 160)}` }).catch(() => {}); } catch {}
          }
        }
      } finally {
        reloadInFlightRef.current = false;
        const pending = pendingReloadRef.current;
        pendingReloadRef.current = null;
        if (pending) {
          // 必须走 ref 拿最新闭包：排队的切房若用本次（旧房间）闭包重跑，
          // 会反复加载旧房间，新房间永远轮不到（真机 8s timeout 实锤）。
          void reloadStreamRef.current?.(pending.trigger, pending.overrides);
        }
        if (isSessionActive(sessionId) && !loadFailed) {
          reconnectAttemptRef.current = 0;
          loadFailureCountRef.current = 0;
        }
      }
    },
    [currentLine, currentQuality, destroyPlayer, endRoomSwitch, isSessionActive, lineOptions, mountPlayer, platform, roomId, stopAllDanmakuBackends]
  );

  useEffect(() => {
    reloadStreamRef.current = reloadStream;
  }, [reloadStream]);
  // ---------------------------------------------------------------------------
  // Stall watchdog.
  //
  // On a LIVE stream a gap in the appended data (e.g. around a CDN re-sign
  // splice) never gets filled, so the <video> element simply freezes: no
  // `error` event, no `ended`, just a stuck currentTime. Users see a frozen
  // frame or a "refresh" prompt ("看着看着就停了") even though the proxy keeps
  // serving bytes. Detect it by watching currentTime progress and force a
  // reload, which rebuilds the player against the still-running proxy.
  // ---------------------------------------------------------------------------
  useEffect(() => {
    let lastTime = -1;
    let staleSamples = 0;
    let stallRecoveries = 0;
    let lastRecoveryAt = 0;
    let lastHeartbeat = Date.now();
    // 视频-only 冻结：音频在走 → currentTime 推进 → 上面的冻结看门狗判「健康」，
    // 但解码帧停住，用户看到「声音变了画面不变」，只能手点刷新。用累计解码帧数
    // （totalVideoFrames / webkitDecodedFrameCount）单独盯视频轨：时间在走而帧数
    // 连续不涨即判定冻结并自动重载。纯音频房间帧数恒 0，须先见过帧才武装；
    // 窗口隐藏时系统可能停解码，跳过避免误判重载循环。
    let lastDecodedFrames = -1;
    let lastFrameCur = -1;
    let videoFrozenSamples = 0;
    let sawVideoFrames = false;
    const VIDEO_FREEZE_SAMPLES = 2;
    const readDecodedFrames = (el: HTMLVideoElement): number | null => {
      try {
        if (typeof el.getVideoPlaybackQuality === "function") {
          const q = el.getVideoPlaybackQuality();
          if (q && typeof q.totalVideoFrames === "number") return q.totalVideoFrames;
        }
      } catch {}
      const wk = (el as any).webkitDecodedFrameCount;
      return typeof wk === "number" ? wk : null;
    };
    // 恢复预算绝不能「用完就彻底放弃」：直播是长时间挂着的场景，看门狗一旦触到
    // 上限就再也不重载，用户会永久停在冻结帧上（一直转圈，只能杀进程重开）。
    // 播放恢复健康后归还预算；预算耗尽也仍按冷却继续重试。
    const MAX_BURST = 3;
    const BURST_RESET_AFTER_MS = 120_000;
    const RETRY_COOLDOWN_MS = 30_000;

    let lastReplayReloadAt = 0;
    let replayReloads = 0;
    let lastReplayWindowAt = Date.now();

    let cushionEl: HTMLVideoElement | null = null;
    let cushionSlowSince = 0;
    let cushionCapped = false;
    const CUSHION_TARGET_MS = 4000;
    const CUSHION_MAX_SLOW_MS = 120_000;
    const restoreCushionRate = () => {
      if (cushionEl && cushionEl.playbackRate !== 1) cushionEl.playbackRate = 1;
    };
    const isPlayerVideo = (t: EventTarget | null): t is HTMLVideoElement =>
      t instanceof HTMLVideoElement && !!t.closest(".xgplayer");
    const onEndedCapture = (ev: Event) => {
      if (platform !== Platform.HUYA && platform !== Platform.DOUYU && platform !== Platform.DOUYIN) return;
      if (!isPlayerVideo(ev.target)) return;
      if (playerIsLiveRef.current === false) return;
      if (Date.now() - lastReplayReloadAt <= 8000 || replayReloads >= 6) return;
      lastReplayReloadAt = Date.now();
      replayReloads++;
      invoke("frontend_log", {
        msg: `[player] ${platform} LIVE video ended [${platform}/${roomId}] -> immediate reload (${replayReloads}/6)`
      }).catch(() => {});
      void reloadStreamRef.current?.("refresh");
    };
    const onTimeUpdateCapture = (ev: Event) => {
      if (platform !== Platform.HUYA) return;
      const el = ev.target;
      if (!isPlayerVideo(el)) return;
      if (el !== cushionEl) {
        cushionEl = el;
        cushionSlowSince = 0;
        cushionCapped = false;
      }
      if (el.paused || el.ended || playerIsLiveRef.current === false) {
        if (cushionSlowSince) {
          cushionSlowSince = 0;
          restoreCushionRate();
        }
        return;
      }
      let aheadMs = 0;
      try {
        const b = el.buffered;
        if (b.length) aheadMs = Math.max(0, (b.end(b.length - 1) - el.currentTime) * 1000);
      } catch {}
      if (aheadMs >= CUSHION_TARGET_MS) {
        cushionCapped = false;
        if (cushionSlowSince) {
          cushionSlowSince = 0;
          restoreCushionRate();
          invoke("frontend_log", {
            msg: `[player] huya cushion filled ahead=${Math.round(aheadMs)}ms -> rate 1.0`
          }).catch(() => {});
        }
        return;
      }
      if (cushionCapped) return;
      const now = Date.now();
      if (!cushionSlowSince) {
        cushionSlowSince = now;
        el.playbackRate = 0.95;
        invoke("frontend_log", {
          msg: `[player] huya shallow buffer ahead=${Math.round(aheadMs)}ms < ${CUSHION_TARGET_MS}ms -> rate 0.95`
        }).catch(() => {});
      } else if (now - cushionSlowSince >= CUSHION_MAX_SLOW_MS) {
        cushionCapped = true;
        cushionSlowSince = 0;
        restoreCushionRate();
        invoke("frontend_log", {
          msg: `[player] huya cushion slow cap ${CUSHION_MAX_SLOW_MS / 1000}s reached ahead=${Math.round(aheadMs)}ms -> rate 1.0`
        }).catch(() => {});
      }
    };
    document.addEventListener("ended", onEndedCapture, true);
    document.addEventListener("timeupdate", onTimeUpdateCapture, true);

    const id = window.setInterval(() => {
      const player: any = playerRef.current;
      const video: HTMLVideoElement | null =
        player?.video ??
        (document.querySelector(".xgplayer video") as HTMLVideoElement | null);
      // 直播流永远不该出现「重播」覆盖层：它只在代理结束响应（硬重同步/上游
      // 断开）后出现，此时 video 处于 ended/paused，下面的冻结看门狗会直接
      // return，`ended` 事件也可能被 flv 插件吞掉 —— 结果就是用户盯着重播按钮
      // 几十秒。检测到覆盖层**真的可见**才重连。
      // 注意：xgplayer 的 replay 插件节点常驻 DOM，隐藏时只是 display:none，
      // 只查 querySelector 会在正常播放时每 5s 误判一次 -> 无限重载循环。
      const replayOverlay = document.querySelector(".xgplayer-replay") as HTMLElement | null;
      const replayVisible =
        !!replayOverlay &&
        replayOverlay.isConnected &&
        getComputedStyle(replayOverlay).display !== "none" &&
        getComputedStyle(replayOverlay).visibility !== "hidden";
      if (replayVisible && Date.now() - lastReplayReloadAt > 8000 && replayReloads < 6) {
        lastReplayReloadAt = Date.now();
        replayReloads++;
        invoke("frontend_log", {
          msg: `[player] replay overlay VISIBLE on a LIVE stream [${platform}/${roomId}] (ended=${video?.ended} paused=${video?.paused}) -> reloading (${replayReloads}/6)`
        }).catch(() => {});
        void reloadStreamRef.current?.("refresh");
        return;
      }
      if (!video || video.paused || video.ended) {
        lastTime = -1;
        staleSamples = 0;
        return;
      }
      const cur = video.currentTime || 0;
      // 把播放器真实缓冲报给代理：代理只看得见自己的下载速率，而 CDN 是突发
      // 投递（虎牙实测 6~11Mbps 的窗口夹着 0.7~1.6Mbps 的窗口），单看速率会把
      // 缓冲满着的好端端播放判成饿死 → 换台 → 弹重播层重载（用户看到的就是
      // 每两分钟转圈一次）。缓冲充足时代理不换线。
      {
        let bufEnd = 0;
        try {
          const b = video.buffered;
          if (b.length) bufEnd = b.end(b.length - 1);
        } catch {}
        const aheadMs = Math.max(0, Math.round((bufEnd - cur) * 1000));
        invoke("report_client_buffer", { aheadMs }).catch(() => {});
      }
      if (lastTime >= 0 && Math.abs(cur - lastTime) < 0.15) {
        staleSamples++;
      } else {
        staleSamples = 0;
        // 播放确实在走：健康一段时间后把恢复预算还给看门狗。
        if (lastRecoveryAt && Date.now() - lastRecoveryAt > BURST_RESET_AFTER_MS) {
          stallRecoveries = 0;
        }
        if (Date.now() - lastReplayWindowAt > BURST_RESET_AFTER_MS) {
          replayReloads = 0;
          lastReplayWindowAt = Date.now();
        }
      }
      lastTime = cur;

      const decodedFrames = readDecodedFrames(video);
      const frameTimeAdvanced = lastFrameCur >= 0 && cur - lastFrameCur >= 0.15;
      if (
        decodedFrames !== null &&
        playerIsLiveRef.current !== false &&
        !document.hidden &&
        video.readyState >= 2
      ) {
        if (decodedFrames > 0) sawVideoFrames = true;
        let frameAheadMs = 0;
        try {
          const b = video.buffered;
          if (b.length) frameAheadMs = Math.max(0, (b.end(b.length - 1) - cur) * 1000);
        } catch {}
        if (
          sawVideoFrames &&
          lastDecodedFrames >= 0 &&
          decodedFrames === lastDecodedFrames &&
          frameTimeAdvanced &&
          frameAheadMs > 500
        ) {
          videoFrozenSamples++;
        } else {
          videoFrozenSamples = 0;
        }
        lastDecodedFrames = decodedFrames;
      } else {
        videoFrozenSamples = 0;
      }
      lastFrameCur = cur;

      const canRecover =
        stallRecoveries < MAX_BURST || Date.now() - lastRecoveryAt >= RETRY_COOLDOWN_MS;
      const needSamples = platform === Platform.HUYA && video.readyState < 2 ? 2 : 3;
      if (staleSamples >= needSamples && canRecover) {
        // Three consecutive frozen samples (~15s): describe the buffered state
        // first - this is the evidence that distinguishes "proxy stopped
        // feeding" from "player has a hole it cannot play through".
        let buf = "";
        try {
          const b = video.buffered;
          const parts: string[] = [];
          for (let i = 0; i < b.length && i < 6; i++) {
            parts.push(`${b.start(i).toFixed(1)}-${b.end(i).toFixed(1)}`);
          }
          buf = parts.join(",");
        } catch {
          buf = "n/a";
        }
        stallRecoveries++;
        lastRecoveryAt = Date.now();
        staleSamples = 0;
        const holeAhead = (() => {
          try {
            const b = video.buffered;
            for (let i = 0; i < b.length; i++) {
              if (b.start(i) <= cur && cur < b.end(i)) {
                const next = i + 1 < b.length ? b.start(i + 1) : null;
                return next === null ? "none" : `${(next - b.end(i)).toFixed(1)}s`;
              }
            }
            return "outside";
          } catch {
            return "n/a";
          }
        })();
        invoke("frontend_log", {
          msg: `[player] STALL detected [${platform}/${roomId}] time=${cur.toFixed(1)} buffered=[${buf}] holeAhead=${holeAhead} readyState=${video.readyState} networkState=${video.networkState} needSamples=${needSamples} recovery=${stallRecoveries} (burst=${MAX_BURST}) -> reloading`
        }).catch(() => {});
        void reloadStreamRef.current?.("refresh");
        return;
      }

      if (videoFrozenSamples >= VIDEO_FREEZE_SAMPLES && canRecover) {
        stallRecoveries++;
        lastRecoveryAt = Date.now();
        videoFrozenSamples = 0;
        lastDecodedFrames = -1;
        lastFrameCur = -1;
        sawVideoFrames = false;
        invoke("frontend_log", {
          msg: `[player] VIDEO-ONLY freeze [${platform}/${roomId}] time=${cur.toFixed(1)} decodedFrames stuck while audio advancing readyState=${video.readyState} samples=${VIDEO_FREEZE_SAMPLES} recovery=${stallRecoveries} (burst=${MAX_BURST}) -> reloading`
        }).catch(() => {});
        void reloadStreamRef.current?.("refresh");
        return;
      }

      if (Date.now() - lastHeartbeat >= 60000) {
        lastHeartbeat = Date.now();
        let end = 0;
        try {
          const b = video.buffered;
          if (b.length) end = b.end(b.length - 1);
        } catch {}
        invoke("frontend_log", {
          msg: `[player] alive [${platform}/${roomId}] time=${cur.toFixed(1)} bufferedEnd=${end.toFixed(1)} ahead=${(end - cur).toFixed(1)}s readyState=${video.readyState}`
        }).catch(() => {});
      }
    }, 5000);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("ended", onEndedCapture, true);
      document.removeEventListener("timeupdate", onTimeUpdateCapture, true);
      restoreCushionRate();
    };
  }, [platform, roomId]);

  useEffect(() => {
    if (platform !== Platform.HUYA) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen<{ room: string; line: string }>("huya-line-fallback", (event) => {
      if (disposed) return;
      const { room, line } = event.payload ?? { room: "", line: "" };
      if (String(room) !== roomId) return;
      if (!lineOptionsRef.current.some((o) => o.key === line)) return;
      invoke("frontend_log", {
        msg: `[player] proxy auto-switched huya line [${platform}/${roomId}] -> ${line} (badge sync only, no reload)`
      }).catch(() => {});
      if (currentLineRef.current !== line) {
        proxyLineSyncRef.current = currentQualityRef.current;
        setCurrentLine(line);
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    let unlistenLost: (() => void) | undefined;
    let lastLostReloadAt = 0;
    void listen<{ room: string; line: string | null }>("huya-upstream-lost", (event) => {
      if (disposed) return;
      const { room, line } = event.payload ?? { room: "", line: null };
      if (String(room) !== roomId) return;
      if (playerIsLiveRef.current === false) return;
      if (Date.now() - lastLostReloadAt < 8000) return;
      if (reconnectAttemptRef.current >= MAX_AUTO_RECONNECT) return;
      lastLostReloadAt = Date.now();
      reconnectAttemptRef.current++;
      invoke("frontend_log", {
        msg: `[player] huya upstream lost [${platform}/${roomId}] -> immediate reload (line=${line ?? "auto"})`
      }).catch(() => {});
      void reloadStreamRef.current?.("refresh", { line: line ?? null });
    }).then((fn) => {
      if (disposed) fn();
      else unlistenLost = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
      unlistenLost?.();
    };
  }, [platform, roomId]);


  useEffect(() => {
    // Create a per-mount generation id to guard delayed stop against StrictMode(dev) remounts.
    (globalThis as any).__DTV_PLAYER_MOUNT_GEN = ((globalThis as any).__DTV_PLAYER_MOUNT_GEN ?? 0) + 1;
    mountGenRef.current = (globalThis as any).__DTV_PLAYER_MOUNT_GEN;
    return () => {
      disposedRef.current = true;
      destroyPlayer();

      const capturedGen = mountGenRef.current;
      const stopAll = () => {
        const currentGen = (globalThis as any).__DTV_PLAYER_MOUNT_GEN ?? 0;
        if (currentGen !== capturedGen) return;
        void stopAllDanmakuBackends();
        void stopAllProxies();
      };
      if (process.env.NODE_ENV === "development") {
        window.setTimeout(stopAll, 200);
      } else {
        stopAll();
      }
    };
  }, [destroyPlayer, stopAllDanmakuBackends, stopAllProxies]);

  useEffect(() => {
    disposedRef.current = false;
    void reloadStream("refresh");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [platform, roomId]);

  useEffect(() => {
    // Keep danmu overlay + controls in sync
    import("@/components/player/danmuOverlay")
      .then((mod: any) => {
        mod.applyDanmuOverlayPreferences?.(danmuOverlayRef.current, danmuSettings, isDanmuEnabled, playerRef.current?.root as any);
        mod.syncDanmuEnabledState?.(danmuOverlayRef.current, danmuSettings, isDanmuEnabled, playerRef.current?.root as any);
      })
      .catch(() => {});

    try {
      persistDanmuPreferences({ enabled: isDanmuEnabled, settings: danmuSettings });
    } catch {
      // ignore
    }

    try {
      danmuTogglePluginRef.current?.setState?.(isDanmuEnabled);
      danmuSettingsPluginRef.current?.setSettings?.(danmuSettings);
    } catch {
      // ignore
    }
  }, [danmuSettings, isDanmuEnabled]);

  useEffect(() => {
    try {
      persistDanmuKeywordBlockPreferences(danmuKeywordBlock);
    } catch {
      // ignore
    }

    try {
      danmuKeywordBlockPluginRef.current?.setPreferences?.(danmuKeywordBlock);
    } catch {
      // ignore
    }
  }, [danmuKeywordBlock]);

  useEffect(() => {
    try {
      qualityPluginRef.current?.setOptions?.([...qualityOptions]);
      qualityPluginRef.current?.updateLabel?.(currentQuality);
      linePluginRef.current?.setOptions?.([...lineOptions]);
      linePluginRef.current?.updateLabel?.(lineOptions.find((o) => o.key === resolveCurrentLineFor(lineOptions, currentLine))?.label ?? "线路");
    } catch {
      // ignore
    }
  }, [currentLine, currentQuality, lineOptions]);

  useEffect(() => {
    // quality / line change triggers reload (debounced a bit)
    if (!qualityReloadArmedRef.current) {
      qualityReloadArmedRef.current = true;
      return;
    }
    if (proxyLineSyncRef.current !== null) {
      const qualityAtSync = proxyLineSyncRef.current;
      proxyLineSyncRef.current = null;
      if (qualityAtSync === currentQuality) return;
    }
    const id = window.setTimeout(() => void reloadStream("quality"), 80);
    return () => window.clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentQuality, currentLine]);

  const followPayload = useMemo<FollowedStreamer>(() => {
    const fp: FollowPlatform =
      platform === Platform.DOUYU
        ? "DOUYU"
        : platform === Platform.DOUYIN
          ? "DOUYIN"
          : platform === Platform.HUYA
            ? "HUYA"
            : "BILIBILI";

    return {
      id: roomId,
      platform: fp,
      nickname: playerAnchorName || roomId,
      avatarUrl: playerAvatar || "",
      roomTitle: playerTitle || "",
      currentRoomId: roomId,
      liveStatus: "UNKNOWN"
    };
  }, [platform, playerAnchorName, playerAvatar, playerTitle, roomId]);

  return (
    <div
      className={`player-page${chromeHiddenClass}`}
      ref={pageRef}
      onPointerDownCapture={onPlayerPointerDownCapture}
      onPointerMoveCapture={onPlayerPointerMoveCapture}
      onPointerUpCapture={onPlayerPointerUpCapture}
      onPointerCancelCapture={onPlayerPointerUpCapture}
    >
      {isWindows ? (
        <div className="player-window-controls" data-tauri-drag-region="false" aria-label="窗口控制">
          <button type="button" className="window-btn" data-tauri-drag-region="false" aria-label="最小化" onClick={() => void minimizeWindow()}>
            <svg viewBox="0 0 24 24" fill="none">
              <path d="M6 12h12" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
            </svg>
          </button>
          <button
            type="button"
            className="window-btn"
            data-tauri-drag-region="false"
            aria-label={isMaximized ? "还原" : "最大化"}
            onClick={() => void toggleMaximizeWindow()}
          >
            {!isMaximized ? (
              <svg viewBox="0 0 24 24" fill="none">
                <rect x="6.5" y="6.5" width="11" height="11" rx="1.6" stroke="currentColor" strokeWidth="1.8" />
              </svg>
            ) : (
              <svg viewBox="0 0 24 24" fill="none">
                <path d="M9 7.5h8a2 2 0 0 1 2 2v8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
                <rect x="5.5" y="9.5" width="11" height="11" rx="1.6" stroke="currentColor" strokeWidth="1.8" />
              </svg>
            )}
          </button>
          <button
            type="button"
            className="window-btn window-btn--close"
            data-tauri-drag-region="false"
            aria-label="关闭软件"
            onClick={() => void closeWindow()}
          >
            <svg viewBox="0 0 24 24" fill="none">
              <path d="M7 7l10 10" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
              <path d="M17 7L7 17" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
            </svg>
          </button>
        </div>
      ) : null}

      <div className="player-layout">
        <div className="main-content">
          <div className="player-container player-container--solo">
            <div className="video-container">
              <div className="player-topbar">
                <div className="player-topbar-left">
                  <button
                    type="button"
                    className="player-close-btn"
                    title="关闭"
                    aria-label="关闭"
                    onClick={() => {
                      if (onRequestCloseAction) onRequestCloseAction();
                      else router.back();
                    }}
                  >
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      width="22"
                      height="22"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.6"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <line x1="18" y1="6" x2="6" y2="18" />
                      <line x1="6" y1="6" x2="18" y2="18" />
                    </svg>
                  </button>

                  <div className="player-topbar-streamer" title={playerTitle || roomId}>
                    <div className="player-topbar-avatar">
                      {playerAvatar ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={getAvatarSrc(platform, playerAvatar)} alt={playerAnchorName ?? roomId} />
                      ) : (
                        <div className="player-topbar-avatarFallback">{(playerAnchorName || roomId || "D").charAt(0).toUpperCase()}</div>
                      )}
                    </div>
                    <div className="player-topbar-meta">
                      <div className="player-topbar-title">{playerTitle || roomId}</div>
                      <div className="player-topbar-sub">
                        {playerAnchorName || "未知主播"} · ID:{roomId}
                      </div>
                    </div>
                    <div className={`player-topbar-status ${playerIsLive === false ? "is-offline" : "is-live"}`}>
                      {isLoadingStream ? "加载中" : playerIsLive === false ? "未开播" : "直播中"}
                    </div>
                    {platform === Platform.BILIBILI ? (
                      <BilibiliCookieControls
                        variant="player"
                        guestHint="未登录最高 720P"
                        onCookieChanged={() => {
                          // 登录态一变就按当前档位（默认原画）重新取流：
                          // 登录后 B 站才兑现 1080p 原画。
                          void reloadStreamRef.current?.("refresh");
                        }}
                      />
                    ) : null}
                    {platform === Platform.DOUYU || platform === Platform.HUYA ? (
                      <PlatformCookieControls
                        platform={platform === Platform.DOUYU ? "douyu" : "huya"}
                        variant="player"
                        guestHint={platform === Platform.DOUYU ? "未登录最高蓝光4M" : undefined}
                        onCookieChanged={() => {
                          // 登录后按当前档位（默认原画）重新取流：
                          // 斗鱼游客 getH5Play 会 rateSwitch 降档，带 cookie 才可能兑现原画。
                          void reloadStreamRef.current?.("refresh");
                        }}
                      />
                    ) : null}
                    <button
                      type="button"
                      className={`player-topbar-follow ${isFollowed ? "is-following" : ""}`}
                      onClick={() => {
                        if (isFollowed) follow.unfollowStreamer(followPayload.platform, followPayload.id);
                        else follow.followStreamer(followPayload);
                      }}
                    >
                      {isFollowed ? "取关" : "关注"}
                    </button>
                  </div>
                </div>
              </div>

              <div ref={playerContainerRef} className="video-player" />

              {isLoadingStream ? (
                <div className="loading-player" style={{ position: "absolute", inset: 0, zIndex: 20 }}>
                  <div className="spinner" aria-hidden="true">
                    <div className="spinner-track" />
                    <div className="spinner-head" />
                    <div className="spinner-dot" />
                  </div>
                  <div className="loading-text" role="status" aria-live="polite">
                    {`加载中 · ${PLATFORM_CN_LABEL[platform] ?? platform} ${roomId}`}
                  </div>
                </div>
              ) : null}

              {streamError ? (
                <div className={isOfflineError ? "offline-player" : "error-player"} style={{ position: "absolute", inset: 0, zIndex: 20 }}>
                  <div style={{ padding: 18, width: "min(520px, 92vw)", margin: "0 auto", textAlign: "left" }}>
                    <div style={{ fontSize: 14, fontWeight: 800, marginBottom: 10 }}>{isOfflineError ? "主播未开播" : "加载失败（正在自动重试）"}</div>
                    <div style={{ color: "var(--secondary-text)", fontWeight: 600, whiteSpace: "pre-wrap" }}>{streamError}</div>
                    <div style={{ display: "flex", gap: 10, marginTop: 14, justifyContent: "flex-start" }}>
                      <button className="retry-btn" onClick={() => void reloadStream("refresh")}>
                        再试一次
                      </button>
                    </div>
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </div>
      <CastDialog open={castOpen} onClose={() => setCastOpen(false)} platform={platform} roomId={roomId} onCastSuccess={() => { playerRef.current?.pause?.(); setCastOpen(false); }} />
    </div>
  );
}

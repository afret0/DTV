# DTV 仓库长期约定

本文件记录**每次会话都要用到、踩过就会翻车**的事实。全局个人规矩（改完自动构建提交 push、
业务设计先问、只做范围内的活等）已在用户级 instructions 里，这里只写 DTV 特有的部分。

## 项目形态

Tauri 2 桌面 + Android 直播聚合播放器，支持 斗鱼 / 虎牙 / 抖音 / B站。

- 前端 `web/`：React + TS + Next.js（`output: "export"` 静态导出，dev 端口 2896）+ xgplayer；根目录 `vite.config.ts` 是历史遗留，别被它误导
- 后端 `src-tauri/src/`：Rust
- npm scripts 都转发到 `web/`（`dev` / `build` / `preview` / `tauri`）

关键位置：

| 路径 | 职责 |
| --- | --- |
| `web/src/components/player/MainPlayer.tsx` | 取流 / 挂载 / 切房编排（全局只有一个实例） |
| `web/src/components/player/playerControlsPlugins.ts` | xgplayer 控制插件，含 `VolumeControl` |
| `web/src/components/player/constants.ts` | 音量与弹幕偏好的存储契约 |
| `web/src/services/lanSync.ts` | 云 / 局域网配置合并引擎 |
| `web/src/services/cloudSync.ts` | 同步调度与 OSS 计费闸门 |
| `web/src/platforms/` | 各平台取流与画质 |
| `src-tauri/src/proxy.rs`、`flv_relay.rs` | 本地代理与 FLV 中继 |
| `src-tauri/src/cloud_sync.rs` | OSS / WebDAV 读写 |
| `src-tauri/src/platforms/douyin/flv_probe.rs` | FLV walk + H264 SPS 真宽高解析（选流实测朝向） |

## 验证命令（别用错）

- **类型检查必须** `npx tsc -p web/tsconfig.json --noEmit`。
  根目录 `npx tsc --noEmit` 是**假绿**：根 `tsconfig.json` 的 include 是 `src/**`，
  而仓库根**没有 `src/` 目录**，等于一个文件都没查。
- 前端构建：`npm -C web run build`
- Rust：`cargo test --lib <filter>`，并发 flaky 时加 `-- --test-threads=1`
- 仓库**没有 ESLint 配置 / lint script**，web 侧没有可用的格式化检查，不要凭空造一个。
- web 侧无测试框架；UI 交互回归用浏览器实测：`npm -C web run dev`（2896）+ 往 localStorage
  种 `followedStreamers` / `followFolders` / `followListOrder` 三个键后刷新 + Playwright
  mouse.down/move/up 模拟。Tauri `invoke` 在纯浏览器里必报错，但列表渲染与拖拽不依赖它。

## 构建工具链（最容易翻车）

### 桌面 dmg

**构建前必须** `export PATH="$HOME/.cargo/bin:$PATH"`。
shell 默认 `rustc` 是 Homebrew stable，而 `src-tauri/rust-toolchain.toml` 钉的是
`channel = "nightly"`；用错会在 `tars-stream` 报 **E0554**（`#![feature]` 不能在 stable 上用）。

```bash
export PATH="$HOME/.cargo/bin:$PATH"
./node_modules/.bin/tauri build --bundles dmg
```

用仓库本地的 `node_modules/.bin/tauri`，别依赖 `pnpm`：本机 pnpm 走 corepack，缓存坏过
（2026-11-19 报 `Cannot find module .../corepack/v1/pnpm/.../pnpm.cjs`）。
tauri.conf.json 的 beforeBuildCommand 走 npm，不受 pnpm 影响。

**本机 dmg 打包会卡在 Finder AppleScript（3.1.105 实证，环境限制非代码 bug）**：`tauri build --bundles dmg`
的 Rust 编译与 `DTV.app`  bundling 都成功，但最后 `bundle_dmg.sh` 的 Finder 美化 AppleScript
（`osascript` 设窗口/图标位置）在本机环境必失败 → 整个命令报 `failed to run bundle_dmg.sh`，
**不产出最终 dmg**。此时 `bundle/macos/DTV.app` 仍是完整新包，且失败前挂载的 `rw.<pid>.DTV_<版本>_aarch64.dmg`
（`hdiutil info` 查 `/dev/diskN` → `/Volumes/dmg.XXXX`）内含可用 DTV.app。两条收尾路：
① 替换 `/Applications/DTV.app` 直接从该挂载 dmg 取 app（仍属 dmg 源，替换后 `hdiutil detach /dev/diskN -force`）；
② 要最终 dmg 就手动跑 `bundle_dmg.sh --skip-jenkins --volname DTV <out.dmg> <src目录>`（src 目录放 DTV.app + Applications 软链），
`--skip-jenkins` 跳过 AppleScript 即成功（已验证产出 21MB 压缩 dmg）。**3.1.106 起发布也走本机**，
撞上此限制时发布用的最终 dmg 必须走 ② 补出（`rw.*` 临时镜像不是可发布产物）。
失败残留的 `rw.*.dmg` 与挂载记得清理。

### Android apk

环境变量每条 export **单独一行**（同一句里后一个赋值引用不到前一个）：

```bash
export PATH="$HOME/.cargo/bin:$PATH"
export ANDROID_HOME=$HOME/Library/Android/sdk
export NDK_HOME=$HOME/Library/Android/sdk/ndk/27.0.12077973
export BINDGEN_EXTRA_CLANG_ARGS="--sysroot=$NDK_HOME/toolchains/llvm/prebuilt/darwin-x86_64/sysroot"
./node_modules/.bin/tauri android build --apk
```

- NDK 用**本机实际装好的 27.x**（先 `ls ~/Library/Android/sdk/ndk` 核对；本机 2026-12-28 核实为 `27.0.12077973`，多机可能不同）；**28.x 会让 rquickjs-sys 的 bindgen 失败，别用**；缺 `BINDGEN_EXTRA_CLANG_ARGS` 会报 `stdio.h not found`。
- **universal apk 需四个 android target 全装**：`aarch64-linux-android`/`armv7-linux-androideabi`/`x86_64-linux-android`/`i686-linux-android`。缺 i686 时 `rustBuildX86Release` 报 `can't find crate for core/std`（2027-01-02 实证）。`rustup target add i686-linux-android` 走 Clash 极慢时改国内镜像：`RUSTUP_DIST_SERVER=https://rsproxy.cn rustup target add i686-linux-android`（秒装，与 flutter-io.cn 同类国内源）。
- **dmg 与 apk 必须串行**：同一个 cargo workspace 锁，并行会互相阻塞/失败。
- **Gradle wrapper 下新发行包/新依赖必须走 Clash**：wrapper 的 JVM 不读 shell 的 proxy env，直连 services.gradle.org 必失败（2026-12-28 实测）；构建前 `export GRADLE_OPTS="-Dhttp.proxyHost=127.0.0.1 -Dhttp.proxyPort=1087 -Dhttps.proxyHost=127.0.0.1 -Dhttps.proxyPort=1087"`（走既有 Clash，禁直连）。
- **Gradle 9 适配（2026-12-28 用户拍板改 BuildTask 适配，两处都已落）**：① tauri 模板 `gen/android/buildSrc/.../BuildTask.kt` 的 `project.exec { args(...) }` DSL 在 Gradle 9 已删除（报 `Unresolved reference 'args'`），改 `open class BuildTask @Inject constructor(private val execOperations: ExecOperations)` + `execOperations.exec { ... }`（javax.inject.Inject / org.gradle.process.ExecOperations）；② wrapper 钉 **9.5.1**（9.5 系实际发行版本号，无 `9.5` 裸名）：AGP 8.11 依赖 Gradle 9.6+ 已删除的 InternalProblems 内部 API，9.7.1 直接起不来（Gradle 官方报错指引 use Gradle 9.5），升 AGP 9.x 风险大不采；9.5.1 实测出包成功。**3.1.104 起 gen/android 已入库**（发布 CI 需要），Gradle 9 两处修复随仓库走；tauri 重新 init/升级 CLI 仍可能覆盖它们——复发就照此重打，别回退到 Gradle 8。`tauri.settings.gradle`（含本机绝对路径）与 generated Kotlin/jniLibs/.so 由 gen/android 内层 .gitignore 排除，别把它们 add 进库。
- 产物 `src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release-unsigned.apk`
  —— **文件名不带版本号**，拷之前先看 mtime 确认是本轮新包。
- 签名（本机用 debug key）：

```bash
BT=$ANDROID_HOME/build-tools/36.0.0
$BT/zipalign -f -p 4 <unsigned.apk> /tmp/aligned.apk
$BT/apksigner sign --ks ~/.android/debug.keystore \
  --ks-pass pass:android --key-pass pass:android \
  --out ~/Downloads/DTV-<版本号>-universal.apk /tmp/aligned.apk
```

### 替换本机 /Applications/DTV.app 并自动重启（每次出包自动，2026-12-10/12-11 用户确认）

用户原话：「每次打包自动帮我更换应用程序里面的 app 为最新的版本」「你直接把我运行的
app 替换掉, 每次我还要重新安装麻烦死了」。dmg 构建完成后**自动把 `/Applications/DTV.app`
换成本轮新包并重新拉起**，不再等用户手动装/手动开。

- **dmg 打包会清掉 `bundle/macos/DTV.app`**（日志 `Cleaning ... DTV.app`，实测打包后该目录为空），
  所以替换源只能从 dmg 里取，不能拷 `bundle/macos`。
- 替换前必须完全退出 App：本机 App **忽略 SIGTERM**，在运行就 `kill -9 <pid>`
  （**进程名是小写 `dtv`**，`pgrep -x dtv` 拿 pid；大写 `DTV` 匹配不到，会漏杀旧实例导致
  替换后 `open` 只是聚焦旧进程、版本没变——这正是用户「每次还要重装」的根因。没运行就跳过；
  pid 为空时不要执行 kill，单独一条命令判空）。
- 步骤（已验证，3.1.92 实测替换成功；2026-12-11 起重启步骤）：

```bash
DMG=src-tauri/target/release/bundle/dmg/DTV_<版本号>_aarch64.dmg
hdiutil attach "$DMG" -nobrowse -mountpoint /tmp/dtv-dmg-mount
pid=$(pgrep -x dtv); [ -n "$pid" ] && kill -9 "$pid"
rm -rf /Applications/DTV.app
cp -R /tmp/dtv-dmg-mount/DTV.app /Applications/DTV.app
xattr -dr com.apple.quarantine /Applications/DTV.app 2>/dev/null
hdiutil detach /tmp/dtv-dmg-mount
defaults read /Applications/DTV.app/Contents/Info.plist CFBundleShortVersionString
open /Applications/DTV.app
```

- 核验：版本号打印**必须等于本轮版本号**，否则替换失败，停下报告；`open` 后
  `pgrep -x dtv` 应能拿到新 pid（App 已被自动拉起，用户无需手动开）；再 `ps aux | grep DTV.app/Contents/MacOS`
  确认启动时间在替换之后。
- 只动 `/Applications`，与 apk 构建无 cargo 锁冲突；放在 dmg 之后即可。

## 主窗口隐形自愈（3.1.99 起，改窗口/状态记忆前先读）

用户报「mac app 没反应了 没画面了」但进程活着、有声音：真机取证（2026-12-12）是
**窗口状态文件把 main 记成 4×4 像素 + 屏幕外坐标**（外接 4K 屏负坐标系，
`~/Library/Application Support/com.dtv.app/.window-state.json`）。
tauri-plugin-window-state 2.5.0 在 Moved/Resized 事件里盲存几何（含 macOS 退出动画/
显示器重排瞬间的畸形值），RunEvent::Exit 落盘，下次启动盲恢复 → 隐形窗口。

- 自愈在 `lib.rs heal_main_window_geometry`（desktop only）：**必须事件驱动**——
  setup 里立即查一次 + 监听 main 的 `Resized/Moved`，畸形几何出现即治。
  真机实测（2026-12-12）：插件恢复走 on_webview_ready，**晚于 setup**，
  只在 setup 查一次会先看到健康默认值、随后被坏状态覆盖（第一版就这样白修）。
  判定：尺寸 <200×150 或不与任何 `available_monitors` 相交 → 重置 1440×810（conf 默认）
  并**显式居中到主显示器**（primary_monitor 物理坐标算居中再 set_position；
  `center()` 按「当前显示器」居中，双屏下实测落到半出屏的位置，别用它），
  打 `[window] skip` 日志；每次启动最多治 3 次（实测恢复与治愈的事件会互相覆盖
  2-3 轮才收敛；也防用户故意缩超小窗时被无限顶回）。**别删这个守卫**；kill -9 替换
  流水线不触发 Exit 落盘，坏状态一旦写出会跨启动传染，只能靠自愈兜底。
  本机双屏布局（NSScreen 实测）：内建 1920×1200 逻辑 @(0,0)，Mi TV 1920×1080 @(-1920,68)
  在左侧——用户常把窗口放电视屏，负坐标本身不是病，**尺寸个位数/完全不相交才是**。
- 现场急救（不改代码）：AX 的 Window 菜单「Move to Built-in Display」能把隐形窗拉回主屏；
  状态文件可直接改 main 为 1440×810 居中（app 运行中改安全：插件只在启动读、退出写）。
- 排查口诀：`pgrep -x dtv` 活着 + AX 树正常 + 坐标全负/尺寸个位数 = 隐形窗口，不是 WebView 挂。

## 版本号

用户可感知的改动要**同步 bump 三处**：`package.json`、`web/package.json`、`src-tauri/tauri.conf.json`。

`src-tauri/Cargo.toml` 的版本号**有意不动**（停在 3.1.73），不要去「顺手对齐」。

提交信息格式：`<版本号>: <中文描述>`。

## 更新链（3.1.104 起；3.1.106 发布改本机；3.1.107 镜像优先+异步 release，改这块前先读）

用户拍板：**应用内下载安装**，平台只发 mac arm dmg + universal apk，
签名用本机 debug.keystore（密码 android、alias androiddebugkey——保证已装手机覆盖
升级不断签名；CI 兜底通道的同一把钥匙存在 repo secret `DTV_KEYSTORE_BASE64`）。
**2027-01-02 用户拍板：不再用 GitHub runner 打包，改本机打包发布**。

- **检查更新镜像优先（3.1.107 用户拍板）**：`version_check.rs` 先查 WebDAV 镜像
  `https://webdav.afreto.top/updates/dtv/?json`（dufs JSON 列举，no_proxy 国内直连，8s 超时）
  → 取最大三段版本目录 → 目录 `?json` 里**有 `.sha256` 副文件的包才算完整资产**（照 flutter
  update_mirror 语义）；镜像失败/无完整包回落 GitHub `api.github.com/repos/afret0/DTV/releases/latest`
  （独立 reqwest client 走系统代理；共享 client 是 no_proxy 的，别复用它查 GitHub——中国直连必超时）。
  资产 url 仍填 GitHub download 形状（TS/下载守卫不变），下载时再解析镜像。
  旧版查上游作者的 workers.dev（永远 3.0.3）导致「永远已是最新」，别改回去。
- **发布 = 本机 `scripts/publish_release.sh`**（任务收尾出包后跑，见「任务完成后」节）：
  版本读 tauri.conf.json，dmg 取构建输出/~/Downloads、apk 取 ~/Downloads 已签名包，
  资产命名 `DTV-<版本>-aarch64.dmg` / `DTV-<版本>-universal.apk`（横杠，与 CI 时代一致；
  应用选资产只认扩展名）。**先直传 WebDAV 镜像 `/updates/dtv/<ver>/`（包+`.sha256` 副文件，
  镜像只保留最近 2 个版本）→ 后台异步 `scripts/publish_github.sh` 发 GitHub release**
  （2027-01-02 用户拍板「本地打包传 webdav 再异步传 github release，又快又不阻塞」；
  幂等 --clobber，保留最近 10 个 release，日志 src-tauri/target/release/publish_<ver>.log）。
  **gh 必须 `GH_REPO=afret0/DTV`**（origin 是 fork，gh 默认解析到上游作者仓库
  chen-zeong/DTV，脚本已内置），走既有 Clash 代理。
- **release.yml 仅 `workflow_dispatch` 手动兜底**（本机打包坏掉时在 Actions 页手点）：
  push 不再触发任何 CI 构建。旧 tag 触发的 build.yml / windows-build.yml **已删除**——
  gh release create 会建 tag，留着它们会被级联触发（新增 workflow 时同样注意）。
  CI 用 npm（双 lock 都在），别换成 pnpm（本机 corepack 坏过）。
- **应用内下载安装**（navbar 更新弹窗）：`download_update_cmd`（URL 必须
  `github.com/afret0/DTV/releases/download/` 前缀、文件名防穿越、apk≥1MB/dmg≥5MB、
  `.part` 原子落盘到 app_cache_dir/updates、事件 `update-download-progress` 200ms 节流；
  **3.1.107 镜像优先下载**：从 GitHub URL 解析版本+文件名 → GET 镜像 `.sha256` 副文件（64hex）
  + HEAD 包 → 镜像下载并 sha256 校验，不符/失败自动回落 GitHub 直链；镜像 no_proxy 国内直连）→
  mac 走 `install_update_cmd`（hdiutil attach → ditto 到同级 staging → rename 三步 swap
  带失败回滚 → sleep 1 open 新包 → app.exit；**不能 app.restart()**——旧二进制已被改名，
  restart 会拉起旧包）；Android 走 `plugin:update-install|install_apk`。
- **Android 安装插件**：`gen/android/.../UpdateInstallPlugin.kt`（@TauriPlugin，方法名
  **installApk 驼峰**——core 会 `heck::AsLowerCamelCase` 转换 JS 命令名）；Kotlin 侧无
  权限时先跳系统「安装未知应用」设置页并 reject `need_install_permission`，前端提示后
  用户再点一次。FileProvider（manifest 既有 `${applicationId}.fileprovider` + cache-path）
  覆盖 app_cache_dir，无需改 file_paths。R8 keep 由 tauri-android consumer-rules 的
  `@TauriPlugin` 规则自动覆盖，别另写 proguard。
- **inline 插件 ACL 三件套缺一不可**（踩过才知道）：① `build.rs`
  `tauri_build::Attributes::new().plugin("update-install", InlinedPlugin::new()
  .commands(&["install_apk"]).default_permission(AllowAllCommands))`；
  ② capability 加 `"update-install:default"`；③ 插件名必须 **kebab-case**
  （`update_install` 带下划线直接被 ACL 解析拒掉）。JS/移动端命令不经 Rust
  invoke_handler，直通 Kotlin PluginManager，方法名=命令的 lowerCamelCase。
- **回归配方**：会话 files/update_flow_test.py（mock check_version_cmd 带 assets +
  listen 回调捕获 + 下载进度事件回放），覆盖 mac 下载安装 / android 安装 / 权限引导 /
  windows 与无 assets 时只留跳转按钮。
- 浏览器实测 Esc 关不掉播放器 overlay（xgplayer keyShortcut 吞键嫌疑），
  回归脚本关闭播放器一律 DOM click `button[aria-label="关闭播放器"]`，别用 Esc。

## 任务完成后：自动提交 push + 出包（本仓库例外，2026-11-19 用户确认）

本仓库 2026-11-19 即获用户常设授权：任务完成后**自动 commit + 自动 push，不再逐次询问**，
并构建最新 dmg 与 apk（全局规矩 2026-12-18 起也改为任务完成自动 commit+push，本仓库不再是例外，口径一致）。

- 前提不变：改动本身要先经用户同意（未经同意不动代码）；只提交本轮范围内的改动。
- 顺序沿用全局流程：验证 → 构建 dmg → **替换本机 /Applications/DTV.app 并自动重启**（见上节）→ 构建 apk（串行）→ 拷产物到 `~/Downloads` → commit → push →
  **本轮 bump 过版本号时跑 `scripts/publish_release.sh` 本机发布**（3.1.106 起，见「更新链」节），
  `gh release view v<版本> -R afret0/DTV` 核对两个资产齐全再收尾；发布失败要报告并修复，不能让版本断更。
  未 bump 版本号的收尾（纯文档 / instructions / 脚本改动）也出包替换本机 app，但不发布新 release
  （release 已存在时脚本只会 --clobber 覆盖同版本资产，可用于补包）。
- commit message 沿用 `<版本号>: <中文描述>` + Copilot trailer；push 到 origin 当前分支。
- 构建或验证失败：不 commit 不 push，先报告失败原因。push 遇远程更新 / hooks 拦截：停下报告，不 force、不 amend。
- 用户当轮明确说「不要构建 / 不要提交 / 不要 push」时以当轮指示为准；只读任务不触发本流程。

## 切房加载会话（3.1.100 起，改 reloadStream 前先读）

`reloadStream`（main_player.tsx）的会话/排队契约，快速切房竞态的修复点：

- **入口先 bump 会话再查 in-flight**：`++sessionSeqRef` 在 `reloadInFlightRef` 检查**之前**。
  排队的新请求立刻作废在途的旧房间加载（旧加载在下一个 `isSessionActive` 检查点退出），
  不用等旧流整套取流+挂载完。`disposedRef` 为 true 直接 return。
- **finally 里的 pending 必须走 `reloadStreamRef.current`**（最新闭包），不能用本次
  `reloadStream` 闭包：排队请求若用旧房间闭包重跑，会反复加载旧房间、新房间永远轮不到
  （真机 2026-12-25 实锤：retarget 到 huya:333003 后连续两次 `reloadStream failed
  [DOUYIN/88486261710]`，8s timeout）。
- **四个平台的软切 catch 必须先 `isSessionActive` 再 destroyPlayer**：被取代的旧会话
  switchURL 失败时若无守卫，会把新会话刚挂好的播放器摧毁。
- **mountPlayer 动态 import 后再查一次会话**；构造后发现被取代时销毁自己的 player，
  且只有 `playerRef.current === player` 才置 null（并发会话下别清掉新会话的引用）。
- **reloadStream 不停代理（3.1.102 起，切房提速核心）**：切房只 `set_stream_url_cmd`
  （bump gen），pump 原地换上游，客户端响应在新 gen 字节广播时才切断。
  **别把 `stopAllProxies()` 加回 reload 路径**——旧版每次切房杀代理重绑端口，
  真机 32 次切房 0 次复用、9 次「启动后未就绪重建」、最差一次 8s（DTV-live.log
  2026-12-28 取证）。只有组件卸载 cleanup 才停代理。pump 的 chunk 读超时是
  `silence_timeout.min(500ms)` 轮询：静默窗口内 gen 变更 ≤0.5s 醒来换源
  （回归测试 `source_switch_wakes_silent_pump_within_poll_window`）；
  `silent_since` 每收到 chunk 重置，虎牙 3s/其余 8s 静默判定语义不变。
- **房间元信息并行取（3.1.102 起）**：douyu/bilibili 的
  `fetch_douyu_room_info`/`fetch_bilibili_streamer_info` 是浮动 promise
  （`void invoke().then()` + 会话守卫），与取流并行，别改回 await 串行瀑布。
- **单一加载圈（3.1.102 起）**：中央 `isLoadingStream` 圈保持到首个守卫过的
  `playing` 事件（或 catch 失败路径）才清除，**不在 finally 清**——finally 早于
  新流真正出声，提前清会把加载态转嫁给 xgplayer loading 圈，用户看到圈接力。
  3.1.103 补充：非解码错误重试预算耗尽时也要清圈并放出内置报错（用户拍板），
  否则永久转圈叠着报错。
- **代理客户端 gen 必须锁请求时的 generation（3.1.103 起）**：`attach_client`
  给 `ClientStream.expect_gen = Some(current_gen)`，收到 **gen < expect 的广播
  一律跳过继续等**（换房 gen bump 后 pump 还会把旧上游尾巴广播 ≤0.5s，chunk
  轮询窗口），等新 gen 的 FLV 头在同一条响应里到达；gen > expect 才断响应重连。
  **两种错误写法都真机翻过车（2026-12-29）**：① expect_gen=None（首条消息定
  gen）→ 旧房间无 FLV 头的 GOP 中段被当新流 → 3100 Invalid flv file →
  xgplayer 对一切非 decoder/network 错误都显示「不支持的音频/视频格式」
  （内置 error 插件兜底文案，不代表真格式问题）→ 2s 重试每轮撞同一竞态
  （00:31-00:34 连续 ~15 轮）；② 见到旧 gen 立刻断响应 → 0 字节 body 被
  xgplayer-flv 当正常完流，**不报错**停在 waiting，只能等 15s 冻结看门狗
  （00:54:17 douyu→huya 实测 8s timeout + 15s 才出画面）。回归测试
  `room_switch_join_before_pump_notices_never_gets_stale_bytes`（①②都失败）。
  旧测试 `room_switch_never_mixes_streams` 等 2.5s 再连，测不到这个窗口。
- **重试期间隐藏内置报错层（3.1.103 起，用户拍板）**：mountPlayer 的 error
  监听在所有会安排重试的分支给容器加 `dtv-hide-player-error` 类（player.css
  把 `.xgplayer-error` display:none），`playing` / 预算耗尽时移除。xgplayer 的
  报错 UI 靠 player root 的 `xgplayer-is-error` 状态类显隐，别去改它的内部状态。
  UI 回归配方：Playwright route 把 `start_proxy` 返回的本地 URL 喂垃圾字节触发
  真实 3100；后续错误用 `Object.defineProperty(video,'error',{value:{code:4}})`
  + dispatchEvent('error') 合成（5104/media，避开解码分支与挂起的 fetch）；
  `dispatchEvent(new Event('playing'))` 可驱动 playing 守卫（会话 files/ui_retry_test.py）。
- 旧房间取流 helper 的 `set_stream_url_cmd` 发生在会话检查点**之前**，
  无法插守卫（在 platforms/ helper 里）；安全性靠时序：新会话自己的 fetch+set
  总在旧 helper 的 set 之后覆盖它，挂载本身有会话守卫。改 helper 时序前先想清楚这点。
- 回归验证配方：dev server + Playwright mock `get_stream_url_with_quality_cmd` 延迟
  1.5s，点房间 A 后 500ms 点房间 B，断言最后一次 fetch/set_stream_url_cmd 的 roomId
  是 B、且 B 的首次 fetch 之后没有 A 的 fetch（会话目录 files/race_test.py 先例）。

## 播放器音量语义（改这块前先读）

房间 key = `` `${platform}/${roomId}` ``。存储契约在 `constants.ts`：

- `dtv_player_volume_v1`：全局默认音量，标量字符串
- `dtv_player_volume_room_v1`：map `"<PLATFORM>/<roomId>": 0..1`，上限 300 条，淘汰最早插入

**「绑定房间」与「实际出声」是分开的两步，不能合并：**

- `setRoomKey()` 只改记账 key，**绝不碰 `player.volume`**
- `applyRoomVolume()` 才真正应用 `loadRoomVolume(key) ?? loadStoredVolume()`，
  且只在**新流真正接上后**调用（挂载路径 + 四个平台的 `softSwitchAndApplyVolume`）

原因：React 的 `[platform, roomId]` effect 远早于异步取流完成。早期版本在 effect 里
直接应用音量，会把新房间的音量写到**还在播的旧流**上，用户听到「突然放大一下再切」。

其它不变量：

- 未调过音量的房间用**全局默认**，不沿用上一个房间的音量。
- 切房窗口内旧流保持自己的音量，**不做静音**。
- `applying` + `appliedValue` 守卫必须保留：它阻止程序化改音量被 `volumechange` 监听器写回存储。
- 切房窗口内拖滑块存到**新**房间；`persistVolume` 仅在 volume > 0 时写全局，房间记忆可以存 0。
- 软切（`player.switchURL`）条件：同播放类型（hls/flv）且 `danmuOverlayRef.current` 存在；
  否则走 `destroyPlayer()` + `mountPlayer()`。软切时播放器与所有插件存活。

## 虎牙断流自愈（3.1.84 起，改这块前先读）

四层机制，全在既有看门狗/续流体系内，别另起炉灶：

- **无缝续流是第一层（3.1.97 起）**：虎牙签名会话墙**不固定**（2026-12-11 真机
  HUYA/11336726：14:43 场 tx→al→hs 三条线都在 lived 172-184s 静默停发、TCP 不断开；
  15:59 场同房间 139.5s 就停 —— 换线毫无意义）。复用斗鱼续流机器：
  `stream_renew_context`（原 douyu_renew_context）
  给虎牙也发上下文（room_id + quality(可空) + 生效线 `huya_fallback_line.or(line)` +
  `huya_follow_http`，启动时必有），`Segment::with_ttl(HUYA_STREAM_TTL)`
  **3.1.98 起 120s**（180s 旧值 160s 预取漏掉 <160s 的墙，缓冲烧干仍转圈 ~1s；
  120s-20s lead = ~100s 预取，对最早实测墙 139.5s 余量 ≥39s）、
  `acquire_huya_stream` 在**当前线重签不换线**（`fetch_huya_flv_url`
  非 rotating 版）+ `note_huya_sign_now()` 刷签名戳（否则 160s 续流后 age 逼近
  240s 会误触发换线判定）。同配置走去重拼接、异配置走严格拼接，无 gen bump、
  无前端重载、无第二次 FLV 头。回归测试
  `huya_stages_seamless_renewal_before_signature_wall`（renew_ctx=None 旧路径时失败）。
  静默看门狗/huya-upstream-lost/换线只在续流被禁用（饿死 streak≥3）或连续失败
  ≥5 次升级后才走 —— 随机早死（如 58s/72s）仍靠它们兜底。
- **视频帧静默检测是第一道早死防线（3.1.106 起，改这块前先读）**：虎牙随机早死
  **不断 TCP，而是停发视频但涓流保活**（音频/小 chunk 还在走）。3s 零字节看门狗被
  涓流每个 chunk 喂回 `silent_since` **永不触发**；饿死看门狗也因音频仍在转发
  （kept_this_chunk>0）不触发 —— 只有播放器缓冲烧干先转圈、waiting nudge
  （force_renew）才能救，用户必看到 ~1s 转圈（2027-01-02 真机 HUYA/11342427
  15:08/15:18 两次，续流后新上游活 ~56s/~97s 早死；铁证：force_renew 只在 chunk
  到达时检查，两次都在 waiting 后 29/42ms 被 honored = 涓流 chunk 一直在到）。
  修复：`HUYA_VIDEO_STALL_TIMEOUT = 1.5s`（用户拍板），pump 按**已转发视频标记**
  计时（`video_fwd_at`：本段转发过视频才武装、`CLIENT_COUNT>0` 才判），连续 1.5s
  无新视频 tag 转发即置 `silent=true` 走 force-renew 同款**无缝换上游**（续流段
  无 gen bump、无前端重载）。检查点在 chunk 循环顶部（force_renew 旁）+ 500ms
  超时分支两处——涓流时 chunk 不断、超时分支可能一直不跑，只靠超时分支会漏。
  音频-only 房间 `video_fwd_at=None` 不武装，不误换。**别把判定改回零字节或调大
  阈值**——涓流会喂回零字节计时器。回归测试
  `huya_trickle_death_rotates_seamlessly_before_buffer_runs_dry`（涓流用音频 tag，
  无修复时 6.5s 拿不到中继内容失败）。3s 零字节看门狗仍兜干净断流（无涓流）的死法。
- **拼接绝不能重播（3.1.99 起，改这块前先读）**：严格拼接预锁在「已发布上界
  marker」之前的 IDR 时，(K, marker] 这段已播音视频若被重发，时间戳倒退 5-8s，
  播放器当成新段落**重播**（2026-12-12 用户报「声音画面播两遍」，真机一次重发
  547 tags）。三道防线：① `relay_config_differs` / 带内配置变更判定只比序列头
  **本体**（`seq_body` 剥 11 字节 tag 头 + 4 字节 PreviousTagSize）——序列头时间戳
  每条连接都不同，按整 tag 比会把「配置相同」误判成变更、逼出严格模式（虎牙
  每次续流都被误判 strict 的根因）；② 调度器旧流还有寿命（ttl_left>8s）时**等
  marker 之后的 IDR**（中继回吐 GOP 缓存后加速追到直播沿即可拿到），临近 EOF
  才退而预锁积压 IDR；③ `apply_relay_switch` 严格模式去重下界 = max(K, 已转发
  marker)，音视频都按 `entry_*_fwd` 兜底，K 在 marker 之前时队列里的旧包全照发
  （丢了是真空洞）。带内配置重放必须用 capture_init_from **之前**的 prev_vseq/aseq
  快照比（之后 p.vseq 已被换成中继配置，永远相等）。回归测试
  `strict_splice_locks_buffered_idr_when_relay_lags_released_marker`（断言时间戳
  单调；还原「预锁旧 IDR + 无 marker 下界」时倒退失败）。
- **代理自动换线**（`proxy.rs` + `huya/stream_url.rs`）：重签仍被拒（fresh 判定 =
  `huya_sign_age_ms() < 240s`）或短命会话（`session_bytes>0 && lived<60s`）→
  `fetch_huya_flv_url_rotating` 按候选序 tx→al→hs 循环换线。生效线路存
  `StreamUrlStore.huya_fallback_line`，**不写用户偏好**（localStorage 线路偏好不动）；
  `set_stream_url_cmd`（切房/切画质/手动换线）清空它回到偏好线路。换线成功发
  Tauri 事件 `huya-line-fallback` `{room, line}`，前端只同步徽标。
- **静默断流即重载+换线（3.1.86 起；3.1.97 起仅续流禁用/升级后）**：虎牙上游零字节达阈值（3.1.96 起虎牙专属
  `HUYA_UPSTREAM_SILENCE_TIMEOUT = 3s`，用户拍板；其余平台仍 `UPSTREAM_SILENCE_TIMEOUT = 8s`。
  原因：8s 判定 > 播放器典型缓冲 5-7s，确认断流时缓冲已烧干必冻结转圈；3s 判定 + ~1s
  换线重载在缓冲烧干前完成，观感 = 瞬时切换。回归测试
  `huya_silence_watchdog_fires_before_player_buffer_runs_dry`，8s 旧值时失败）
  时，pump 在 silent 分支里**先** `refresh_store_url(rotate=true)` 换线重签、发
  `huya-upstream-lost` `{room, line}`（line=生效线路，换线失败也发、留在原线），
  **再** `commit_new_source` bump gen——顺序不能反，refresh 的 stale 守卫按当前
  gen 校验，先 bump 会把换线结果当切房丢弃。前端收到事件立即
  `reloadStream("refresh", { line })`（8s 冷却 + 共享 `reconnectAttemptRef` 预算，
  `playerIsLive === false` 不触发）。背景：gen bump 只在 pump 重连后**广播出
  新 gen 字节**时才切断客户端响应；CDN 死透时重连也拿不到字节，播放器永远等不到
  ended，只能靠 15s waiting 计时器（2026-11-23 实测用户手点刷新才 5s 恢复）。
- **签名年龄有两套戳，别混用**：`LAST_SIGN_MS`（全局）被 `commit_new_source` 重置，
  量不出 URL 真实年龄；`HUYA_LAST_SIGN_MS` 只在虎牙真签名时写（refresh 成功 +
  `set_stream_url_cmd` platform=huya + 3.1.97 起无缝续流 `acquire_huya_stream`），
  换线触发判定只认它。
- **前端浅缓冲垫底**（MainPlayer 看门狗 effect 内）：`timeupdate` 捕获监听（document
  capture，免逐元素 attach、重载后立即生效），虎牙缓冲 <4s 时 `playbackRate=0.95`
  攒垫，≥4s 恢复 1.0；连续慢放 120s 封顶，缓冲达标一次后才重新武装。
  xgplayer 的 playbackRate 插件是关的（`playbackRate: false`），别打开。
- **恢复提速**：`ended` 捕获监听即刻重载（与重播层轮询共享 8s 冷却 + 6 次预算，
  `playerIsLive === false` 不触发；3.1.95 起 douyu 同享，见下节）；虎牙 `readyState<2`（无数据）冻结判定 2 样本
  （10s），其余仍 3 样本（15s）。
- **事件同步线路不能触发重载**：`proxyLineSyncRef` 存同步时的画质快照，
  `currentLine` 变化的 debounce effect 里只有画质没变才吞掉重载。

## 斗鱼续流拼接（3.1.95 起，改这块前先读）

- **严格拼接（配置不同）的 K 不再死等「已发布上界之后的 IDR」**：斗鱼新连接固定
  滞后直播沿数秒、与旧流同速 1x 前进，`first_keyframe_after(released)` 永远等不到；
  旧流死在 TTL（300s）上后 EOF 再等 6s 仍无解 → 硬重同步。而 xgplayer flv 插件吞
  `ended`，douyu 旧版没有 ended 捕获兜底，只能等满 15s waiting 计时器才重载
  （2026-12-11 真机 16s 停顿）。现在调度与 EOF 兜底都
  `.or_else(|| st.last_keyframe())`：用中继已积压的最新 IDR 立即预锁，marker..K 的
  小空洞（≤GOP）由播放器几秒缓冲吸收，与 dedup splice 同一哲学，零打断。
  **别改回只等 first_keyframe_after**。回归测试
  `strict_splice_locks_buffered_idr_when_relay_lags_released_marker`（无修复时失败）。
- **前端 ended 捕获兜底覆盖 douyu**（main_player.tsx 看门狗 effect，与 huya 共享
  8s 冷却 + 6 次预算）：硬重同步/上游断开后即使插件吞 ended，捕获监听也能即刻重载。
  **3.1.102 起该捕获的平台守卫也含 DOUYIN**（此前只有 HUYA/DOUYU，
  抖音直连 CDN 断流 ended 后只能等冻结看门狗；浏览器回归实测抖音 ended 立即重载）。
- **测试缝**（`flv_relay.rs`，生产恒 None/false）：`TEST_RELAY_URL` 把中继直连本地
  mock CDN 跳过签名链路；`test_relay_active()` 时首段预龄 278s 让预取立即开启。
  mock 要点：涓流保活躲 8s 静默看门狗、涓流 fps 间隔必须与中继一致（否则
  `relay_compatible` 判变体不兼容禁拼接）、EOF 必须写 chunked 终止块 `0\r\n\r\n`
  （否则 reqwest 报 unexpected EOF 走错误重连而非自然 EOF）、旧流总字节 <5MB
  不触发速率看门狗。

## 播放器自愈监听（3.1.85 起，改这块前先读）

- `error` / `waiting` / `ended` 自愈监听注册在 `mountPlayer` 里，但**软切换
  （`switchURL`）不重建播放器**，监听会比挂载会话活得久；`reloadStream` 每次
  ++session。3.1.85 前这些监听用挂载期 `isSessionActive(sessionId)` 守卫 →
  第一次软切换 reload 后全部失效：解码错误（5103 / MediaError 3）只能等 15s
  冻结看门狗，黑屏十几秒（抖音 258275062804 真机复现：首次 2s 自愈、二次 18s）。
- 现在守卫是 `disposedRef.current || playerRef.current !== player`（跟随存活的
  播放器实例），日志标签用 `streamLabelRef.current`（先例：`playing` 监听）。
  **别改回 sessionId 守卫**；新加播放器事件自愈监听照此写。
- 去抖/预算（decode 8s、ended 3s、waiting nudge 8s、MAX_AUTO_RECONNECT）是
  mount 闭包局部量，重挂载自然重置；`autoReconnectTimerRef` 是组件级共享，保持现状。
- xgplayer replay 覆盖层只在 `ENDED` 显示；解码错误不触发 ended，看门狗的重播层
  轮询救不了它，只能靠 decode 自愈或冻结判定——所以 decode 监听失效的代价是整段
  15s+ 黑屏。
- **视频-only 冻结看门狗（3.1.92 起）**：冻结看门狗只查 `currentTime` 推进，音频在走
  它就判健康，视频解码冻结（「声音变了画面不变」，要手点刷新）查不到。stall watchdog
  effect 内另盯累计解码帧数（`getVideoPlaybackQuality().totalVideoFrames`，回退
  `webkitDecodedFrameCount`）：时间在走而帧数连续 2 样本（10s）不涨、缓冲 >0.5s、窗口
  可见即自动重载，共享 `stallRecoveries` 预算。纯音频房间帧数恒 0，须先见过帧
  （`sawVideoFrames`）才武装；`document.hidden` 跳过防误判重载循环。日志 `VIDEO-ONLY freeze`。

## 关注列表拖拽（3.1.87 起，改这块前先读）

文件在 `web/src/components/follows/follows_list.tsx`（3.1.87 从 FollowsList.tsx 改名，
同批 sidebar.tsx / app_shell.tsx）。拖拽是纯 mouse 事件状态机，不是 HTML5 DnD：
`prepareDrag`（mousedown）→ 按住 150ms 或移动 ≥8px → `beginDrag` → mouseup 结算。

- **主播行的 mousedown 必须 `e.stopPropagation()`**：文件夹整体容器上也绑了
  `onMouseDown=prepareDrag(folder)`，不停冒泡时行的 pending 流拖拽会被
  `cancelPendingDrag()` 取消并覆盖成「拖整个文件夹」——表现就是文件夹内主播
  「拖了没反应」。此坑从 2026-04 web UI 迁移起就有，3.1.87 才修。
- `listOrder` 恒为**文件夹在前、顶层主播在后**（`normalizeListOrder` 强制）；
  文件夹拖拽只能在文件夹区间内排序，主播不能拖到文件夹上方。
- 主播松手语义：落在别的文件夹上 → `moveStreamerToFolder`（自动从源文件夹移除）；
  落在所有文件夹外且距起点 ≥8px → `removeStreamerFromFolderByKey` 回顶层。
- **3.1.88 起右键菜单也能移动**（用户嫌拖动不直观）：全部主播行 `onContextMenu` →
  `streamerMenu`（样式/交互照抄 folderMenu），菜单项 = 其它文件夹名 + 「移回主列表」
  （仅文件夹内主播显示；文案沿用删除文件夹提示的「主列表」）。
- **菜单必须走 portal（3.1.101 起）**：folderMenu/streamerMenu 与弹窗一样
  `createPortal(portalTarget=document.body)`。此前留在 sidebar 内，sidebarShell 的
  z100  stacking context 把 z1001/1002 困住，播放器 overlay（portal，z500）盖住右半屏
  点不到遮罩。别把菜单挪回组件树内渲染。
- **拖拽监听器按「注册时存 ref、清理时移 ref」管理（3.1.101 起）**：handler 是每次渲染
  新建的函数声明，`useCallback([])` 的 reset/cancel 若直接引用 handler 名，捕获的是
  首渲染引用、移不掉后来注册的监听（3.1.87–3.1.100 的泄漏根因）。现在
  `dragListenersRef`/`prepListenersRef` 存实际注册的函数，reset/cancel/卸载全按
  ref 移除。新加拖拽类 document 监听照此写，别改回直接引用 handler 名。

## 双主题 UI token（3.1.89 起，改样式前先读）

暗色 = 深黑影院 + 玻璃拟态，强调色**落栗 `#c14c50`**（用户指定，别叫玫红）；
浅色保持原绿 `#22c55e`，**用户要求浅色一个像素都不变**。

- **CSS 约定：默认值就是暗色样式**，浅色靠 `:global(:root[data-theme="light"])`
  （CSS modules）或 `:root[data-theme="light"]`（普通 css）覆盖回原值。改样式只有三种安全姿势：
  ① 该属性已有 light 覆盖 → 默认段随便改；② 共享属性 → 加 dark-only 选择器
  `:global(:root[data-theme="dark"])`；③ token 化且 light 侧回退值 = 原硬编码值。
  直接改共享硬编码行 = 浅色回归。
- token 心脏在 `web/src/app/legacy_global.css`：`--accent`（暗 #c14c50 / 浅 #22c55e）、
  `--accent-emphasis`（暗 #e0666a / 浅 #34d399=原 switchChip 绿）、`--live-dot-color/-glow/-animation`、
  `--accent-glass-bg/-border(-hover)`（follow 按钮）、`--status-glass-bg/-border`+`--status-on-glass`
  （topbar 已关注态）。**浅色段有意不定义 `--live-dot-*`**：让 follows 点回退 #10b981、
  观看卡片点回退 var(--success)，两处原值不同，定义了必炸一处。
- 成功语义绿（`--success`、CastDialog、LAN 导出成功提示、cookie-configured）**不是强调色**，别顺手改。
  播放器进度条 `--player-accent` 是白灰 #e5e7eb，也不是强调色。
- **交互容器禁止 mask 圆角 hack**（3.1.94 删掉 overlayCard 的
  `-webkit-mask-image: -webkit-radial-gradient(white, black)`）：该 hack 视觉上是 no-op
  （圆角裁剪 border-radius + overflow:hidden 已够），却是 WebKit 强制合成层触发器。
  用户报「数据同步弹窗里按钮 hover 不变小手」且仅真机 WKWebView 现形、Chromium 全正常，
  合成层破坏 cursor rect 是头号嫌疑（因果待真机确认）；给可点击容器加 mask / 额外合成层前先想想光标。
- 暗色专属效果：卡片 hover 落栗描边+氛围光、直播点 `dtv-live-pulse` 2.4s 脉冲
  （reduced-motion 关闭）、文件夹 blur(18px) 玻璃、`--page-mesh` 页面氛围渐变。
  滚动容器 `data-scrolling=1` 时禁 hover 阴影过渡（性能）。
- **浏览器验证配方**（无 Tauri 后端时）：dev server + Playwright `addInitScript` 塞
  `window.__TAURI_INTERNALS__ = { invoke, transformCallback: () => 1, metadata: {...} }`；
  invoke mock：`start_static_proxy_server` → `location.origin`（proxify 对 localhost 直通）、
  `fetch_categories`/`fetch_live_list*` → 假数据、`plugin:event|listen` → 1、其余 null。
  封面/头像指向 dev server 的临时 svg（验证完删掉）。init script 里
  `document.documentElement` 早期可能为 null，要判空。mock 下关注列表刷新会把
  LIVE 降级 UNKNOWN，测直播点样式需手动换 className。

## 抖音选流：只信实测朝向（3.1.90 起，改这块前先读）

- **页面元数据、模板名、FLV magic 三个信号都不可信**（2026-11-24 真机取证）：
  864599529401 的 plain origin 页面声称 1920x1080、实际是竖屏合成且 CDN 饿死
  （裸 GET 0 字节但 magic 能过）；108335413560 的 `_Thirdgame…uhd` 在别的时段也是合成源。
  bytevc1（h265/enhanced FLV）源没有 H264 SPS，dims 解析为 None。
- **选流 = 并行验活前 4 候选 + SPS 真宽高**（`flv_probe.rs` + `pick_live_origin_flv`）：
  96KB / 3s 每候选，`futures_util::join_all` 并行；tier = 实测横屏+高清(0) > 实测竖屏+高清(1)
  > 实测横屏+低清(2) > 其余/None(3)。横屏只给低清模板时回退合成高清（511309230149 先例）。
  全部验不活才回退第一候选。**别改回「顺序探活只查 FLV magic」**——饿死竖屏源会赢。
- **横屏饿死重试（3.1.92 起）**：横屏游戏源常被 CDN 饿死，首轮 96KB/3s 只拿到 FLV 头、
  视频 SPS 还没到 → dims=None 降 tier3，竖屏合成源 tier1 趁机胜出（用户报「经常拿到竖屏」）。
  还没有任何实测横屏时，对 dims=None 的候选加长重试（384KB/8s，并行），拿到 SPS 才覆盖；
  已实测到横屏就不重试（胜负已定）。回归测试 `starved_landscape_is_retried_before_demoting`
  （无重试时选竖屏失败、有重试选横屏通过）。
- **选流结果 60s 缓存（3.1.102 起，切房提速）**：`ORIGIN_PICK_CACHE`（静态 Mutex map，
  TTL 60s、上限 64 条、满了整表清空），key = 前 4 候选**剥掉 query** 后 `|` 拼接
  （签名 query 每次都变，不能进 key）。命中只做一次轻量验活（64KB/1s，
  magic_ok 且 ≥8KB 才续用），验活失败立即移除并全量重选——死源不能续命到 TTL 结束。
  只缓存**验活排过序**的选择，全灭回退第一候选的不缓存。回归测试
  `origin_pick_cache_reuses_and_self_heals`（缓存命中不得重探其它候选 + 死源自愈）。
- SPS 解析按 H264 规范位序（high profile 扩展 / scaling list 跳过 / crop / 场编码），
  单测用真实 or4 SPS（1920x1080）与本地编码竖屏 SPS（1080x1920）钉死；
  注意 coded 尺寸含 padding，crop 必须减（or4 coded 1912x1068 → 显示 1920x1080 是容器口径，
  朝向判定不受影响）。
- 取证配方：CDN 对裸 curl 饿流，用 `ffmpeg -v error -i URL -t 0.2 -c copy -f flv -`
  管道截 96KB 拿 AVC seq header；`println!` 诊断不在 DTV-live.log（stdout 不采集），
  真机选流结论用 `cargo test --lib live_douyin_origin_orientation_pick -- --ignored --nocapture`。

## 应用图标重生成（3.1.91 起）

- 源图 `images/icon.png`（1024 RGBA，透明圆角，画幅内留白 ~7%，像素风小电视）。
- 桌面：`./node_modules/.bin/tauri icon images/icon.png` 会**多生成**仓库不收录的
  Square*/StoreLogo/64x64/icon.png/ios/，生成后删掉，只保留原六件套
  （32/128/128@2x/512/icns/ico）；**512x512 它不生成**，用 Pillow 从源图 LANCZOS 补。
- Android：`src-tauri/gen/android/` **3.1.104 起入库**（mipmap 像素图标随之入库，CI 出包不再需要本机重生成）；本机若重生成图标，从源图
  直接 LANCZOS 缩放替换 `ic_launcher`/`ic_launcher_round`/`ic_launcher_foreground`
  （48/72/96/144/192，foreground 108..432；round 沿用现状不做圆形裁切）。
- 核验：dmg 挂载后比 `DTV.app/Contents/Resources/*.icns` md5；apk 内资源名被 AAPT2
  混淆且 PNG 重压（md5 必不同），抽 192px png 目检像素。
- Pillow 用 `~/.copilot/tools/imgenv/bin/python`（系统 python3 是 PEP668 受管环境）。

## 云同步语义（改这块前先读）

- **配置只存目录，禁止根目录**（3.1.93 起，用户拍板）：WebDAV url 与 OSS objectKey 都是**目录**，
  同步文件名固定 `config-sync.json`（Rust `SYNC_FILE_NAME`），请求时内部拼接，**不允许用户配置文件名**。
  根/空（含 `///`）自动补 `dtv/`；存量旧文件地址在 load/save 归一化时剥掉尾部 `config-sync.json`
  （指向同一对象，签名不变）。TS `normalizeWebdavDir/normalizeOssDir`（cloud_sync.ts，load+save+输入框
  blur 回显）与 Rust `oss_sync_key/webdav_file_url` 双层同语义；OSS 签名 resource 必须用 `oss_sync_key`
  归一化后的 key，与 URL 不一致会 403。
- **WebDAV 父目录不自动创建**（3.1.94 起）：PUT 返回 404/409/500 时先逐级 `MKCOL` 补建父目录
  再重试一次（`webdav_ensure_parents`）；MKCOL 405=已存在属正常，401/403 直接报错。
  上传/下载错误文案带服务端 body 前 200 字符（裸状态码查不出根因）。真机教训（2026-12-11）：
  旧版把配置 PUT 到目录 URL，服务器落成**文件** `/dtv` 占住目录名，3.1.93 按目录拼
  `/dtv/config-sync.json` 必 500；已用 MOVE 把误传文件移进新建目录修复，存量数据不丢。
- **条目级增量合并**：local / remote / prevItems 按 id 求并集，胜者按 ledger 时间戳。
- **remote 里没有 ≠ 删除**；只有显式 `deletions` 才打 tombstone。
- **手动 `cloudSyncPull` 空远端保护（3.1.105）**：远端对象解析成功但 `payload.entries` 全空
  （损坏/被清空的云端文件）而本地有任一 `LAN_SYNC_KEYS` 数据时**抛错拒绝覆盖**，避免一次手动
  「从云端完整覆盖」把本地配置整片删光（onenote 186 / todo 空远端保护同型）。自动轮
  `runCloudSyncPass` 走逐条目 LWW 合并本就安全、不受影响；非空的部分缩水照常覆盖（仅空或缺才拦）。
- **合并前必须先 `reStampLedger`**（3.1.100 起，`applyCloudPayload` 内）：墓碑只在 push 时
  落盘就晚了——取关后 5s change 轮先 pull 合并，本地已删条目还没有墓碑，云端旧条目
  直接当新增复活（真机 2026-12-27 实锤：取关可可罗后 `新增 1` 复活）。先按本地现状
  stamp（消失的 id 打墓碑、改动的 id 时间戳推到 now），再 reconcile，删除才能赢过
  云端旧条目并随 push 传给其它设备。**别把 reStampLedger 挪回 push-only**。
- `followListOrder` 由 `rebuildFollowOrder` 重建，不要手工拼。
- 身份规则：分组**按名字**折叠（`foldRemoteFoldersByName`，同名不同 id 折进本地 id、成员求并）；
  主播**同平台 + 同昵称（小写）不同 id 视为重复并跳过**（`dropRemoteStreamerTwins`，
  必须在折叠**之前**跑，带 `excludedMemberKeys`）。
- 计费闸门：指纹门控 + 时间戳锚定 + `HEARTBEAT_MIN_HOURS = 24` 心跳下限 +
  内容比对守卫。**目的是避免频繁 PUT OSS 产生费用**，加同步触发点前先想清楚会不会破坏门控。
- `oss_get` 的 404 必须读 body：只有 `<Code>NoSuchKey</Code>` 或空 body 才 `Ok(None)`，
  否则返回 `Err`。否则 NoSuchBucket 会伪装成「云端没对象」，每轮白白 PUT 一次。
- 局域网导入 `applyIncrementalLanSyncImport` 本来就按名字匹配分组；云路径已与之对齐，
  **LAN 路径有意未动**，不要顺手改。

## 真机取证

### 实时日志

`~/Downloads/DTV-live.log`（一直在写，可能几 MB，用 `grep -a` 定向查，别整份读）。

- `grep -a "room volume" DTV-live.log` → `bound` / `applied … 来源:` / `skip` / `saved`，
  用来判断音量归因是否正确
- 云同步排查看 `frontend_log` 相关行与 skip 统计

### WKWebView localStorage

改真机的关注列表 / 音量记忆时用：

```
~/Library/WebKit/com.dtv.app/WebsiteData/Default/<salt>/<salt>/LocalStorage/localstorage.sqlite3
```

（连同 `-wal`、`-shm`；`<salt>` 目录名需实地 `ls` 确认）

- value 是 **UTF-16LE blob**：读 `select hex(value)` → `bytes.fromhex(...).decode("utf-16-le")`；
  写 `json.dumps(...).encode("utf-16-le")` 作为 `sqlite3.Binary`。
- **写之前必须完全退出 App**。本机 App **忽略 SIGTERM**，需要 `kill -9 <pid>`。
- 动之前先备份整个 sqlite3（含 wal/shm）。

## 会话交接

仓库根的 `HANDOFF.md` 是**跨会话交接摘要**，已被 `.gitignore` 忽略、不进版本库。
新会话开场读它 + `git log -3` 即可续接；会话收尾时**增量更新同一份**，不要每个会话新建一份。

# Spark macOS 桌面端文档

更新于 2026-12-01。桌面客户端当前候选版本为 `0.12.0`（内部构建号 `CFBundleVersion=3`，默认对接 `https://spark.stwqy.cloud`），包含设备会话、账号直登、网页配对与只读增量同步（`GET /api/v1/sync/changes`）。版本范围见[版本规划](../releases/README.md)。

## 1. 当前状态（事实与目标区分）

| 部分 | 当前状态 | 依据与说明 |
| --- | --- | --- |
| 服务端桌面会话与业务白名单（v0.8-T01） | 已合入主线，已完成隔离后端验证 | 固定候选 `f979ac1e3164a5845cf086e975848e10455f2144`（分支 `feat/v0.8.0-desktop-device-session`），显式迁移 `v18 → v19`，覆盖 5 分钟配对、30 天 `desktop` Bearer、白名单路由、双账号隔离、撤权与合成 OSS 三步上传 |
| 桌面账号登录 | 客户端与服务端已在同一隔离环境验证 | 服务端 `d2686d8f` 增加 `POST /api/v1/desktop/login`，沿用 v19 和原有设备会话。在线首次登录依赖此接口。 |
| Web `/desktop/pair` 授权页与设备管理（v0.8-T02） | 已合入主线，已完成前端测试与类型生成 | 同上固定候选 `f979ac1e3164a5845cf086e975848e10455f2144`，页面支持 `#challenge=` 片段解析、4+4 比对码展示、固定设备名「Spark macOS 桌面端」与设置页单独撤销 |
| 桌面增量同步与版本化缓存（v0.12-T03 / T05） | 已在 `feat/v0.12.0-search-and-macos-sync` 完成实现与隔离联验 | 固定提交 `703bc8f8`，对接服务端 `37b95b72`（schema v20）与 Web `50657364`。支持按 `origin + account_id` 持久化游标与墓碑、SQLite `user_version 1 → 2` 原地升级、SQLite 暂存表分批原子重建、老服务端 `404/405/501` 兼容降级。详见下方 2026-12-01 验证记录 |
| 新版 macOS 客户端（v0.8-T03 / T04） | 本地 Apple Silicon 客户端，首批收集链路通过真机联调 | 独立 Go/Wails 模块位于 `apps/desktop/`。菜单栏随手记、离线发件箱、账号登录与钥匙串会话、手帐浏览与快搜已接通。真机证据和待验项目见下文 |
| 旧版单机 MyGo 桌面端 | **过渡保留，不作为新版基础** | 根目录 `main.go`、`mygo.json`、`internal/` 暂保留给现有用户与回退；新版桌面端不得读取、改写或自动迁移根目录真实 `data/` 目录 |

## 2. 文档地图

本目录按单一职责拆分为四份文档，互不重复；新接手开发者或 AI Agent 按下表顺序阅读即可完整复现：

| 顺序 | 文档 | 职责范围 |
| --- | --- | --- |
| 1 | 本文（`README.md`） | 定位、现状边界、文档地图与旧版 MyGo 过渡说明 |
| 2 | [DESIGN.md](DESIGN.md) | 像素级 UI 视觉规范：四套「灵光手帐」配色令牌、字号圆角阴影、菜单栏图标、悬浮随手记面板、`⌘K` 快搜、主窗口、登录表单的完整样式与状态 |
| 3 | [UX-CONTRACT.md](UX-CONTRACT.md) | 全量交互契约：隐身菜单栏、跨 Space 原地浮现与焦点归还、快捷键与中文输入法防护、剪贴板 20 秒轻建议、原生截屏、菜单栏拖拽、快搜直用、离线无感反馈与权限引导 |
| 4 | [IMPLEMENTATION.md](IMPLEMENTATION.md) | 可执行架构与开发手册：技术栈、`apps/desktop/` 目录树、安全红线、后端白名单与错误码契约、OSS 直传约束、SQLite DDL 与原子落盘、Outbox 离线状态机、AppKit/Carbon/Keychain 规格、本地 `/local/*` 桥接契约与完整测试/真机验收清单 |

关联事实来源：

- 产品定位与主线：[docs/PRODUCT.md](../PRODUCT.md)、[CONTEXT.md](../../CONTEXT.md)
- 富文本正文协议：[contracts/document.schema.json](../../contracts/document.schema.json)
- Web 视觉令牌基准：[docs/design/WEB-VISUAL.md](../design/WEB-VISUAL.md)、[apps/web/src/styles/tokens.css](../../apps/web/src/styles/tokens.css)
- 接口契约与错误语义：[docs/design/API.md](../design/API.md)、[contracts/openapi.json](../../contracts/openapi.json)

## 3. 构建并运行联网桌面候选

在 macOS 上准备 Go 1.27.3、Node.js、npm、Xcode Command Line Tools 和可写的 Go 模块缓存。本轮使用 Apple Silicon、macOS 27.2.1、Apple Clang 21、Node 23.11.0、npm 10.9.2。产物面向当前构建机架构。Go 链接器最低目标为 macOS 13.0。

从仓库根目录执行：

```sh
cd apps/desktop
make app-bundle
go vet ./...
make test
codesign --verify --deep --strict build/Spark.app
```

`make app-bundle` 先用 npm 锁文件安装桌面依赖、执行 TypeScript 检查、构建前端，再将资源嵌入 Go 程序并做本机签名。`make test` 会准备嵌入资源并运行带竞态检测的 Go 测试，其中钥匙串用例会创建、读回和清除自己的随机测试项。若系统 Go 缓存为只读，可先设置 `GOMODCACHE` 为当前用户可写目录。

联调由部署负责人提供同一 Web/API 回环源，并在使用时提供合成账号。先设置 `SPARK_TEST_ORIGIN` 为当轮提供的完整地址，再从上述模块目录启动：

```sh
export SPARK_DESKTOP_DATA_DIR="$(mktemp -d)"
export SPARK_DESKTOP_ALLOW_LOOPBACK_HTTP=1
export SPARK_DESKTOP_API_URL="${SPARK_TEST_ORIGIN:?请指定当轮隔离栈地址}"
./build/Spark.app/Contents/MacOS/Spark
```

重启恢复测试应复用第一次创建的临时目录。各服务按规范化地址使用独立的 Keychain 服务和 SQLite 目录。在线端需部署 `POST /api/v1/desktop/login`（后端候选 `d2686d8f`，schema v19）。首次使用在 Spark 中输入邮箱和密码，点击「登录」直接进入随手记。已绑定当前服务的有效会话自动恢复。升级早期版本时，缺少签发地址的凭据需要重新登录。旧数据库及未同步图片保留在原数据根目录；新客户端使用对应服务的子目录。日常从菜单栏瓶子或 `⌥Space` 打开随手记，`⌘↵` 本机保存，`⌘K` 快搜，`⌘O` 打开手帐。

如有正在使用的旧包，使用 `make BUILD_DIR=build/account-login app-bundle` 将新包构建到独立目录。

### 3.1 v0.12 升级、增量同步与离线使用说明

- **平滑原地升级**：覆盖旧版 `Spark.app` 并启动后，本机 SQLite 自动从 `user_version 1` 迁移至 `2`（兼容仅缓存过列表摘要的历史记录），已保存的本机待发原稿与暂存图片保持原位。若使用本机 ad hoc 签名包跨版本覆盖，系统钥匙串可能因签名变化弹出授权或要求重新登录一次，重新登录同一账号即可继续原有数据与发件箱。
- **自动增量同步**：启动、登录、唤出随手记或手帐、窗口回到前台以及网络恢复时，自动通过 `GET /api/v1/sync/changes` 按 `origin + account_id` 游标追平云端修改、归属变化、软删、恢复与永久清除，同时刷新手帐与已打开的快搜结果；遇游标过期或回退（`410` / `400 invalid_cursor`）时在 SQLite 暂存表分批原子重建，不清空未发原稿。对接尚未支持 `/sync/changes` 的旧服务端（`404/405/501`）时自动降级读取最近 50 条。
- **离线与撤权保护**：断网或后端不可达时仍可记下文字/图片到本机发件箱并执行本机快搜，恢复联网后按冻结 UUID 与幂等键自动补传；若在网页端撤销当前设备会话，客户端收到 `401` 后仅暂停该账号发件箱（不串号到其他账号），重新登录原账号后自动续传。

## 4. 验证结果

### 2026-12-01 v0.12 桌面增量同步、旧库升级与兼容回退

Apple Silicon 桌面候选提交 `703bc8f8`（版本 `0.12.0`、`CFBundleVersion=3`，默认生产源 `https://spark.stwqy.cloud`）与服务端 `37b95b72`、Web `50657364` 在隔离回环栈完成端到端联验，并使用 `0b4a44bb` 基线做旧库原地升级与老服务端降级回读对照。候选打包产物位于 `apps/desktop/build/v0.12.0/Spark.app` 与 `apps/desktop/build/v0.12.0/Spark-v0.12.0-macOS-arm64.zip`（解压后 `codesign --verify --deep --strict` 通过；正式合并打标签后由发布流程从干净标签检出生成最终分发包）。

| 情景 | 观察到的结果 |
| --- | --- |
| v1 旧库原地升级与两次重开 | 生产 `Spark.app` 直接打开由 `0b4a44bb` 留存的 v1 SQLite（`user_version=1`、30 条、仅摘要缓存 `detail_json=''`、旧标题「橘树同步票」）并连续重开两次，平滑迁移至 `user_version=2` 不降版；同提交 `703bc8f8` 真实 `gui.Host` + `syncer.Engine` + 隔离 Keychain 同步后拉全 84 条活跃收藏（暂存表归零），超 50 条窗口的旧目标自动更新为「橘树同步票·基线改名」（`v2`），随后两次进程重开自动从 Keychain 恢复。 |
| 跨端编辑、归属变更与详情失效 | 真实 Chromium Web 将同一目标改名为「橘树同步票·跨端改名」并关联项目「橘树同步验收项目」与标签「橘树同步标签」（`v6`）。增量同步推进游标后立即失效旧 `v2` 详情缓存，手帐项目筛选、快搜按标题/项目/标签名均命中 1 条，重开详情 `HTTP 200` 刷新 `v6` 缓存。 |
| 软删、恢复、永久清除与防复活 | Web 移入回收站（`v7`）后手帐降至 83 条、快搜 0 条并写 `v7` 墓碑；Web 恢复（`v8`）后手帐回到 84 条、项目标签保留且墓碑移除；Web 永久清除（`v10`）后写 `v10` 墓碑，进程重开后注入迟到普通列表/详情读回均被拦下（0 复活）。 |
| 含图原稿、401 暂停、双账号隔离与重放 | 离线落盘含 73 字节合成 PNG 的原稿后，在 Web 撤销账号 A 会话（DELETE 204）；同步返回 `401 desktop_session_expired`，原稿停在 `auth_paused`。切换账号 B 零串号且 A 原稿保持暂停；切回 A 完成三步受控附件上传并注入丢弃首次 `201` 回执，冷重启后以原 UUID 与 `Idempotency-Key` 触发 `Idempotent-Replayed: true` + `GET /collections/{id}` 核对最终 `synced`。部署侧确认 PG 与对象存储均为 A 恰 1 条收藏 + 1 份 73 字节 PNG、B 为 0 条。 |
| 旧版 0b4a44bb 服务端降级回读 | 将回环栈切回不含 `/api/v1/sync/changes` 的 `0b4a44bb`（返回 `HTTP 404`），`703bc8f8` 自动无错降级走旧 `/collections`，已补传原稿保持 1 条且已永久清除目标仍不复活。 |
| 原生 WKWebView 中文组合输入与快捷键 | 在 macOS 27.2.1 独立 Wails/WKWebView 测试窗（加载生产 `frontend/dist`、内存会话、临时 SQLite 与不可达回环源，不改动系统输入法配置）通过 `ExecJS` 注入 DOM `CompositionEvent` 与 `KeyboardEvent`：组合输入态（`isComposing=true`）按 `⌘↵` 未提前提交；提交中文「中文输入法与快捷键实测保存」后 `⌘↵` 经 `POST /local/capture` 写入本机发件箱（`local_saved`）；编辑器内 `⌘K` 打开快搜并搜到中文原稿，连按两次 `Esc` 逐层返回编辑器。 |
| 自动化测试 | `apps/desktop`：`go vet ./...`、`go test -race -count=1 ./...`（8 个包全绿，覆盖 v1 仅摘要/有详情+原稿升级重开、SQLite 暂存表零内存重建、并发前台写/删与 `410` 备份回退、迟到增量页与 `404`/`deleted_at` 双向到达顺序、`Idempotent-Replayed` 核对、>200 字长笔记离线全文与尾部检索、部分页提交通知）；`apps/desktop/frontend`：`npm run typecheck`、`npm run test`（28/28 通过，含窗口聚焦/联网拉取、`tag_id` 透传与快搜响应 `spark-state` 刷新）、`npm run build` 全部通过。 |

**客观限制**：本轮联验使用 ad hoc 签名与合成回环环境；同步生命周期由同提交 `gui.Host`/`syncer.Engine` 宿主驱动与生产 `Spark.app` 启停组合验证，WKWebView 中文输入与快捷键采用 `ExecJS` 注入 `CompositionEvent`/`KeyboardEvent`；真实系统中文输入法候选窗、物理全局快捷键、屏幕录制 TCC 授权弹窗、多 Space 焦点归还以及 Developer ID 签名/公证仍属人工真机验收项。隔离 Keychain 项与临时测试副本已清理。

### 2026-11-24 v0.9 手帐侧栏与收藏卡片

在隔离的 macOS WKWebView 中加载生产前端，以合成的项目、标签和三条收藏刷新了 `apps/desktop/build/ui-polish/previews/inbox-populated-1080.png`。默认 WKWebView 中通过 AppKit 按键事件验证了方向键高亮和回车置顶；三种随手记快捷键在 200 pt 侧栏下均收起键帽并保留完整按钮提示。在 1080 × 740 pt 与 720 × 500 pt 的窗口中，三张卡片的元信息均占一行（19 pt），账号入口始终贴底。窄窗内把侧栏收窄到 200 pt 后，顶部操作仍完整可用；加长项目名、标签和域名后没有横向溢出。打开「自定义」时，弹层在窗口内完整显示，筛选框自动获得焦点。

26 项前端测试通过，覆盖键盘置顶与输入法确认、随手记快捷键关闭弹层并聚焦、窄侧栏键帽、卡片读屏名称与详情归属，以及推荐排序、即时筛选与置顶、空选择、恢复推荐、失效 ID、跨账号与服务隔离、元信息数量上限和待同步计数。类型检查、生产构建、8 个 Go 包的竞态测试、`go vet`、应用打包和本地签名校验均通过。

### 2026-11-24 悬浮随手记与手帐交互

macOS 27.2.1（Apple Silicon）上的 Wails 测试构建加载生产前端，使用内存会话、临时 SQLite 和合成离线收藏。使用 ScreenCaptureKit 按本进程窗口实拍。六张 PNG 位于 `apps/desktop/build/ui-polish/previews/`。

| 实拍 | 观察结果 |
| --- | --- |
| `panel-active-460.png` | 空稿的 NSPanel 为 460 × 168 pt。原生圆角内只有一层纸面，工具栏贴底。 |
| `panel-typing-460.png` | 输入两行文字和网址后，域名芯片与主色「收下」可见，窗口高 204 pt。另测 30 行草稿，书写区达到 220px 后内部滚动。 |
| `panel-error-460.png` | 注入截屏权限拒绝事件后窗口高 230 pt，提示、系统设置按钮及操作栏完整可见。另测长稿、9 张图和用途同时展开，窗口达到 560 pt 上限，系统设置按钮仍可命中。 |
| `search.png` | 原浮窗切到快搜，三条本机缓存命中与快捷操作完整可见。采集、输入、提示和快搜的窗口上沿保持在同一位置。 |
| `inbox-populated-1080.png`、`detail-preview.png` | 在 1080px 宽的 WebView 中检视三条按日期分组的合成收藏。详情可分别复制正文与网址。 |

前端类型检查、15 项交互测试和生产构建通过。Go 竞态测试、`go vet`、应用打包及 `codesign --verify --deep --strict` 通过。测试覆盖当前侧栏项返回、搜索分层退出、复制成功及失败反馈、同步按钮状态与两种危险操作的取消。另在 WKWebView 检查确认框的默认焦点和取消后的焦点归还。本轮权限提示验证使用合成事件，系统授权和实际框选仍待手动复验。

### 2026-11-24 会话、同步与原生窗口回归

在 460 × 210 pt 的隔离 WKWebView 中，30 行合成草稿加截屏权限提示的内容实测为 374 pt。内容可纵向滚动，底栏「收下」按钮的下沿位于 203.24 pt 以内，中心点命中按钮，页面没有横向溢出。

19 项 Vitest、前端类型检查和生产构建通过。Go 竞态测试覆盖重复 401、取消图片校验后以原上传编号续传、删除缓存时保留原稿、跨服务凭据隔离，以及退出期间的落盘和截屏子进程回收。独立 AppKit 测试进程以替身验证主线程及后台线程的焦点采样顺序。`go vet` 通过，重新构建的应用包通过本机 ad hoc 签名严格校验。跨 Space 切回真实应用和系统截屏授权仍属手动验收项。

### 2026-11-22 收件箱内联采集与浮窗精修


手帐内点击「随手记」、空态入口，或按 `⌘N`，会回到收件箱并聚焦收集框。手帐聚焦时，配置的全局随手记快捷键也走这个入口。在其他应用中仍可用全局快捷键或菜单栏瓶子唤出独立浮窗。两个编辑器各自保留当前窗口的草稿，均以 `⌘↵` 写入当前账号的本机发件箱。

本地 Apple Silicon 体验包使用 `make BUILD_DIR=build/ui-polish app-bundle` 构建，路径为 `apps/desktop/build/ui-polish/Spark.app`。需要与已有数据和钥匙串隔离时，按上节设置专用数据目录和独立回环测试源，从该包的 `Contents/MacOS/Spark` 启动。

| 验证范围 | 结果 |
| --- | --- |
| 采集与窗口 | 在 Wails 原生测试构建中使用内存合成会话、独立 SQLite 和不可达回环源。侧栏入口与手帐聚焦时的快捷键回调均能在主窗写入。手帐提交后主窗口保持可见，悬浮面板提交后收起。进程退出后只读打开 SQLite，两个入口各有一条 `local_saved` 原稿。 |
| 布局与外观 | 同一套生产前端资源在隔离 WKWebView 中用合成界面数据渲染。720px、1080px 主窗口及 460px 浮窗均检查四套配色 × 两档明暗，检查的容器无横向溢出。折叠侧栏后控件起点至少 88px；快搜命中词、六种项目色、日期印章与登录页已检查。 |
| 自动化与打包 | 桌面前端类型检查、10 个交互测试、Vite 生产构建、Go 竞态测试、`go vet`、应用包构建与本机签名校验通过。 |

当时以合成步行手册验证长原稿截断、两天的日期印章、项目胶带、标签、域名和缩略图，也覆盖主窗搜索、折叠侧栏与登录页。对旧版浮窗注入权限拒绝事件后，长稿与图片达到 560 pt 高度上限时仍可点击系统设置按钮。最新浮窗尺寸与实拍见 2026-11-24 的记录。

本轮离线采集验证覆盖客户端到 SQLite。在线登录、撤销与补传的既有证据见下节；物理快捷键、跨 Space 和系统截图授权仍待真机操作验收。

### 应用内账号登录

Apple Silicon 客户端 `e60413a6` 对接后端 `d2686d8f`。交付包位于 `apps/desktop/build/account-login/Spark-account-login-macOS-arm64.zip`。解压后校验本机临时签名，通过 `Spark.app/Contents/MacOS/Spark` 启动，macOS 枚举到随手记窗口。表单交互在同一候选源码、同一套前端资源的 Wails 测试构建上执行，使用专用数据目录与按回环端口区分的系统钥匙串。

| 情景 | 观察到的结果 |
| --- | --- |
| 首次打开、断网与错误密码 | 空目录首屏只有邮箱、密码与「登录」按钮。回环地址不可达时提示检查网络，保留邮箱、清空密码。在真实服务输入错误密码，表单提示「邮箱或密码不正确」，可在原处重试。 |
| 登录与重启 | 合成账号 A 在随手记登录，直接看到编辑器。第一条文字同步后，彻底退出测试进程再启动，系统钥匙串自动恢复 A 的随手记。 |
| 撤销与切换账号 | 独立 Web 设置撤销 A 的桌面会话返回 204。随后从桌面保存的第二条文字收到 401 并停在 A 的发件箱。改登 B 后，编辑器为空，发件箱和快搜均看不到 A 的内容，同时云端 A 有一条、B 为零。 |
| 返回原账号 | 从手帐设置断开 B，登录 A 后自动打开随手记，第二条恢复同步。部署侧核对 PostgreSQL，A 最终两条，B 为零，每条恰有一份 201 创建回执。 |
| 自动化与交付范围 | Go 竞态测试、`go vet`、TypeScript 检查和 Vite 构建通过。宿主自动化覆盖服务版本未开放、表单校验、限流等待秒数和过时表单。正式 ZIP 使用生产构建标签和 ad hoc 签名，Developer ID、公证及生产服务上的登录留待分发阶段。 |

部署侧确认三次成功直登均返回 200，未签发 Cookie。另以独立合成地址从 HTTP 直测限流，第 11 次请求返回 429 和 `Retry-After: 60`。测试应用已退出，专用钥匙串项、SQLite 目录、浏览器凭据及当轮 OrbStack 资源均已清除。

### 首批菜单栏采集与网页配对

以下配对测试记录对应先前的收集候选 `7acd1034` / `e183e70c`。

| 情景 | 实际结果 |
| --- | --- |
| 原生窗口与外观 | 标准构建通过签名和 plist 校验，使用独立空目录启动后，macOS 枚举到随手记窗口。测试构建从 AppKit 状态栏按钮动作唤出隐藏面板。实际 WKWebView 切换四套配色 × 深浅两档，得到八组对应的主色。关闭手帐后仍可唤出随手记。 |
| 离线重启与图片 | 初版 `7acd1034` 在唯一 v19 隔离栈完成真实网页批准和钥匙串兑换。停止 API 后，在随手记中提交两条合成记录（一条文字，一条带 PNG）。进程完全退出并重启，断网快搜找回两条。恢复后各有一份创建回执。部署侧核对 PNG 下载内容与原 64×48 样本逐字节相同，JPEG 缩略图为 200，桌面手帐实际解码出 64×48 图片。 |
| 同键重放与冷启动 | 在隔离 SQLite 副本中只恢复文字记录的待发状态，保留原 UUID、幂等键、冻结正文和首次发送时间。初版暴露快速回执过早通知窗口的退出竞态。修复候选 `e183e70c` 在框架启动事件后才运行同步，再次冷启动得到 `201` 和 `Idempotent-Replayed: true`，进程存活，手帐可交互并显示原两条。数据库仍为两条收藏、两份原始回执。 |
| 网页撤销 | Web 设置撤销返回 204。原生应用随后保存的第三条文字收到 401 并进入 `auth_paused`，本机保留原文，面板显示重新配对。部署侧最终核对两条收藏、两份回执、两次配对均已撤销，活跃桌面会话为零。 |
| 构建与自动化 | 桌面独立模块的 `go test -count=1 -race ./...`、`go vet ./...`、前端类型检查和生产构建均通过。覆盖真实隔离 Keychain、SQLite 重启/账号隔离、回执丢失及七天窗口。 |

联调使用同一候选源码及静态资源生成的 Wails 测试构建，在真实 AppKit/WKWebView 中驱动控件，并将配对页定向到隔离 Chrome。标准应用包使用生产构建标签。回执丢失场景由本机副本注入，API、PostgreSQL、Web 和受控对象服务执行实际请求。隔离栈、卷、合成记录、专用 Chrome 与测试钥匙串已清理。

**待验**：实际全屏、多显示器及多 Space 的焦点归还；系统输入法候选窗（已测组合事件）；屏幕录制权限授予/拒绝与实际框选；Finder 拖放、物理全局快捷键和菜单栏拖悬；Intel、macOS 13 实机兼容性以及 Developer ID、公证与分发。

## 5. 旧版单机 MyGo 桌面端（过渡保留说明）

仓库根目录仍保留旧版单机离线笔记程序（Go 1.27.3 + MyGo Native UI + SQLite，版本 `0.2.0`），供已有本机用户继续使用与回退，新版 `apps/desktop/` 与其完全隔离：

- 入口与模块：`main.go`、`mygo.json`、`internal/{app,entries,ai,db,model,urltitle,validation}/`。
- 数据隔离：旧版默认读写 `./data/spark.sqlite`（已加入 `.gitignore`）。新版桌面端必须使用独立目录（`SPARK_DESKTOP_DATA_DIR` 或 `os.UserConfigDir()/SparkDesktop`），**严禁读取、修改或清理旧版 `data/`**。
- 旧版只读验证命令（仅在涉及根目录旧代码时执行，测试须隔离 `SPARK_DATA_DIR` 与可写模块缓存）：

```bash
CGO_ENABLED=0 go build ./...
CGO_ENABLED=0 go vet ./...
go tool mygo vet .
CGO_ENABLED=0 go test -v ./...
```

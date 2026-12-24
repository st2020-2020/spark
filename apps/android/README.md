# Spark Android

在浏览器、相册或其他应用分享文字、网页或图片时，选择「灵光」。可核对内容、补充用途或勾选本条排除 AI，再保存到 Spark。AI 的授权、额度与项目建议由同一个 Spark 账号管理。

## 构建与安装

Android v0.5.0 本地候选（`versionCode = 8`）最低支持 Android 7.0（API 24），设备需安装可运行 Spark 网页的 Android System WebView。三个变体可以同机安装，各自保存登录状态与本机草稿。

| 变体 | 包名 | 工作区与服务 |
| --- | --- | --- |
| `prod`（灵光） | `cloud.stwqy.spark` | 随包工作区，生产服务 |
| `preview`（Spark 灵光体验版） | `cloud.stwqy.spark.preview` | 随包工作区，生产服务 |
| `dev`（Spark Dev） | `cloud.stwqy.spark.dev` | 加载开发站点，默认 `http://10.0.2.2:5173` |

准备 JDK 17、Android SDK Platform 35 和 SDK Build Tools 34.0.0。用 Android Studio 打开 `apps/android/` 或设置 `JAVA_HOME` 和 `ANDROID_HOME`。首次构建需要访问 Gradle 分发站点、Google Maven 与 Maven Central。Windows PowerShell 将下列命令中的 `./gradlew` 换为 `.\gradlew.bat`。[Android Gradle Plugin 兼容性](https://developer.android.com/build/releases/past-releases/agp-8-7-0-release-notes)

**正式包和体验包**（包括 debug 和 release）均需要同一工作树中的 `apps/web/`、`apps/android/` 与 [品牌资源](../../assets/brand/README.md)。构建时将 `AppIcon.svg` 作为随包工作区的 `spark.svg`；原生应用图标、前景与单色模板分别对应 `AppIcon.svg`、`Bird.svg` 和 `MenuBar.svg`。准备好 Node.js 与 npm 后，从仓库根目录执行以下命令。Gradle 调用 Vite 构建生产静态资源并打入 APK，无需单独部署网页。

```sh
cd apps/web
npm ci
cd ../android
./gradlew :app:assembleProdRelease :app:assemblePreviewRelease
```

两个包均在 `https://spark.stwqy.cloud` 同源加载包内页面和静态资源。登录、API、收藏与附件仍需联网，图片按服务端签发的地址上传。同一账号的线上数据互通；更新随包界面需要升级 APK。

体验版输出到 `app/build/outputs/apk/preview/release/app-preview-release-unsigned.apk`，签名后即可安装。如需直接安装调试体验包，可在同一目录执行以下命令。安装后打开「Spark 灵光体验版」，使用现网测试账号登录。

```sh
./gradlew :app:assemblePreviewDebug
adb install -r app/build/outputs/apk/preview/debug/app-preview-debug.apk
```

已拿到签名体验 APK 的用户可直接在手机上打开安装文件；如系统询问安装来源，仅对打开该文件的应用放行即可。无需卸载正式版。首次使用需在体验版内登录；原应用内尚未发送的草稿仍留在原应用。后续覆盖安装体验版须使用同一体验签名。

在 `apps/android/` 运行 JVM 测试与调试构建。只有 `dev` 开发包可单独使用含 Wrapper 的 `apps/android/` 目录构建。

```sh
./gradlew :app:testProdDebugUnitTest :app:assembleProdDebug :app:assembleDevDebug
adb install -r app/build/outputs/apk/dev/debug/app-dev-debug.apk
```

正式 release 输出到 `app/build/outputs/apk/prod/release/app-prod-release-unsigned.apk`。在 Android Studio 通过 **Build → Generate Signed App Bundle or APK** 签名，覆盖安装需包名与原签名一致，签名文件和密码由发布者保管。开发包可在 `local.properties` 中设置 `spark.dev.origin`，支持 HTTPS 或 `10.0.2.2`、`127.0.0.1`、`localhost` 上的 HTTP。[隔离部署说明](../../deploy/README.md)

正式版显示名从「Spark 灵光」改为「灵光」，包名 `cloud.stwqy.spark` 不变。覆盖升级须沿用 2026-12-04 起的发行证书，SHA-256：`F1:AC:BA:81:4F:76:59:20:E1:8B:EC:C4:16:10:B6:24:B8:90:7B:C0:58:7F:BD:F0:FB:0B:1C:E8:37:A4:6D:3D`。发布者应在仓库外保管和备份密钥及其解锁口令。遇到同包名旧版签名不一致时，请先保留旧版并同步其中的本机草稿。

## 收藏画廊

正式版和体验版登录后默认打开「收藏」，展示未移入回收站的线上收藏。按「全部 / 图片 / 文字 / 链接」筛选，左右滑动或点缩略图切换，点标题查看详情。右上角可搜索全部收藏或切换网格，点网格中的一条返回单条浏览。

底栏可切换「收藏 / 项目 / 标记」，右下角「记一条」用于收集。标记与网页端的同名「标记」标签双向互通，取消标记只移除这一条收藏上的标签。原「收件箱」和「本机草稿」从左上角「灵光」菜单进入。普通浏览器和加载开发站点的 `dev` 包不启用画廊。

## 随包字体

构建直接使用仓库内的字体，无需联网取字。Vite 仅在 `/_spark_apk/` 基址引入 [Android 字体样式](../web/src/styles/android-fonts.css)。字体输出到 `assets/` 单层目录，沿用随包工作区的资源白名单。Compose 从 [res/font](app/src/main/res/font/) 读取 TTF。

- [Plus Jakarta Sans](https://github.com/google/fonts/tree/main/ofl/plusjakartasans) 2.071 使用 FontTools 固定为 500、600、700，保留拉丁字母、数字、常用符号和等宽数字特性。工作区用 WOFF2，原生端只取 500。
- [霞鹜文楷 Lite](https://github.com/lxgw/LxgwWenKai-Lite) 1.530 Medium 经 FontTools 裁剪后改名为 Spark Journal。工作区包含 GB 2312 的 6,763 个汉字及全角标点，其他字形由系统补足。原生端仅收录「收藏到灵光」「本机草稿」「编辑草稿」「草稿箱是空的」「暂时连不上灵光」所需的字形，改这些标题时同步调整子集。用户输入的中文使用系统字体。
- 两套字体的 [SIL OFL 1.1 授权与版权声明](app/src/main/assets/licenses/) 随 APK 分发。

## 原生分享和本机草稿

文字与网址通过 `ACTION_SEND` 的 `text/plain` 入口接收。图片通过 `ACTION_SEND` 或 `ACTION_SEND_MULTIPLE` 的 `image/*` 入口接收，可单独保存或附上文字。每条最多 9 张，每张最多 5 MiB，支持 JPEG、PNG、GIF 和 WebP。悬浮卡片和草稿编辑器可查看缩略图、单张上传状态、重试或移除图片。

收到图文时，Spark 先保存正文和图片条目，再读取图片，单张最多等待 15 秒。原分享授权仍有效时可逐张重试。关闭分享卡时如有图片未导入，会显示缺图数量，可点「继续编辑」或「保留草稿并关闭」。稍后可在本机草稿对应的位置点「重新选择」，也可移除该条目。正文和其他已导入的图片会保留。

断网时可存为待发送草稿。打开查看后仍排队，选择「暂停发送并编辑」可继续修改。恢复联网后，WorkManager 对当前已验证账号的草稿尝试续传。若设备限制后台读取登录状态，重新打开 Spark 会检查队列，也可在草稿箱单条重试。待确认草稿会核对原收藏 UUID，必要时重放原提交。图片副本保存在应用私有目录，收藏确认或删除草稿后清理。Android 7.1 及更新版本可长按应用图标打开本机草稿。v1 草稿库随首次打开迁移到 Room v2，保留草稿归属和冻结的收藏 UUID。

## 首次真机验收

正式包和体验包都会写入生产账号。真机验收请使用专门的测试账号及合成材料。验证基础收藏时可勾选单条排除 AI。

安装后可用一条命令打开分享编辑页。看到预填网址后，仍由你决定是否保存。

```sh
adb shell am start -a android.intent.action.SEND -t text/plain --es android.intent.extra.TEXT https://example.com/spark-test -p cloud.stwqy.spark.preview
```

- 切换收藏类型、滑动和点缩略图，核对网格选中项与详情。用系统返回退出网格，从左上角菜单进入原收件箱。
- 在应用中标记一条收藏，刷新网页核对「标记」标签；在网页端移除该标签，刷新应用确认该条退出标记画廊，其他收藏不受影响。
- 从浏览器分享一个带标题的网址，再从其他应用分享两段文字。检查悬浮卡片预填正文和网址，选择项目、标签并展开更多选项补充用途或标题。保存后应回到来源应用。打开收件箱核对文字、链接和归类。
- 在分享页编辑后断网，从缓存选择项目并点「存为待发送草稿」。重新打开本机草稿，核对预览和待发送状态。恢复联网后使用原账号发送。若发送后连接中断，可在草稿箱重试，检查收件箱只有一条对应记录。
- 从相册或截屏分享单张图片和多张图片，分别保存纯图和图文。检查缩略图、单图进度和移除操作，再在收件箱核对图片数量、顺序和正文。用超过 5 MiB 或损坏的合成图片验证拒绝提示。
- 分享多图并在断网后存为草稿。重新打开应用、回到桌面并恢复联网，核对待发送状态和最终收藏。测试上传或提交时断网后的恢复，并核对收件箱只生成一条收藏。
- 在未登录或会话过期时分享，完成登录并返回草稿。用两个测试账号切换，核对各自已绑定的草稿、收藏和待确认项目建议。
- 在草稿箱用「记一条」新建草稿。打开后验证继续编辑，以及删除确认的取消和删除路径。
- 用有既存建议的账号打开「待确认」，确认加入项目，再刷新查看决定是否保留。该页面沿用手机版网页的实时提示。
- 关闭含未导入图片的分享卡，确认提示的数量，在草稿箱补选缺图并核对正文及其他图片。打开待发送草稿后返回，再进入并点「暂停发送并编辑」，核对两次操作后的队列状态。
- 在工作区选择一张和多张相册图片，确认取消后可以再次选择。混选无效文件与有效图片时，核对已填的剩余名额和提示。在有 CSV 导入入口的页面核对系统文件选择。
- 工作区打开菜单或图片预览后，用系统返回键或返回手势逐层关闭。编辑器含未保存的图片时选择留下，核对正文与图片仍可继续编辑。
- 切换四套配色的深浅模式，查看状态栏与导航栏。断网打开页面后恢复网络，点击「重试」。
- 在收藏详情下载 PNG 分享卡并打开系统分享。在设置导出 ZIP，检查下载目录中的文件。Android 7–9 使用系统文件选择器指定保存位置。

## v0.4 正式包验证

2026-12-12，Android 15 模拟器从 v0.4.0 正式包直接升级至 v0.4.1，桌面应用列表与登录页均显示衔笔雀。

2026-12-11，在 Android 15 模拟器保留数据覆盖安装 v0.3.1 → v0.4.0 正式包。从登录页进入「本机草稿」后，旧版访客草稿可以打开，正文与本机保存状态一致。体验包与正式包的草稿不互通。[验证详情与限制](../../docs/releases/android-v0.4.md#验证记录)

## v0.3 历史验证

2026-11-22，67 项 JVM 测试及 `prodDebug`、`devDebug`、`prodRelease` 构建通过。API 35 模拟器使用合成图片和本地协议夹具验证了单图和多图分享、断网入队、强制停止并重开后的后台发送、逐张移除和本机媒体清理。使用相同的本地调试签名从 v0.1.0 覆盖安装至 v0.2.0，再升级到 v0.3.0，原有两条离线草稿均可打开。

v0.3.1 已另行验证签名体验包在 Android 15 模拟器上的启动、系统多图分享、草稿重开与缺图补选。该批次未验证生产账号登录、真实附件上传、真机后台续传及正式签名覆盖安装。[Android v0.3.1 验证记录](../../docs/releases/android-v0.3.md#android-v031-分享与草稿恢复)

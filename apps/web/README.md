# Spark Web (`apps/web`)

Spark 在线邀请内测版 Web 前端，基于 React、TypeScript、Vite、React Router、TanStack Query 与受限 Tiptap 编辑器构建，接口类型由 `contracts/openapi.json` 生成。页面行为见 [WEB.md](../../docs/design/WEB.md)，视觉、配色令牌与组件规范见 [WEB-VISUAL.md](../../docs/design/WEB-VISUAL.md)。

## 依赖安装与类型生成

```bash
cd apps/web
npm ci
npm run gen:types
```

`npm run gen:types` 读取 `../../contracts/openapi.json` 生成 `src/api/schema.d.ts`。

## 本地开发与容器联调

默认配置对接本地后端 `http://127.0.0.1:8080`：

- 开发服务器固定监听端口 `5173`（`strictPort: true`），主机地址由 `VITE_DEV_HOST` 控制（默认 `127.0.0.1`，容器内设为 `0.0.0.0`）
- `/api` 通过 Vite proxy 转发至 `VITE_API_PROXY_TARGET`（默认 `http://127.0.0.1:8080`，容器内可设为后端服务名如 `http://api:8080`）
- 健康检查调用契约定义的 `GET /api/v1/health/live` 与 `GET /api/v1/health/ready`
- 会话启动时通过 `GET /api/v1/auth/session` 恢复账号与 `csrf_token`，写请求携带 `X-CSRF-Token`

启动真实联调模式（默认）：

```bash
npm run dev
```

容器（OrbStack Compose）启动参考：

- `Dockerfile`: `apps/web/Dockerfile`（基于 `node:22-alpine`，`npm ci`，默认 `CMD ["npm", "run", "dev"]`）
- 环境变量：`VITE_DEV_HOST=0.0.0.0`、`VITE_API_PROXY_TARGET=http://<backend-service>:8080`
- 端口映射：`127.0.0.1:5173:5173`（宿主机浏览器继续访问 `http://127.0.0.1:5173`）

### 测试适配器模式（仅本地开发/测试隔离使用）

当后端尚未启动时，可显式启用本地内存测试适配器（仅在 `import.meta.env.DEV` 或 Vitest 测试中生效，生产构建 `npm run build` 中完全隔离且不可达；界面顶部会明确提示处于模拟模式，且不会假报真实邮件或模型处理成功）：

```bash
VITE_USE_TEST_ADAPTER=true npm run dev
```

或在开发模式访问 `http://127.0.0.1:5173/?adapter=test`（使用 `?adapter=real` 切回真实后端）。

测试适配器默认内置管理员账号（`admin@spark.local` / `SparkAdmin1234!`）与初始测试邀请码（`SPARK-TEST-0001`、`SPARK-TEST-0002`）。

## 检查与测试

```bash
npm run typecheck
npm run test
npm run build
```

## 共用素材

标志与手帐插画在仓库根目录的 [assets/brand](../../assets/brand/README.md) 与 [assets/journal](../../assets/journal/README.md)，源码直接引用。开发服务器已放行这个目录；开发容器的构建目录只有 `apps/web`，由 `deploy/compose.dev.yaml` 的 `additional_contexts` 把 `assets/` 带进镜像，需要 Docker Compose 2.17 或更新版本。

## 手写字体

`src/styles/fonts/journal/` 是 [霞鹜文楷 Lite](https://github.com/lxgw/LxgwWenKai-Lite) 1.530 Medium 的网页分片，改名为 Spark Journal，按 [OFL 1.1](src/styles/fonts/journal/OFL.txt) 使用。收录 GB 2312 的 6,763 个汉字、假名、拉丁字母、数字与常用标点，常用字 200 个一片，其余 60 个一片，共 104 片、约 1.9 MB，浏览器只下载页面用到的分片。

只有普通网页链接 `web-fonts.css`，Android 随包工作区使用 [android-fonts.css](src/styles/android-fonts.css)，由 `vite.config.ts` 按构建基址选择。更新字体时下载上述版本的 TTF 后执行：

```bash
python -m pip install fonttools brotli jieba
python scripts/journal-font.py LXGWWenKaiLite-Medium.ttf
```

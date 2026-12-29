# Cloudflare Workers 部署

## Git Workers Builds

- GitHub repository：`ShurikenArtist831/ai_agent_01`
- Root directory：仓库根目录（留空或 `/`）
- Build command：留空
- Deploy command：`npx wrangler deploy`
- Node.js build environment：`24.22.1`（可设为 non-secret build variable `NODE_VERSION=24.22.1`）
- Preview URLs：关闭（也由 `wrangler.jsonc` 中的 `preview_urls: false` 关闭）
- Production environment：使用 `ai-agent-01` 的 `workers.dev` 地址

根目录 `npm ci` 安装锁定的 Wrangler。Wrangler 读取 `wrangler.jsonc` 的 `build.command`，在部署或 dry-run 检查 assets 目录前执行 `npm run build`；该脚本再运行 `npm --prefix frontEnd ci` 和 `npm --prefix frontEnd run build`，生成 Angular assets。`build.watch_dir` 只监听 Worker、共享模块和前端源码，不监听 `dist` 输出，避免 dev 构建循环。

## Secrets

在 Cloudflare Worker 的 production secrets 中设置：

- `APP_ACCESS_PASSWORD`：至少 24 个字符的高熵随机密码。整个 Worker（页面、资源和 API）使用 HTTP Basic 保护，用户名固定为 `chat`。浏览器会弹出登录框。
- `OPENAI_API_KEY`：仅用于 GPT 请求。未设置时 Worker 不会请求 OpenAI。

可选的非 secret Worker variable：

- `OPENAI_MODEL`：默认为 `gpt-6-luna`。

也可通过 Wrangler CLI 设置 secrets：`npx wrangler secret put APP_ACCESS_PASSWORD` 和 `npx wrangler secret put OPENAI_API_KEY`。不要把密钥写入 Git、`wrangler.jsonc` 或构建变量。

## 本地检查和部署

```sh
npm ci
npm run check
npx wrangler deploy --dry-run
npm run deploy
```

`npm run dev` 会用 Wrangler 在本地运行 Worker；它不会连接本机 Ollama。Worker `/api/status` 会明确报告 `deployment: "cloud"`，界面首次读取状态后默认切到 GPT。云端千问不可用。

Windows 可从仓库根目录运行 `deploy-cloudflare.cmd --dry-run` 做本地预演，或运行 `deploy-cloudflare.cmd` 执行真实部署。脚本使用仓库本地 Wrangler，不需要全局安装；Wrangler 会自动运行配置中的 Angular build。脚本不会设置或读取 secrets。该命令与 GitHub Workers Builds 独立，Git 自动部署仍由 Dashboard 配置的触发器负责。

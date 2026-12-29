# Cloudflare Workers 部署

## Git Workers Builds

- GitHub repository：`ShurikenArtist831/ai_agent_01`
- 该远端 main 目前为空；先把本地项目提交并推送，再在 Dashboard 连接构建。
- Root directory：仓库根目录（留空或 `/`）
- Build command：`npm run build`
- Deploy command：`npx wrangler deploy`
- Node.js build environment：`24.22.1`（可设为 non-secret build variable `NODE_VERSION=24.22.1`）
- Preview URLs：关闭（也由 `wrangler.jsonc` 中的 `preview_urls: false` 关闭）
- Production environment：使用 `ai-agent` 的 `workers.dev` 地址

根目录 `npm ci` 安装锁定的 Wrangler。构建脚本随后运行 `npm --prefix frontEnd ci` 和 `npm --prefix frontEnd run build`，Angular 产物写入 Wrangler 配置中的 assets 目录。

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
npm run build
npx wrangler deploy --dry-run
npm run deploy
```

`npm run dev` 会用 Wrangler 在本地运行 Worker；它不会连接本机 Ollama。Worker `/api/status` 会明确报告 `deployment: "cloud"`，界面首次读取状态后默认切到 GPT。云端千问不可用。

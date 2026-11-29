# Agent 浏览器回归

`test/ui.mjs` 保留快速 DOM 事件回归；`test/browser.mjs` 使用真实 Chromium 验证焦点、尺寸和滚动，只使用本机模拟 API，无需 Worker、账号或真实模型。

## 执行

需要 Node 22.13+、Playwright 和一个 Chromium 浏览器。项目没有新增生产依赖，也不会在 `npm test` 中自动下载浏览器。

已有预装 Playwright / Chrome / Edge 时：

```bash
PLAYWRIGHT_MODULE_PATH=/absolute/path/to/playwright/index.mjs \
BROWSER_EXECUTABLE=/absolute/path/to/chromium-or-edge \
npm run test:browser
```

如果本地没有这些工具，可在测试环境临时安装（不改 package.json/lockfile），然后运行：

```bash
npm install --no-save --package-lock=false playwright
npx playwright install chromium
npm run test:browser
```

CI 可在有网络与浏览器运行权限的独立任务中执行上述安装和测试步骤；现有离线 CI 未改动。测试只监听 `127.0.0.1` 随机端口，结束会关闭服务和浏览器。按需设置 `BROWSER_OUTPUT_DIR=/absolute/output/path` 保存 320/390/1280px 截图。

## 内嵌版

两个仓库在同级目录时，从工作区根目录执行（环境变量同上）：

```bash
node cf-agent-web/test/browser.mjs cf-llm-gateway/src/agent/ui/html.js embedded
```

也可直接验证内嵌 UI 的 DOM 回归：

```bash
node cf-agent-web/test/ui.mjs cf-llm-gateway/src/agent/ui/app.js embedded
```

## 覆盖与边界

- 输入法 composition Enter、Shift+Enter、REST 请求等待与停止、草稿保留、失败恢复。
- 模拟 WebSocket 增量、用户上翻暂停跟随、最新消息入口、Markdown 高度变化、历史分页锚点。
- 320/390/768/840/841/1280px 溢出与输入区位置、移动导航焦点循环、缩短视口及横屏、减弱动效。
- 会话生图：窄屏对话框、默认不发送模型、聊天草稿不变、生成状态、预览下载、刷新后读回且不重新提交。
- 所有交互通过浏览器 DOM 和模拟网络接口发生，不调用应用私有函数。
- 模拟事件不能替代真实输入法；桌面浏览器调整视口不能替代 iOS/Android 软键盘、VoiceOver/TalkBack 或真实 Cloudflare WebSocket 联调。

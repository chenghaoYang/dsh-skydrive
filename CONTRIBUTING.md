# Contributing to DSH SkyDrive

Use a source checkout, Node.js 24 and npm. The installable ZIP contains only runtime files. DSH provides its own Cordis, Schemastery and React at runtime. Do not add a second copy of those packages to the plugin.

## Build and verify

Run from the repository root.

```sh
npm ci
npm run typecheck
npm run build
npm test
npm test -- --cli
npm run package
```

- **Build** regenerates `lib/index.js` and `lib/client.js`. Commit both bundles with their sources. A local DSH installation loads them directly.
- **SDK tests** need a local DSH installation. On macOS the default runner uses the installed DeepSeek Harness app in Electron's Node mode, falling back to the CLI if the app is absent. Check the first lines of output. The explicit CLI run needs `dsh` on PATH. Set `DSH_NODE_MODULES` and `DSH_NODE_EXECUTABLE` for a custom SDK layout.
- **Web smoke** uses `node scripts/smoke-web.mjs` with the DSH CLI and its offline dependencies already installed. It boots an isolated Web profile, uses a local decision fixture and checks the real plugin routes with a fixture renderer.
- **DOM checks** use `node test/dom-browser.mjs`. Open the printed loopback address in Chrome and verify the reported checks. This page tests synthetic fields, scrolling and event dispatch.
- **Window image routing** uses `node test/run-desktop.mjs scripts/eval-image-route.mjs` with the Desktop SDK. It passes a synthetic image through two test routes. It must withhold the image when the selected model changes.
- **Package** writes `dist/dsh-skydrive-v0.1.0.zip` for this release. Extract it outside the source directory, then add the extracted folder in Desktop. Keep test profiles outside the source checkout.

## Implementation

| Area | Start here |
| --- | --- |
| Host lifecycle, settings and routes | [Host entry](src/index.ts), [schema](src/host/config.ts), [routes](src/host/routes.ts) |
| Model adapters | [Planner](src/host/planner-client.ts), [DSH](src/host/dsh-llm-transport.ts), [decisions](src/host/systemone-client.ts), [speech](src/host/audio.ts) |
| Actions, confirmation and evidence | [Runner](src/host/runner.ts), [safety](src/host/safety.ts), [readback](src/host/readback.ts) |
| Overlay and page controls | [Client entry](src/client/index.tsx), [model form](src/client/companion/ModelEditor.tsx), [DOM bridge](src/client/dom-bridge.ts) |
| English and Chinese strings | [English](locale/en.json), [Chinese](locale/zh.json), [fallback copy](src/client/companion/copy.ts) |

Keep the two locale files aligned. Use document-relative `api/skydrive/…` calls and dispose Host registrations with their Cordis scope. Treat control labels, tool results and external documents as data. Preserve confirmation, takeover and per-image consent. A planner's completion claim is not an action receipt.

For UI changes, repeat the [Desktop demo](docs/en/demo.md) in a disposable profile. Report Desktop, SDK and Web observations separately. Before changing a prompt, capture the initial page, task and expected outcome so the same task can be repeated. Use synthetic data, never production credentials or private screenshots.

## 中文贡献说明

请使用源码仓库、Node.js 24 和本机 DSH。先执行上面的安装、类型检查、构建和测试命令。检查输出里的实际 SDK，Desktop 缺失时默认测试可能回退到 CLI。修改源码后重新生成并提交 `lib/`，保持中英文键和英文回退文案一致。

界面修改请在独立配置中安装解压后的目录，按[实机步骤](docs/zh-CN/demo.md)验证。测试配置和安装目录都放在源码仓库外。指路不能触发点击，变更要有实际回读，保留接管、确认和截图逐次授权。使用合成数据，不提交密钥或私人画面。

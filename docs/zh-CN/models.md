# 配置模型

[首页](../../README.zh-CN.md) · [English](../en/models.md)

新安装的 Desktop 可以先试[指路与点击](demo.md)，无需另外配置模型。要处理复杂任务，建议从 DSH 里已有的规划模型开始。独立决策和语音服务均可选。

按 **Ctrl + 空格** 唤起 SkyDrive，在胶囊右侧点 **选项 → 配置模型**。切换标签页会保留本次填写的内容。点「保存设置」后，由 DSH 设置服务保存并生效。重新打开选项可查看当前选择。切换服务前请先完成或停止当前任务。

![DSH Desktop 中的决策模型设置，画面为本地地址示例](../../assets/screenshots/models.zh-CN.png)

## 可以先这样搭配

| 用途 | 规划模型 | 决策模型 | 语音识别 |
| --- | --- | --- | --- |
| 先体验指路 | DSH，两个 ID 都留空 | 本地规则 | 关闭 |
| 让现有 DSH 模型听指令 | DSH | 本地规则 | DSH，需要先在 DSH 中配置好识别服务 |
| 三类模型分别部署 | OpenAI 或 Anthropic | OpenAI 或 SystemOne | OpenAI 兼容音频转写 |

### 规划模型

选择 **DSH** 时默认跟随 DSH 的模型。要固定使用另一条已有配置，填写 DSH 模型目录里的服务商 ID 和模型 ID。凭据及模型支持的思考强度由 DSH 管理。只有明确声明支持图片输入的 DSH 模型，才能接收用户逐张批准的外部窗口截图。

选择 **OpenAI · Chat Completions** 或 **Anthropic · Messages** 时，填写服务地址、该接口实际提供的模型 ID 和可选的密钥环境变量名。模型需要能按指令逐行输出 JSON 动作。直连规划模型会收到相关文字、可访问的控件信息和执行结果，不会收到外部窗口截图。

### 决策模型

**本地规则**直接判断常见操作的风险，不运行额外模型。需要更多能力时，独立决策服务可根据同义词匹配可见控件、判断语音意图、评估操作风险，并对照观察结果核对任务是否完成。

**OpenAI** 使用非流式对话接口，SkyDrive 会在每次请求中给出 JSON 回答格式。**SystemOne** 使用原生批量问题接口。如果用户选择的服务无法给出有效风险判断，变更操作会等待确认，除非用户明确启用了自动确认。缺少回读时不能据此认定操作成功。初次测试建议关闭自动确认。

### 语音识别

- **已关闭**时隐藏麦克风。选择 **DSH** 使用 DSH 语音设置中选定的识别服务。
- **OpenAI** 将 WAV 文件发送到兼容 Audio Transcriptions 的接口，自建转写服务也可以用同一协议。
- **浏览器识别**仅在明确选择且浏览器支持 Web Speech 时使用。浏览器可能调用云端服务。

点击麦克风再开始说话，每段最长 30 秒。开启「连续对话」后可直接叫名字，例如「SkyDrive，指出插件」。切换服务会停止当前录音。此版本将语音转成指令，不提供语音合成。

## 直连地址怎么填

下表假定你已经部署了服务或拥有授权。SkyDrive 不会安装或启动推理服务。模型名称仅为示例，请替换为接口实际提供的 ID。

| 用途和协议 | 基础地址示例 | 模型 ID 示例 | 请求路径 |
| --- | --- | --- | --- |
| 规划 · OpenAI | `http://localhost:8000/v1` | `local-planner` | `/v1/chat/completions` |
| 规划 · Anthropic | `https://models.example/v1` | `messages-planner` | `/v1/messages` |
| 决策 · OpenAI | `http://localhost:8001/v1` | `local-decider` | `/v1/chat/completions` |
| 决策 · SystemOne | `http://localhost:8001/v1` | `decision-model` | `/v1/systemone` |
| 转写 · OpenAI | `http://localhost:8002/v1` | `whisper-1` | `/v1/audio/transcriptions` |

只写协议和主机时会补上 `/v1`。带路径时会保留该路径作为接口根目录，也可直接填写完整接口。请勿在地址中放凭据、查询参数或片段。远程服务建议用 HTTPS。使用 DSH Web 时，localhost 指运行 Host 的机器。

| 接口 | 请求和响应要求 |
| --- | --- |
| Chat 规划 | `stream: true`，包含 system 和 user 消息。SSE 从 `choices[0].delta.content` 读取文字，以 `finish_reason: "stop"` 结束。 |
| Messages 规划 | 流式 Messages 请求包含 `system`、`messages`、`max_tokens`，需要返回文字增量和完整结束标志。 |
| Chat 决策 | `stream: false`，在 `choices[0].message.content` 中返回 JSON 对象，`answers` 以问题 ID 为键。 |
| SystemOne | JSON 请求含 `model`、`state`、`questions`，在 `answers` 返回评分、选项或肯定概率。 |
| 转写 | Multipart 字段为 `file` 和 `model`。文件是单声道 16 kHz、16 位 PCM WAV。返回示例为 `{"text":"指出插件"}`。 |

## DSH Web

需要在 Web 里使用时，在 DSH 宿主上进入解压后的插件根目录，以独立配置启动。不要分享带登录令牌的会话地址。

```sh
dsh plugin --profile web add "link:$PWD" --offline
dsh --profile web --host 127.0.0.1 --port 7080 --no-open
```

打开 DSH 输出的地址。页面操作需要保持前端在线。模型设置会写入当前配置。如果管理员通过命令行 `--patch` 或用户级补丁覆盖了 SkyDrive 的配置，DSH 可能拒绝保存。请在负责覆盖的配置来源中选择模型，或使用没有该覆盖的独立配置。会话运行时不要直接修改当前配置的补丁文件。

## 密钥和排查

无需鉴权的本地服务可以留空。其他服务只填 DSH 宿主能读取的**环境变量名**，例如 `SKYDRIVE_PLANNER_API_KEY`、`SKYDRIVE_DECIDER_API_KEY`、`SKYDRIVE_AUDIO_API_KEY`。输入框里的示例名不会自动生效。SkyDrive 不会搜索项目里的 `.env`。Chat、SystemOne 和转写使用 Bearer，Messages 使用 `x-api-key`。

在 Desktop 启动后才在终端里设置变量，不会影响已运行的 Host。请从配置好的环境中彻底退出并重新启动 Desktop。不要把密钥粘贴到对话或设置里。如果服务拒绝访问，请停止请求并向服务提供方核对权限。

选项菜单显示的是当前选择，不代表已连通。可以用「列出 DSH 中可用的模型，不要修改」测试规划接口，再查看「最近」中的实际步骤。精确指路通常会跳过规划模型，无法用来确认连通性。

[权限与数据](../../SECURITY.md#中文)

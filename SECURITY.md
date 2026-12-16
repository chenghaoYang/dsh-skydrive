# Permissions and data

DSH SkyDrive runs as a local DeepSeek Harness plugin. Install it only from a source you trust. It runs with the permissions of your DSH Host.

- **Page and workspace.** The client observes visible controls in DSH. A task can send your instruction, recent context, visible control names and the results of tool calls to the planner. Depending on the task these may include workspace or window content. The optional decision service receives text relevant to its decision. Page and tool text is untrusted. Review outcomes and any consequential action.
- **Models.** The default planner uses DSH. Local decision rules and exact label matching need no separate service. Direct providers are opt-in. Use HTTPS for remote endpoints, or a local service you control. Use environment variable names for keys. Keep keys and tokens out of URLs, chat, screenshots and issue reports. A host with access to your environment can read the configured variables.
- **Voice.** Voice input starts off. Recording begins only when you activate the mic. The DSH recognizer or custom transcription endpoint receives recorded audio segments. Browser recognition, if explicitly selected, follows the browser’s own data policy. Transcripts can become tasks and appear in recent runs.
- **Other apps.** Computer access starts off. Enabling it also requires a DSH computer-use provider and OS permissions. Grant access only to the intended application. The planner can receive accessibility text. A window screenshot requires separate approval each time. DSH stores the attachment. Only an approved image-capable DSH planner receives that image.
- **Stopping.** Keep auto-confirm off for sensitive tasks. Plan only can still collect context and call models. Press Esc twice to stop a run. Stopping cannot reverse actions already performed.

SkyDrive adds no remote analytics. DSH and any selected service have their own retention policies. Keep a DSH Web session private. Report security problems privately to the repository owner, using only synthetic examples.

## 中文

DSH SkyDrive 在本地以 DSH 宿主的权限运行，请只安装可信来源的插件。

- 插件会观察 DSH 可见控件。按任务需要，规划模型可能收到指令、近期上下文、控件名称、工作区或窗口文本和工具结果。启用远程决策后，决策模型也会收到对应判断所需的文本。请把页面和工具内容视为不可信数据，核对关键操作和实际结果。
- 默认规划使用 DSH。精确匹配和本地规则无需独立服务。远端接口建议使用 HTTPS。本地服务应由你控制。密钥栏只填环境变量名，不要把密钥和令牌放进网址、对话、截图或问题报告。
- 语音输入默认关闭，点麦克风才录音。DSH 识别服务或自定义转写接口会收到音频片段。选择浏览器识别时，音频由浏览器处理。转写内容可以成为任务并出现在最近记录中。
- 跨应用操作默认关闭，还需要 DSH 电脑操作服务和系统权限。仅授权目标应用。规划模型可能收到辅助功能文本。外部窗口截图逐张确认，由 DSH 保存为附件，仅交给获准且支持图片的 DSH 规划模型。
- 敏感任务请关闭自动确认。仅规划仍可能采集上下文并调用模型。连按两次 Esc 中止任务，已经执行的操作不会撤回。

SkyDrive 不增加远程统计。DSH 和所选服务各有自己的数据保留策略。请妥善保护 DSH Web 会话。安全问题请使用合成示例私下联系仓库维护者。

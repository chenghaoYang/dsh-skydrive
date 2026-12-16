# Desktop 实机演示

[首页](../../README.zh-CN.md) · [English](../en/demo.md) · [配置模型](models.md)

## 真实模型操控电脑

[观看 25.5 秒原速实录](https://raw.githubusercontent.com/chenghaoYang/dsh-skydrive/main/assets/demos/computer-use.webp) · [下载 1080p MP4](https://github.com/chenghaoYang/dsh-skydrive/releases/download/v0.1.0/dsh-skydrive-computer-use.mp4) · [English](../en/demo.md)

[![DSH Desktop 与 Chrome 同步原速录屏](../../assets/demos/computer-use.webp)](https://raw.githubusercontent.com/chenghaoYang/dsh-skydrive/main/assets/demos/computer-use.webp)

在 macOS 上的 DeepSeek Harness Desktop 中安装公开发布的 v0.1.0 插件包，另用独立 Chrome 窗口打开[周末邀约](../../examples/weekend.html)。录制时用进程号指定测试浏览器。下面省略了这个临时编号。

> 只用电脑操作，在 Google Chrome 的「周末邀约」里选一场周六下午的活动，两人总预算 150 元。填好活动名称和两人合计，再给小雨写一句带时间、地点的邀请短信。保留备注，不要提交。

指令没有给出活动名、单价、地点、控件编号或短信内容。规划模型通过 macOS 辅助功能读取 Chrome 窗口，从三个选项里做选择。

| 活动 | 周六时间 | 两人合计 | 判断 |
| --- | --- | --- | --- |
| 松林写生 | 09:30 | 96 元 | 在上午 |
| 露台陶艺 | 15:00 | 136 元 | 时间、预算均符合 |
| 手冲咖啡 | 14:00 | 172 元 | 超出预算 |

| 输入指令前 | 填写完成后 |
| --- | --- |
| ![三处空字段，备注已有内容](../../assets/screenshots/weekend-before.png) | ![名称、总价、短信已经填好，备注不变](../../assets/screenshots/weekend-after.png) |

模型现场写下「小雨，周六下午3点在河岸工坊一起做露台陶艺吧，我等你！」。决策模型分别评估三次填写和最终结果。记录显示 **3 轮规划、4 次决策调用、0 次决策错误、3 项字段回读一致**。「记得带相机」仍在原处，没有提交或发送。

| 访问授权 | SkyDrive 最终答复 |
| --- | --- |
| ![请求访问 Google Chrome](../../assets/screenshots/chrome-consent.png) | ![SkyDrive 说明选择理由](../../assets/screenshots/chrome-result.png) |

![SkyDrive 原生操作记录，Google Chrome 访问已允许，三个字段均显示值已核对](../../assets/screenshots/chrome-readback.png)

### 录制方式

两边是同一次运行中同步采集的 DSH Desktop 和 Chrome 应用画面。视频保留输入、授权等待、规划、填写、回读到结束的全过程，原速播放。画面外的双语字幕和计数按实际记录的时间添加。操作者在 SkyDrive 里发出任务，并允许访问测试浏览器。模型现场决定动作和内容，表单写入全部经 DSH 自动电脑操作完成。示例页面仅含 HTML 和 CSS，无 JavaScript、自动填表逻辑、外部资源或提交接口。

SkyDrive 使用独立配置的规划与决策模型。主界面下方的「请选择模型」属于 DSH 聊天区。本次只使用控件文字和状态，两类模型均未收到屏幕图片。视频未展示服务配置或密钥，耗时只代表这次运行。

### 自己试一遍

1. 安装[插件](https://github.com/chenghaoYang/dsh-skydrive/releases/download/v0.1.0/dsh-skydrive-v0.1.0.zip)，在 DSH Desktop 里启用「自动电脑操作」，并[配置模型](models.md)。在「选项 → 配置模型 → 规划模型」下开启「允许通过 DSH 自动电脑操作访问其他应用」，保持手动确认。
2. 下载 [weekend.html](https://raw.githubusercontent.com/chenghaoYang/dsh-skydrive/main/examples/weekend.html)，用 Chrome 打开。建议使用干净的测试配置，只保留示例窗口。
3. 向 SkyDrive 提交上面的指令。使用应用名和窗口标题定位，无需照抄录屏里的进程号。看清授权对象后再允许访问。
4. 核对页面上的字段、原备注和「选项」中的最近操作记录。重新打开空白示例，换个预算或时段再试。不同模型的动作和措辞可能不同。

## 从指路到代操作

[看中文版录屏](../../assets/demos/skydrive.zh-CN.mp4) · [看英文版录屏](../../assets/demos/skydrive.en.mp4)

| 首次使用 | 安装后的插件页 |
| --- | --- |
| ![SkyDrive 首次使用指引](../../assets/screenshots/welcome.zh-CN.png) | ![DSH 插件详情与开关](../../assets/screenshots/plugin.zh-CN.png) |

从「新会话」开始，展开侧栏，保留「可视操作」。要看到相同的空列表，请用没有自动化任务的测试配置。

1. 输入 `同时圈出「插件」和「自动化任务」`。两个入口出现标号，页面仍是新会话。
2. 输入 `点第二个`。实际到达自动化任务页，页面显示「没有已开启的自动化任务」。
3. 输入 `指出「新建自动化任务」`。指针落在按钮上，没有打开新建对话框。
4. 输入 `清除标注` 即可移除高亮。

| 同时标注两个控件 | 只指出目标按钮 |
| --- | --- |
| ![侧栏中的两个编号](../../assets/screenshots/guide.zh-CN.png) | ![空列表中的新建按钮被圈出](../../assets/screenshots/point.zh-CN.png) |

这组操作使用准确的可见名称和本地规则，演示页面交互，不衡量模型速度或质量。

## 验证范围

| 环境 | v0.1.0 结果 |
| --- | --- |
| DSH Desktop 0.3.0-rc.1 | 本地安装、启用与重载、中英文界面、指路、按编号点击、页面回读、双 Esc、三类模型设置保存、真实规划与决策模型参与的 Chrome 表单填写 |
| 模型接入 | 使用本地模拟服务核对流式回复、路由、独立凭据和决策结果。用合成 WAV 验证语音转写链路。 |
| SDK 测试 | Desktop 和 CLI 各 343 项通过，零失败、零跳过 |
| DSH Web，CLI 0.2.2-rc.5 | 独立配置中验证模型保存、原生服务、插件生命周期，以及模拟前端返回的页面操作回执 |
| Chrome 与图片路由 | 独立 DOM 页面通过 20 项检查。使用合成图片验证授权模型绑定和模型切换后阻止交付。 |

这次实录只展示一项具体任务，未评估模型的普遍表现、麦克风识别准确率或其他操作系统上的桌面控制。

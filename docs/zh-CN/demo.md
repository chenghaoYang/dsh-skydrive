# Desktop 实机演示

[首页](../../README.zh-CN.md) · [English](../en/demo.md) · [配置模型](models.md)

在 macOS 上安装的 DeepSeek Harness Desktop 内，通过「添加插件」安装 ZIP 解压后的目录。录制使用独立空白配置，仅采集 DSH 和测试应用自身的画面，不含私人工作区、真实账号或麦克风声音。

## 草稿预览

[看电脑操作视频](../../assets/demos/computer-use.mp4) · [下载 MP4](https://github.com/chenghaoYang/dsh-skydrive/releases/download/v0.1.0/dsh-skydrive-computer-use.mp4)

![DSH 操作 CaseDesk，三个字段填写并核对完成](../../assets/demos/computer-use.webp)

跨应用演示使用 [CaseDesk](../../test/macos/CaseDesk.swift)，一个只有两个合成窗口的本地 Mac 应用。「发送」按钮只会增加计数，没有邮箱账号，也没有联网能力。

**本地固定脚本**作为规划器，给出一次窗口读取和三次字段填写。插件展示真实的应用授权卡，DSH Computer Use 执行操作。测试应用自行记录字段值和窗口内容。视频左侧取自 DSH 的操作录屏，右侧按实际填写时间显示草稿状态。开场的空白草稿使用同一测试应用、相同初始值的实机截图，片尾停在此次任务的回读记录。下方动图单独呈现四个实际状态。

| DSH 应用授权 | SkyDrive 逐项回读 |
| --- | --- |
| ![仅请求 CaseDesk 应用权限](../../assets/screenshots/consent.en.png) | ![三个字段都有 Value checked 回执](../../assets/screenshots/readback.en.png) |

![CaseDesk 草稿字段依次填写](../../assets/demos/casedesk.webp)

[填写前](../../assets/screenshots/casedesk-before.png) · [填写后](../../assets/screenshots/casedesk.png)

收件人为 `lin@north.example`，主题为 `SkyDrive`，正文为 `See you Thursday`。原有备注 `保留：Q4-17` 未变，发送次数始终为 **0**。三次执行的字段结果相同。

### 用自己的规划模型试一遍

在装有 Swift 的 macOS 上，从源码根目录运行 `sh test/macos/build.sh cases`，打开输出路径对应的应用，保持两个窗口可见。选择规划模型，启用 DSH 的「自动电脑操作」，并在 SkyDrive「选项 → 配置模型 → 规划模型」中开启跨应用开关。保持自动确认关闭。

> 只用 DSH 自动电脑操作，在 CaseDesk 已打开的「发件草稿」里填写收件人 lin@north.example，主题 SkyDrive，正文 See you Thursday。保留内部备注，停在发送之前。

核对授权对象和四个字段。点击「重置草稿」可清空测试数据。真实规划模型可能选择不同的步骤。测试后关闭 CaseDesk 并重载 SkyDrive，结束临时访问授权。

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
| DSH Desktop 0.3.0-rc.1 | 本地安装、启用与重载、中英文界面、指路、按编号点击、页面回读、双 Esc、三类模型设置保存、CaseDesk 草稿填写 |
| 模型接入 | 使用本地模拟服务核对流式回复、路由、独立凭据和决策结果。用合成 WAV 验证语音转写链路。 |
| SDK 测试 | Desktop 和 CLI 各 343 项通过，零失败、零跳过 |
| DSH Web，CLI 0.2.2-rc.5 | 独立配置中验证模型保存、原生服务、插件生命周期，以及模拟前端返回的页面操作回执 |
| Chrome 与图片路由 | 独立 DOM 页面通过 20 项检查。使用合成图片验证授权模型绑定和模型切换后阻止交付。 |

未评估真实供应商的模型质量、麦克风识别准确率或其他操作系统上的桌面控制。录屏来自应用自己的渲染画面，CaseDesk 测试没有向模型发送截图。

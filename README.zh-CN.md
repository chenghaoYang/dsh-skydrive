<p align="center">
  <img src="icon.svg" alt="" width="78" height="78">
</p>
<h1 align="center">DSH SkyDrive</h1>
<p align="center"><strong>在 DeepSeek Harness 里，用文字或语音操控 Mac 应用。</strong></p>
<p align="center">
  <a href="README.md">English</a> · 简体中文 · <a href="#安装">安装</a> · <a href="docs/zh-CN/models.md">配置模型</a> · <a href="docs/zh-CN/demo.md">实机演示</a>
</p>

**「周六下午，两个人一共 150 元。选个活动，帮我给小雨写一句邀请，先别提交。」**

SkyDrive 是 DSH 原生插件。大模型读取 Chrome 里的活动清单，核对时间和价格，写出邀请短信。独立的决策模型判断每次填写是否合适，**DSH 自动电脑操作**负责把内容填进窗口，SkyDrive 随后逐项回读。

[**下载安装包 v0.1.0**](https://github.com/chenghaoYang/dsh-skydrive/releases/download/v0.1.0/dsh-skydrive-v0.1.0.zip) · [**观看完整实录**](https://raw.githubusercontent.com/chenghaoYang/dsh-skydrive/main/assets/demos/computer-use.webp) · [下载 1080p MP4](https://github.com/chenghaoYang/dsh-skydrive/releases/download/v0.1.0/dsh-skydrive-computer-use.mp4) · [English](README.md)

[![SkyDrive 读取 Chrome 的活动清单，选中周六的露台陶艺，算出两人 136 元，填写邀请并逐项核对。](assets/demos/computer-use.webp)](https://raw.githubusercontent.com/chenghaoYang/dsh-skydrive/main/assets/demos/computer-use.webp)

**25.5 秒，原速连续录制。** 实际运行经过 3 轮规划、4 次决策调用。三个字段均回读一致，备注保留。演示使用的[离线页面](examples/weekend.html)只有 HTML 和 CSS。[查看完整指令、回执与复现步骤](docs/zh-CN/demo.md#真实模型操控电脑)。

## 安装

1. [下载插件 ZIP](https://github.com/chenghaoYang/dsh-skydrive/releases/download/v0.1.0/dsh-skydrive-v0.1.0.zip)，解压到准备长期保留的位置。
2. 打开 DeepSeek Harness Desktop 的 **插件 → 添加插件**。粘贴解压后 **`dsh-skydrive`** 目录的完整路径，确认该目录下有 `package.json`，点击「安装」并启用。
3. 点侧栏底部的箭头，或按 **Ctrl + 空格** 唤起胶囊。若 macOS 输入法占用了快捷键，直接点箭头即可。

也可以把仓库根目录作为本地插件安装。仓库和安装包都带有编译好的 Host 和 Client，不需要 Python、独立服务或手动构建。

如果已装 Freefall 的 DSH 插件，两个插件会响应相同的快捷键。建议同一个配置中只启用一个。

## 操控 Mac 应用

1. 在 DSH Desktop 的插件页启用「自动电脑操作」，按提示授予 macOS 权限。
2. 打开 SkyDrive 的「选项 → 配置模型 → 规划模型」。选用已配置好的 DSH 模型，也可以接入自己的模型。开启「允许通过 DSH 自动电脑操作访问其他应用」，点「保存设置」。
3. 保持「可视操作」和手动确认。指令里写明目标应用、窗口和任务，核对授权卡上的应用名再允许访问。

第一次可以在「文本编辑」里新建一份空白文稿，试试这条指令。

> 在「文本编辑」的空白文稿里输入「你好，SkyDrive」，保持窗口打开，不要保存。

完成后亲自核对文稿。需要停止时**连按两次 Esc**，已完成的操作会保留。想亲自修改后再继续，请先暂停。具体效果取决于规划模型和应用对电脑操作的支持。

## 在 DSH 里指路和点击

![先圈出插件和自动化任务，再点第二个，最后只指出新建自动化任务按钮](assets/demos/skydrive.zh-CN.webp)

[看中文实机录屏](assets/demos/skydrive.zh-CN.mp4) · [查看截图](docs/zh-CN/demo.md#从指路到代操作)

展开侧栏，保留默认的「可视操作」，在胶囊里逐句输入。

| 你说 | 界面会发生什么 |
| --- | --- |
| `同时圈出「插件」和「自动化任务」` | 两个入口分别标上 1 和 2，页面不跳转。 |
| `点第二个` | 打开自动化任务列表，等待页面回执。 |
| `指出「新建自动化任务」` | 圈出空列表中的按钮，不创建任务。 |
| `清除标注` | 在本地移除标注。 |

控件需要出现在当前页面上，名称要与界面语言一致。已有任务时页面可能不同，可以改试「指出插件」。

准确匹配可见名称时可在本地完成。焦点在胶囊内时，按一次 **Esc** 隐藏胶囊。可视操作中，手动输入会中断任务。

## 三类模型，按需选择

点胶囊右侧的 **选项 → 配置模型**。每种接口都能单独指定地址、模型 ID 和密钥环境变量，按需要配置即可。

| 用途 | 默认行为 | 还可以选 |
| --- | --- | --- |
| 规划模型 | 跟随 DSH | 指定 DSH 服务商和模型，或直连 OpenAI 兼容 Chat Completions、Anthropic Messages |
| 决策模型 | 本地规则 | OpenAI 兼容 Chat Completions 或 SystemOne，辅助判断风险、语义定位和核对完成情况 |
| 语音识别 | 关闭 | DSH 语音服务、OpenAI 兼容 Audio Transcriptions 或浏览器识别 |

[模型配置和本地接口示例](docs/zh-CN/models.md) · [查看配置界面](assets/screenshots/models.zh-CN.png)

## 隐私与权限

- 「仅规划」会模拟变更，但仍可能读取上下文和调用模型。涉及敏感内容时请关闭自动确认。
- 直连接口可能收到任务文字和界面信息。外部窗口截图逐张确认，仅交给获准并支持图片的 **DSH 规划模型**，不会发送给直连接口。
- 本次使用 macOS 上的 DSH Desktop `0.3.0-rc.1` 实测，另用 CLI `0.2.2-rc.5` 验证 DSH Web。页面操作需要在线前端，跨应用需要电脑操作服务。

[隐私和权限](SECURITY.md#中文) · [构建和测试](CONTRIBUTING.md) · [版本说明](CHANGELOG.md)

## 项目来源

DSH SkyDrive 把 Skydive 式的电脑操作和指路带进 DeepSeek Harness，是基于 [Freefall](https://github.com/walidboulanouar/freefall) 二次开发的独立社区插件。从维护者的 Freefall 分支中提取原生 DSH 插件 0.5.1 后独立维护和发版。项目与 DeepSeek、OpenAI、Microsoft 均无官方关联。

[MIT 许可证](LICENSE) · [来源及署名](NOTICE)

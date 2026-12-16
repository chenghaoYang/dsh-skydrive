# DSH SkyDrive · Launch kit

[GitHub](https://github.com/chenghaoYang/dsh-skydrive) · [v0.1.0](https://github.com/chenghaoYang/dsh-skydrive/releases/tag/v0.1.0) · [Live computer control](../assets/demos/computer-use.mp4) · [English cover](social.en.png) · [中文封面](social.zh-CN.png)

Each cover shows the Chrome window at the end of the recorded run. The full [Desktop walkthrough](../docs/en/demo.md) includes the actual request, application approval and field readbacks.

## GitHub About

Control Mac apps by text or voice from DeepSeek Harness. Native DSH Computer Use with a configurable planner, decision model and speech recognizer.

在 DeepSeek Harness 里，用文字或语音操控 Mac 应用。原生接入 DSH 自动电脑操作，规划、决策和语音识别模型可分别配置。

## 中文短帖

周六下午，两个人，总预算 150 元。让大模型挑个活动，再帮我给朋友写一句邀请。

它排除了上午的写生和超出预算的咖啡课，选了 15 点的露台陶艺。两个人 136 元。活动、总价、邀请都填进了 Chrome，原备注没动。

这是我做的 DSH 原生插件 **DSH SkyDrive**。视频是一次完整实录，包含授权和等待，全长 25.5 秒。示例页只有 HTML 和 CSS，三次写入都由 DSH 自动电脑操作完成。

[实机演示](https://raw.githubusercontent.com/chenghaoYang/dsh-skydrive/main/assets/demos/computer-use.webp) · [MIT 开源项目](https://github.com/chenghaoYang/dsh-skydrive)

## V2EX / 掘金 / 知乎

**让大模型在 DSH 里操控 Chrome，25.5 秒帮我挑活动、算价格、写邀请**

我把自己 Freefall 分支里的 DSH 原生插件独立出来，做成了 **DSH SkyDrive**。这次录了一段从输入指令到检查草稿的完整演示。

页面上有三场虚构活动。松林写生很便宜，但在上午。手冲咖啡是下午场，两个人要 172 元。最后是露台陶艺，下午 3 点，两人 136 元。

我只说了预算、时段和希望填好的内容。授权访问 Chrome 后，大模型读取窗口，选出符合条件的场次，现场写了一句给小雨的邀请。决策模型逐项判断，DSH 负责填写，SkyDrive 再把三个值读回来核对。备注里的「记得带相机」还在。

我把示例页也放进了仓库。它只有 HTML 和 CSS，换个预算就可以自己试。在 SkyDrive 的「选项 → 配置模型」里能分别指定规划、决策和语音识别服务。电脑操作需要启用 DSH 的对应插件和系统权限，连按两次 Esc 可以停止。

[源码和安装](https://github.com/chenghaoYang/dsh-skydrive) · [录制说明与复现步骤](https://github.com/chenghaoYang/dsh-skydrive/blob/main/docs/zh-CN/demo.md) · [下载完整视频](https://github.com/chenghaoYang/dsh-skydrive/releases/download/v0.1.0/dsh-skydrive-computer-use.mp4)

## X

I gave two models a Saturday afternoon and a ¥150 budget for two. DSH SkyDrive picked pottery, calculated ¥136, wrote an invitation in Chrome and checked each field. One continuous 25.5-second take on macOS.

https://github.com/chenghaoYang/dsh-skydrive

## Reddit

**I built a native DeepSeek Harness plugin that controls Chrome and checks the results**

I asked SkyDrive to choose a Saturday afternoon activity for two on a ¥150 budget and write an invitation. It had to get the event times, locations and prices from the window.

The planner ruled out a morning event and a ¥172 option. It picked the 3 PM pottery class, worked out the ¥136 total and drafted a message. A separate model reviewed the edits. DSH Computer Use filled out the fields and SkyDrive checked the values. The original note stayed intact.

The clip shows both windows in sync, including the wait for permission. The page is plain HTML and CSS. You can change the budget or the time and try it with your own models.

[Code and recording](https://github.com/chenghaoYang/dsh-skydrive) · [Install ZIP](https://github.com/chenghaoYang/dsh-skydrive/releases/download/v0.1.0/dsh-skydrive-v0.1.0.zip)

## Hacker News

**Show HN – DSH SkyDrive, control Mac apps from DeepSeek Harness**

DSH SkyDrive grew out of my Freefall fork. The planner can use DSH or a compatible endpoint. A separate decision model can review actions and completion. The plugin performs edits through DSH Computer Use, then checks accessible field values.

The demo shows a language model operating Google Chrome on macOS. Three planning turns, four decision calls and three verified field writes. The static example page is included so you can try a different set of constraints.

[Source](https://github.com/chenghaoYang/dsh-skydrive) · [Recording notes](https://github.com/chenghaoYang/dsh-skydrive/blob/main/docs/en/demo.md)

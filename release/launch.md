# DSH SkyDrive · Launch kit

[GitHub](https://github.com/chenghaoYang/dsh-skydrive) · [v0.1.0](https://github.com/chenghaoYang/dsh-skydrive/releases/tag/v0.1.0) · [Computer Use video](../assets/demos/computer-use.mp4) · [English cover](social.en.png) · [中文封面](social.zh-CN.png)

The covers pair an actual CaseDesk screenshot with an editorial caption. The [Desktop gallery](../docs/en/demo.md) includes the consent prompt, readbacks and two more recordings.

## GitHub About

Control Mac apps by text or voice from DeepSeek Harness. Native DSH Computer Use with a configurable planner, decision model and speech recognizer.

在 DeepSeek Harness 里，用文字或语音操控 Mac 应用。原生接入 DSH 自动电脑操作，规划、决策和语音识别模型可分别配置。

## 中文短帖

「填好草稿，保留备注，先别发送。」

我做了个 DeepSeek Harness 原生插件 **DSH SkyDrive**。17 秒视频里能看到两个窗口。左边是 DSH 的授权卡和操作记录，右边的 Mac 应用依次填好收件人、主题、正文。原备注还在，发送次数是 0。

这次用本地脚本规划步骤，实际填写由 DSH 自动电脑操作完成。可以接自己的大模型、决策模型和语音识别服务。

[MIT 开源，下载 ZIP 即可安装](https://github.com/chenghaoYang/dsh-skydrive)

## V2EX / 掘金 / 知乎

**我把电脑操作做进了 DSH，试着让它填好一封草稿，停在发送之前**

我常常希望助手帮忙把信息填好，又想在发送前自己过一遍。于是我从自己的 Freefall 分支里把 DSH 插件独立出来，做成了 **DSH SkyDrive**。

在 DeepSeek Harness 里按 Ctrl + 空格，输入要操作的应用、窗口和任务。第一次访问其他应用前，要先启用 DSH 的「自动电脑操作」，再在 SkyDrive 里打开跨应用开关。看到授权卡时，核对一下应用名。

为了让结果看得清楚，我写了一个只有两个窗口的 Mac 测试应用 CaseDesk。数据都是虚构的，「发送」按钮只计数。演示中，规划步骤由本地脚本给出，DSH 真的把三个字段写进了应用。操作记录里每一项都有回读，备注保留，发送计数停在 0。

换成日常任务，可以沿用 DSH 的模型，或分别配置规划、决策和语音识别。只想找一个按钮，试试「指出插件」，看清楚以后再说「点它」。需要停止时，连按两次 Esc。

[项目与源码](https://github.com/chenghaoYang/dsh-skydrive) · [演示与安装包](https://github.com/chenghaoYang/dsh-skydrive/releases/tag/v0.1.0)

## X

I built DSH SkyDrive to control Mac apps from DeepSeek Harness. A scripted planner drives the demo. DSH Computer Use fills three fields and checks each one. Original note intact, zero sends. MIT.

https://github.com/chenghaoYang/dsh-skydrive

## Reddit

**I built a native DeepSeek Harness plugin that fills a Mac draft and leaves Send to me**

I wanted to see which fields an assistant had actually changed before I took over. I made a small Mac app with two windows, a note to preserve and a Send button that only increments a counter.

The clip shows the DSH permission prompt alongside that app. A local script supplied the plan. DSH Computer Use wrote the three fields, and SkyDrive checked the result of each write. The send count stayed at zero.

SkyDrive grew out of my Freefall fork. You can use DSH's planner or your own, choose a separate decision model and add speech recognition. There are also two recordings of local pointing and clicking in DSH.

[Code and demos](https://github.com/chenghaoYang/dsh-skydrive) · [Install ZIP](https://github.com/chenghaoYang/dsh-skydrive/releases/download/v0.1.0/dsh-skydrive-v0.1.0.zip)

## Hacker News

**Show HN – DSH SkyDrive, control Mac apps from DeepSeek Harness**

DSH SkyDrive is a native DSH plugin I split out of my Freefall fork. It routes desktop actions through DSH Computer Use and checks accessible field values after edits. Inside DSH, an exact label can be matched locally. Ambiguous matches can be numbered for the user to choose.

The repository includes a small native app for checking draft edits. The demo uses a scripted local planner so you can see what the computer-control layer does independently of inference quality. Planning, decisions and speech recognition have separate provider settings.

[Source and demos](https://github.com/chenghaoYang/dsh-skydrive)

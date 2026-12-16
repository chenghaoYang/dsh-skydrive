<p align="center">
  <img src="icon.svg" alt="" width="78" height="78">
</p>
<h1 align="center">DSH SkyDrive</h1>
<p align="center"><strong>Control Mac apps by text or voice from DeepSeek Harness.</strong></p>
<p align="center">
  English · <a href="README.zh-CN.md">简体中文</a> · <a href="#install">Install</a> · <a href="docs/en/models.md">Model setup</a> · <a href="docs/en/demo.md">Demos</a>
</p>

**“Find something for Saturday afternoon. We have ¥150 for two. Write Xiaoyu an invitation.”**

SkyDrive is a native DSH plugin. A language model reads the options in Chrome, works out the price for two and drafts the message. A separate decision model reviews the edits. **DSH Computer Use** fills the fields and SkyDrive checks the result.

[**Download v0.1.0**](https://github.com/chenghaoYang/dsh-skydrive/releases/download/v0.1.0/dsh-skydrive-v0.1.0.zip) · [**Watch the full take**](https://raw.githubusercontent.com/chenghaoYang/dsh-skydrive/main/assets/demos/computer-use.webp) · [Download 1080p MP4](https://github.com/chenghaoYang/dsh-skydrive/releases/download/v0.1.0/dsh-skydrive-computer-use.mp4) · [简体中文](README.zh-CN.md)

[![SkyDrive reads a Chrome window, picks Saturday pottery, calculates ¥136 for two and checks the invitation draft.](assets/demos/computer-use.webp)](https://raw.githubusercontent.com/chenghaoYang/dsh-skydrive/main/assets/demos/computer-use.webp)

**25.5 seconds, one continuous take at normal speed.** The two models made three planning turns and four decision calls. All three fields matched on readback. The [offline page](examples/weekend.html) contains only HTML and CSS. [Watch with the prompt and results](docs/en/demo.md#live-computer-control).

## Install

1. Download the [prebuilt plugin ZIP](https://github.com/chenghaoYang/dsh-skydrive/releases/download/v0.1.0/dsh-skydrive-v0.1.0.zip). Extract it somewhere permanent.
2. In DeepSeek Harness Desktop, open **Plugins → Add plugin**. Paste the absolute path to the extracted **`dsh-skydrive`** directory containing `package.json`. Choose **Install**, then **Enable now**.
3. Click the arrow at the bottom of the sidebar or press **Ctrl + Space**. On macOS, use the arrow if your input source shortcut takes precedence.

You can also install a checkout by pointing DSH at the repository root. The plugin ships with compiled Host and Client bundles. You don't need Python, a separate server or a build step.

Already using the Freefall DSH plugin? The two plugins share the same keyboard shortcuts. Enable one at a time in a given profile.

## Control a Mac app

1. In DSH Desktop, enable **Computer Use**. Grant the macOS permissions requested by DSH.
2. Open SkyDrive and choose **Options → Configure → Planner**. Use a working DSH model or configure your own. Turn on **Allow other apps via DSH Computer Use** and select **Save changes**.
3. Keep **Show clicks** selected and auto-confirm off. Name the app, window and task. Verify the app on the consent card before allowing access.

For a first run, open a blank TextEdit document and try this with your planner.

> In TextEdit, type “Hello from SkyDrive” in the blank document. Leave it open. Do not save it.

Review the document yourself. **Esc twice** stops a run and leaves completed actions in place. To edit and resume, pause first. App support and the chosen planner affect what SkyDrive can do.

## Point and click inside DSH

![SkyDrive marks Plugins and Automation tasks, opens the second item and highlights New automation task.](assets/demos/skydrive.en.webp)

[Watch the English recording](assets/demos/skydrive.en.mp4) · [View the screenshots](docs/en/demo.md#from-a-question-to-an-action)

Keep the sidebar open and **Show clicks** selected. Submit each line separately.

| Type in the SkyDrive pill | What to look for |
| --- | --- |
| `Point to “Plugins” and “Automation tasks”` | Two numbered outlines. You stay on the current page. |
| `Click 2` | The task list opens. SkyDrive waits for the page to respond. |
| `Point to New automation task` | A ring around the button on an empty list. Nothing is created. |
| `Clear marks` | The highlights disappear locally. |

The names must be visible in the current UI language. In other workspaces the list may already contain tasks. Try `Point to Plugins` instead.

Exact visible names work locally. **Esc** hides the focused pill. Manual input interrupts visible driving.

## Choose your models

Open **Options → Configure** in the pill. Each role has its own service, model ID and optional key variable. Only set up the roles you need.

| Role | Out of the box | Other choices |
| --- | --- | --- |
| Planner | Follow DSH | Pin a DSH provider and model, or use OpenAI-compatible Chat Completions or Anthropic Messages |
| Decision | Local rules | OpenAI-compatible Chat Completions or SystemOne for risk, semantic matching and completion checks |
| Speech input | Off | DSH speech recognition, OpenAI-compatible Audio Transcriptions or browser recognition |

[Model setup and local endpoint examples](docs/en/models.md) · [View the settings screen](assets/screenshots/models.en.png)

## Privacy and permissions

- **Plan only** simulates changes but may still read context and call models. Keep auto-confirm off for sensitive tasks.
- Direct APIs can receive task text and observations. Each external window screenshot requires separate approval and an image-capable **DSH** planner. Direct APIs do not receive window images.
- Desktop was tested on macOS with DSH `0.3.0-rc.1`. DSH Web was checked separately with CLI `0.2.2-rc.5`. Page actions need a connected client. Other apps require a computer-use provider.

[Privacy and permissions](SECURITY.md) · [Build and test](CONTRIBUTING.md) · [Release notes](CHANGELOG.md)

## Origin

DSH SkyDrive brings Skydive-style guidance and desktop control to DeepSeek Harness. It is an independent community plugin derived from [Freefall](https://github.com/walidboulanouar/freefall). It started from the native DSH plugin in the maintainer's Freefall fork at version 0.5.1. SkyDrive has its own release history. It is unaffiliated with DeepSeek, OpenAI and Microsoft.

[MIT license](LICENSE) · [Attribution](NOTICE)

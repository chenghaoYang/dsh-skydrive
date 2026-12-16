# Desktop demonstrations

[Home](../../README.md) · [简体中文](../zh-CN/demo.md) · [Model setup](models.md)

## Live computer control

[Watch the full 25.5-second take](https://raw.githubusercontent.com/chenghaoYang/dsh-skydrive/main/assets/demos/computer-use.webp) · [Download 1080p MP4](https://github.com/chenghaoYang/dsh-skydrive/releases/download/v0.1.0/dsh-skydrive-computer-use.mp4) · [简体中文](../zh-CN/demo.md)

[![Continuous DSH Desktop and Chrome capture](../../assets/demos/computer-use.webp)](https://raw.githubusercontent.com/chenghaoYang/dsh-skydrive/main/assets/demos/computer-use.webp)

We installed the published v0.1.0 ZIP in DeepSeek Harness Desktop on macOS and opened a [static example page](../../examples/weekend.html) in an isolated Google Chrome window. The request was typed in Chinese. Here is the English translation, with the temporary process number omitted.

> Use only computer controls. In Chrome's Weekend invitation window, choose an activity for Saturday afternoon within ¥150 for two. Fill in the activity, the total for two and a one-sentence invitation to Xiaoyu with the time and place. Keep the note. Do not submit.

The instruction contained no activity names, ticket prices, locations, field numbers or prewritten invitation. The planner used the window's accessibility tree. The three options explain its choice.

| Activity | Saturday | Cost for two | Outcome |
| --- | --- | --- | --- |
| Sketching in the pines | 09:30 | ¥96 | Morning |
| Terrace pottery | 15:00 | ¥136 | Fits the time and budget |
| Coffee brewing | 14:00 | ¥172 | Over budget |

| Before the request | After the edits |
| --- | --- |
| ![Three empty fields and an existing note](../../assets/screenshots/weekend-before.png) | ![Terrace pottery, 136 and an invitation mentioning Riverside Studio](../../assets/screenshots/weekend-after.png) |

The planner read Chrome, chose the activity and produced the field values. A separate decision model reviewed each edit and the final result. The run recorded **3 planning turns, 4 decision calls, 0 decision errors and 3 matching field readbacks**. The note still says “Remember the camera.” Nothing was submitted.

| Access prompt | Final answer in SkyDrive |
| --- | --- |
| ![Permission request for Google Chrome](../../assets/screenshots/chrome-consent.png) | ![SkyDrive explains its choice](../../assets/screenshots/chrome-result.png) |

![Native SkyDrive record of Chrome access and three verified writes](../../assets/screenshots/chrome-readback.png)

### How we recorded it

The video synchronizes two application surfaces from the same run. It includes the original wait for approval at normal speed. Bilingual captions and counters are overlaid outside the windows using the run's timestamps. The operator submitted the instruction in SkyDrive and approved the test browser. The models chose the actions and values during the run. Only DSH Computer Use interacted with the fields. The page contains no JavaScript, autofill routine, external resources or submission endpoint.

SkyDrive used its own configured planner and decision service. The empty model selector in the main chat belongs to DSH chat. This run used accessible text and controls, with no screen images sent to either model. Provider settings and credentials stay out of the recording. The timings describe this particular run.

### Try it yourself

1. Install the [plugin](https://github.com/chenghaoYang/dsh-skydrive/releases/download/v0.1.0/dsh-skydrive-v0.1.0.zip). Enable DSH Computer Use in Desktop and [choose your models](models.md). Under **Options → Configure → Planner**, turn on **Allow other apps via DSH Computer Use**. Keep auto-confirm off.
2. Download [weekend.html](https://raw.githubusercontent.com/chenghaoYang/dsh-skydrive/main/examples/weekend.html) and open the file in Chrome. Keep only the example window in a clean test profile.
3. Give SkyDrive the request above. The Chinese window title is **周末邀约**. The recording included the test browser's process ID to distinguish profiles. Use the name and window title on your own machine. Confirm the target before granting access.
4. Check the fields, the note and **Options → Recent**. Try a different budget or time of day on a fresh copy. Wording and actions may vary with your models.

## From a question to an action

[English video](../../assets/demos/skydrive.en.mp4) · [Chinese video](../../assets/demos/skydrive.zh-CN.mp4)

| First launch | Installed plugin |
| --- | --- |
| ![First-run prompts in the SkyDrive welcome panel](../../assets/screenshots/welcome.en.png) | ![Installed plugin details and switch](../../assets/screenshots/plugin.en.png) |

Start on **New Session**, with the sidebar expanded and **Show clicks** selected. Use an empty profile for the empty-state example.

1. Enter `Point to “Plugins” and “Automation tasks”`. Both labels are visible. The two outlines appear without opening another page.
2. Enter `Click 2`. The Automation tasks page appears with **No active automation tasks**.
3. Enter `Point to New automation task`. The pointer lands on the button. No creation dialog opens.
4. Enter `Clear marks` to remove the highlight.

| Two controls, numbered | One target, highlighted |
| --- | --- |
| ![Numbered controls in the sidebar](../../assets/screenshots/guide.en.png) | ![Pointer on New automation task on the empty list](../../assets/screenshots/point.en.png) |

This sequence uses exact control labels and local rules. It demonstrates page interaction without measuring model speed or quality.

## What was tested

| Surface | v0.1.0 result |
| --- | --- |
| DSH Desktop 0.3.0-rc.1 | Local installation, enable and reload, English and Chinese UI, pointing, numbered click, readback, double Esc, saving three model choices and editing a Chrome form with two live model services |
| Model connections | Loopback fixtures verified streaming, routing, independent credentials and decision responses. Generated WAV data exercised the speech path. |
| SDK tests | Desktop and CLI each ran 343 tests, with zero failures and zero skips |
| DSH Web via CLI 0.2.2-rc.5 | A disposable profile exercised model settings, native services, plugin lifecycle and page command receipts with a fixture renderer |
| Chrome and image routing | 20 standalone DOM checks. A synthetic image confirmed route binding and withholding after a model change. |

The live run demonstrates one task. It does not measure general model quality, microphone accuracy or support for other operating systems.

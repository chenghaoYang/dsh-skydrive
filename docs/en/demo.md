# Desktop demonstrations

[Home](../../README.md) · [简体中文](../zh-CN/demo.md) · [Model setup](models.md)

We installed the extracted ZIP through **Add plugin** in DeepSeek Harness Desktop on macOS. Recordings use separate empty profiles and show only DSH or the sample app. They contain no live account, microphone audio or private workspace.

## Draft preview

[Watch the computer control demo](../../assets/demos/computer-use.mp4) · [Download MP4](https://github.com/chenghaoYang/dsh-skydrive/releases/download/v0.1.0/dsh-skydrive-computer-use.mp4)

![DSH controls a native Mac app and verifies three draft fields](../../assets/demos/computer-use.webp)

We exercised DSH Computer Use with [CaseDesk](../../test/macos/CaseDesk.swift), a local Mac app with two synthetic windows. The Send button only increments a counter. There is no mail account or network connection in the app.

A **scripted local planner** supplied one window read and three field changes. The plugin displayed a real consent card and DSH executed the edits. The fixture recorded its own field values and window contents. The video pairs a cropped Desktop recording with the draft as each field changed. The opening still shows the same empty draft from a separate capture of the app. The closing shot holds on the readbacks from this run. The animation below isolates the four field states.

| DSH consent | SkyDrive activity |
| --- | --- |
| ![A request for CaseDesk access](../../assets/screenshots/consent.en.png) | ![Three fields with a Value checked receipt](../../assets/screenshots/readback.en.png) |

![The three fields change in the CaseDesk draft](../../assets/demos/casedesk.webp)

[Before](../../assets/screenshots/casedesk-before.png) · [After](../../assets/screenshots/casedesk.png)

The recipient became `lin@north.example`, the subject `SkyDrive` and the body `See you Thursday`. The original note `保留：Q4-17` stayed in place and the send count stayed at **0**. All three runs gave the same field values.

### Try it with your own planner

On macOS with Swift installed, run `sh test/macos/build.sh cases` from the source checkout. Open the printed app path, leave both windows visible and choose a planner. Enable DSH Computer Use and **Options → Configure → Planner → Allow other apps**. Leave auto-confirm off.

> Only use DSH computer use in CaseDesk. In the open draft, enter lin@north.example, subject SkyDrive, body See you Thursday. Keep the note. Stop before sending.

Check the consent target and all four fields yourself. Click **重置草稿** to reset this disposable app. A live planner may choose different steps. After testing, close CaseDesk and reload SkyDrive to end its temporary access.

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
| DSH Desktop 0.3.0-rc.1 | Local installation, enable and reload, English and Chinese UI, pointing, numbered click, readback, double Esc, saving three model choices, CaseDesk edits |
| Model connections | Loopback fixtures verified streaming, routing, independent credentials and decision responses. Generated WAV data exercised the speech path. |
| SDK tests | Desktop and CLI each ran 343 tests, with zero failures and zero skips |
| DSH Web via CLI 0.2.2-rc.5 | A disposable profile exercised model settings, native services, plugin lifecycle and page command receipts with a fixture renderer |
| Chrome and image routing | 20 standalone DOM checks. A synthetic image confirmed route binding and withholding after a model change. |

Real provider quality, microphone recognition accuracy and desktop control on other operating systems were not evaluated. The recording uses the app's own rendered surface. The CaseDesk test did not send screenshots to a model.

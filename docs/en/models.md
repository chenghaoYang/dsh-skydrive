# Choosing models

[Home](../../README.md) · [简体中文](../zh-CN/models.md)

You can run the [point-and-click demo](demo.md) on a fresh Desktop profile before adding any model. For open-ended tasks, begin with the planner you already use in DSH. Decision and speech services are optional.

Open the SkyDrive pill with **Ctrl + Space**. Select **Options → Configure**. Each tab keeps its own values while you switch tabs. **Save changes** applies the selection through DSH Settings. Reopen Options to check the active selection. Finish or stop the current task before editing providers.

![The Decision tab in DSH Desktop, with an illustrative local endpoint](../../assets/screenshots/models.en.png)

## Three ways to start

| Goal | Planner | Decision | Speech input |
| --- | --- | --- | --- |
| Try the plugin | DSH, leave both IDs blank | Local rules | Off |
| Keep your DSH planner, add speech | DSH | Local rules | DSH, with a recognizer ready in DSH |
| Use separate servers | OpenAI or Anthropic | OpenAI or SystemOne | OpenAI Audio Transcriptions |

### Planner

**DSH** follows the DSH default. To pin an existing route, enter both the DSH provider ID and the DSH model ID. Both IDs refer to the DSH catalog. DSH handles credentials and supported reasoning settings. Only this integration can receive approved external window images, and only if the chosen DSH model advertises image input.

**OpenAI · Chat Completions** and **Anthropic · Messages** take a URL, the model ID served there and an optional key variable. Use a model that can follow instructions and emit newline-delimited JSON actions. Direct planners receive text, including relevant results and accessible control information. They do not receive window images.

### Decision

**Local rules** handle ordinary risk decisions without a server. They are not a second language model. A separate decision service can also map a synonym to a visible control, judge voice intent, assess action risk and compare completion claims with observations.

**OpenAI** uses a non-streaming chat request. SkyDrive supplies a JSON answer format for the questions in that turn. **SystemOne** uses its native batched questions. If a selected service returns an unusable risk answer, a mutating step asks for confirmation unless auto-confirm was explicitly enabled. A missing result is never evidence that a change succeeded. Keep auto-confirm off while testing.

### Speech input

- **Off** hides the mic. **DSH** uses the recognizer selected in DSH's voice settings.
- **OpenAI** sends a WAV file to an Audio Transcriptions-compatible service. A local transcription server can use the same protocol.
- **Browser** uses Web Speech only if you choose it and the browser supports it. It may use a cloud service.

Click the mic when ready. Speak for up to 30 seconds at a time. For **Keep listening**, address the assistant by name, for example “SkyDrive, point to Plugins”. Switching providers stops capture. This feature transcribes speech into instructions. It does not provide voice synthesis.

## Direct endpoints

These are examples for servers you run or already have access to. SkyDrive does not install or start inference servers. Replace the example model IDs with exact names served by your endpoints.

| Role and protocol | Example base URL | Example model ID | Request path |
| --- | --- | --- | --- |
| Planner · OpenAI | `http://localhost:8000/v1` | `local-planner` | `/v1/chat/completions` |
| Planner · Anthropic | `https://models.example/v1` | `messages-planner` | `/v1/messages` |
| Decision · OpenAI | `http://localhost:8001/v1` | `local-decider` | `/v1/chat/completions` |
| Decision · SystemOne | `http://localhost:8001/v1` | `decision-model` | `/v1/systemone` |
| Speech · OpenAI | `http://localhost:8002/v1` | `whisper-1` | `/v1/audio/transcriptions` |

A bare origin adds `/v1`. A path is kept as the API root. The complete endpoint also works. Do not put credentials, query strings or fragments in these URLs. Use HTTPS for a remote service. On DSH Web, localhost refers to the Host machine.

| Interface | What your service must accept and return |
| --- | --- |
| Chat planner | `stream: true`, system and user messages, SSE `choices[0].delta.content`, then `finish_reason: "stop"` |
| Messages planner | Streaming Messages with `system`, `messages` and `max_tokens`. Text deltas and a completed turn are required. |
| Chat decision | `stream: false`, one JSON object in `choices[0].message.content`, with `answers` keyed by question ID |
| SystemOne | JSON `model`, `state`, `questions`, returning `answers` for score, choice or yes-probability questions |
| Transcription | Multipart `file` and `model`. File is mono, 16 kHz, 16-bit PCM WAV. Return JSON such as `{"text":"Point to Plugins"}`. |

## DSH Web

For Web, add the extracted folder to a separate profile from a shell on the DSH Host. Run these commands from the plugin root. Keep the session URL private.

```sh
dsh plugin --profile web add "link:$PWD" --offline
dsh --profile web --host 127.0.0.1 --port 7080 --no-open
```

Open the URL printed by DSH. Leave the page connected for UI actions. The model form writes to the active profile. If an administrator sets SkyDrive's configuration with a command-line `--patch` or home-level override, DSH can reject edits from the form. Set the models in the owning configuration, or use a profile without that override. Never edit an active profile's patch file during a session.

## Keys and troubleshooting

For a keyless local server leave the key field empty. For an authenticated service, provide **only the name** of a variable already available to the DSH Host, such as `SKYDRIVE_PLANNER_API_KEY`, `SKYDRIVE_DECIDER_API_KEY` or `SKYDRIVE_AUDIO_API_KEY`. Names shown as placeholders are examples. SkyDrive never searches your project for a `.env` file. Chat, SystemOne and transcription use bearer authentication. Messages uses `x-api-key`.

If you set a variable in a terminal after Desktop started, its running Host will not inherit that change. Fully quit and relaunch from the configured environment. Do not paste secrets into chat or a settings field. For a rejected request, stop and check access with the service owner.

An entry in Options identifies the chosen model. It does not prove connectivity. Test with a harmless task such as “List my available DSH models. Do not change anything.” Check **Recent** for the actual steps. An exact point command usually bypasses the planner and cannot confirm model connectivity.

[Permissions and data](../../SECURITY.md)

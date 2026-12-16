# DSH SkyDrive

Use text or voice in DeepSeek Harness to control Mac apps. For example, ask SkyDrive to fill in a draft, leave your notes untouched and stop before sending.

## Control a Mac app

1. Enable **DSH Computer Use** in Desktop and grant the macOS permissions it requests.
2. Open SkyDrive from the sidebar arrow or press **Ctrl + Space**. In **Options → Configure → Planner**, choose a working planner. Turn on **Allow other apps via DSH Computer Use** and select **Save changes**.
3. Open a disposable draft in your target app. Name the app, window and fields in your instruction. Check the requested app before approving access.
4. Review the result in the target window. Press **Esc twice** to stop. Stopping leaves completed edits in place.

## Try it here

Open the arrow in the sidebar footer or press **Ctrl + Space**. Pick **Show clicks** from Options and keep the sidebar visible.

1. Type **Point to Plugins**. The ring stays on this page.
2. Try **Point to “Plugins” and “Automation tasks”**. Check the two numbers.
3. Type **click 2**. The task list opens. No task is created.

Use the labels in your current interface language. Exact visible names can work without a model. The planner handles longer requests. A page action waits for the page to respond. A missing result can be marked unverified.

## Choose your models

Open **Options → Configure** in the pill. Choose a role, then select **Save changes**. The Planner tab also has the switch for other apps.

- **Planner** uses DSH by default. Set both DSH IDs to pin another configured model. For a direct API, select `openai` (Chat Completions) or `anthropic` (Messages).
- **Decision** uses local rules by default. For semantic matching, risk and completion checks, choose `openai` or `systemone`. An unavailable decision service asks for confirmation on changes unless you explicitly enabled auto-confirm.
- **Speech** starts off. Enable voice input, then use the DSH recognizer, an `openai` Audio Transcriptions service, or explicit browser recognition. Click the mic to start. Keep each utterance under 30 seconds.

Direct models have separate URL, model ID and key variable fields. Use a base URL ending in `/v1` or the full endpoint. Enter the **environment variable name** available to the DSH Host, never the key. Leave the variable field empty for an unauthenticated local service.

## Stay in control

**Esc** hides the pill. **Esc twice** stops the run. Stop does not undo previous steps. Manual input interrupts visible driving. Pause before making an edit if you want to resume. Plan only can still read context and call models.

Leave auto-confirm off. Review each request before approving it. Computer access starts off and also requires DSH Computer Use and its macOS permissions. Each external window image requires separate consent and goes only to the approved image-capable DSH planner. Direct endpoints receive no such images.

Independent community project derived from Freefall. MIT license.

# Browser layout checks and interaction recordings

[English](BROWSER-ACCEPTANCE.md) | [简体中文](BROWSER-ACCEPTANCE.zh-CN.md)

Use the bundled browser in a local conversation or with `/browser`. Inspect `interaction_capabilities` and `mcp_tools` first. Invoke available tools through approved `mcp_call` requests. Tool allowlists, domain restrictions and conversation permissions still apply. Conversations linked to an external chat cannot create these attachments because chat bridges may forward attachments automatically.

## Layout checks

Example request

> Check this page at phone, tablet and desktop widths. Verify that the main heading is visible and that the submit button fits entirely in the viewport. Save the report without screenshots or recording. List each failed viewport and check. Do not submit the form.

Inspect `browser_tabs`, use `browser_select_tab` if necessary, and pass the selected tab's actual ID to `browser_acceptance`. Example arguments

```json
{
  "tabId": "1",
  "sizes": [
    { "width": 360, "height": 800 },
    { "width": 768, "height": 1024 },
    { "width": 1440, "height": 900 }
  ],
  "checks": [
    { "selector": "main h1", "state": "visible" },
    { "selector": "button[type=submit]", "state": "inViewport" }
  ],
  "maxOverflowPx": 1,
  "settleMs": 250,
  "screenshots": false
}
```

- The test resizes the current document and attempts to restore its original viewport without navigating or replaying input. A site's own resize handlers can change page state. Use `browser_viewport` to resize a single tab and read both sizes.
- Use at most six viewports and twelve unique CSS checks. An absent element satisfies `hidden`. Multiple matches fail a check. `inViewport` tests visibility and bounding box containment. Verify occlusion, contrast, touch interactions and business outcomes separately. Without element checks the default assertion covers page-level horizontal overflow.
- `browser_diagnostics` counts script exceptions, console errors and warnings, failed requests, HTTP 4xx and 5xx responses since navigation. These counts are informational. It omits message text, URLs, bodies and authentication headers.
- A completed check produces an offline HTML attachment for the current turn. Failed cases remain in the report and fail the tool receipt. Including screenshots requires `screenshots: true` and human confirmation. Thumbnails are downscaled as needed to keep the report within the workbench's 256 KiB preview limit.

## Record selected interactions

1. Request `browser_record_start` with the selected `tabId` on a non-sensitive test page. Optional CSS masks such as `[".profile", "#balance"]` can cover additional regions. After approval the tool returns a `recordingId`.
2. Attach this ID to each `browser_click`, `browser_scroll`, `browser_select`, `browser_press` or `browser_wait` to record. Each tagged operation requires confirmation. There is no sampling while idle or awaiting approval. Fill and upload operations do not accept the recording ID.
3. Confirm `browser_record_finish` with this ID to save a silent WebM attachment for the current turn. Alternatively use `browser_record_discard` without exporting. The summary reports sample indices and incomplete segments. Playback uses sampled frames and omits pauses.

Only the same tab, document and dimensions qualify. Navigation stops further capture. Unexported recordings expire after five minutes and hold at most 32 frames or 8 MiB in memory. An isolated offline context encodes at most 6 MiB of video. Closing the tab or resetting the browser discards the recording. If encoding fails, inspect existing results without replaying actions to replace missing footage.

Common login and payment routes and visible password, one-time code and payment controls block capture. Default masks cover form controls, embedded frames, editable regions and elements marked with `data-private` or `data-sensitive`. They cannot detect every secret in text, images or canvases. Avoid authentication, payments, private conversations and credential pages. Attachments follow the conversation's access policy. Model-facing results contain summaries, file references and digests. Pixels are excluded from these tool results.

## Unattended and team runs

Prefer layout checks without screenshots and diagnostics under normal approval rules. The Swarm lead gathers assertions from teammates and checks them through its own approved browser. Team members do not share browser sessions, credentials or recording IDs. After interruption, inspect existing attachments and receipts before further work. Failed assertions and missing video never authorize repeating input.

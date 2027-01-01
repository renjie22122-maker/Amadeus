Amadeus Mobile 0.3.4-preview · Android 11+

手机阅读
正文会区分标题、引用、列表、代码与表格。表格可左右滑动，点击「阅读全文」进入离线排版页。连接电脑时，超过 4096 个字符的消息只显示预览，点击「从电脑读取全文」后才分段读取这条消息。切换会话、切换配对或离开应用会取消读取。超长记录可到任务进度中分段查看历史。

安装和保留旧版数据
先安装文件名中含 update 的安装包。它沿用 io.amadeus.mobile，需要与手机上的旧版签名兼容。若手机提示无法安装，请保留原应用，不要清除数据。文件名中含 parallel 的共存包会安装「Amadeus 共存版」，使用独立的 io.amadeus.mobile.parallel。两者的聊天、密钥、配对和无障碍授权相互独立。以后更新请沿用同一分支、同一签名。

Windows 本地打包
用 PowerShell 7.3+ 运行 mobile/Build-Preview.ps1，指定 Android SDK、JDK 17 和已有的本机 Android 调试签名。可通过 -PreviousApk 指定已知旧版 APK 核对证书。输出在 release，供个人测试。请妥善保留签名文件，勿把签名文件放到仓库。其他电脑和 CI 生成的临时调试签名可能不同。

手机直连
1. 首次打开选择「配置直连模型」，填写兼容 Chat Completions 的 HTTPS 服务地址、模型名称和密钥。选择支持工具调用的模型，勾选「允许聊天请求工具」。手机需要连接模型服务，电脑可以关机。
2. 在普通对话中可以打开「手机助手」或切换成「仅聊天」。助手能做计划、整理本机笔记与待办、创建提醒等。请查看授权内容及工具回执。按停止按钮可以终止后续步骤，已经产生的效果会保留。
3. 要操作其他应用，在输入框写任务，例如“打开时钟，切到秒表，核对是否归零，不要开始计时”。点「操作手机」，根据系统提示亲自启用无障碍服务，再次点「操作手机」，选择时钟并确认。仅在自己的设备上使用。若系统不允许，请使用其他本机工具。
4. 本轮只授权一个应用，最长五分钟。手机会把可访问的控件、坐标和可见文字传给你配置的模型。屏幕可能含私人信息，避免在敏感页面使用。手机不采集屏幕截图。模型的回复、任务计划及操作状态会保存在本机，模型服务商可能保留收到的数据。请按需关闭无障碍服务。
5. 点击、列表滚动、输入和返回需要在悬浮条逐步确认。核对时页面变化会使旧请求失效。按「停止任务」可接管。密码、验证码、登录、付款、发送、删除等操作自行完成。敏感页面识别有局限，请仔细核对。仅支持提供可访问控件的应用，游戏画布、部分网页和系统受保护页面可能不可用。
6. 直连执行有轮次、重复请求和超时限制。长文本遇到明确长度截断，最多再续写四次，续写禁用工具。系统终止进程后，不会自动重放操作。手机直连执行和电脑长期值守分别运行。

连接电脑
电脑端输入 /rc 打开「常驻助手」，在「配对手机」启动设备连接入口。仅将这个入口转发给可信的私网 HTTPS 服务。手机切换至「连接电脑」，进入「设备与连接」，先用「测试网关地址」检查 HTTPS 和服务响应。测试无需配对码，也不会使用已有凭证。确认域名正确后再在电脑端生成一次性配对码，5 分钟内使用。请勿转发 8810 管理页面。
切换到「连接电脑」后，在「设备与连接」完成配对。在电脑会话里可查看任务、处理审批和发送附件。使用电脑上的项目、模型和长期任务时电脑须保持在线。手机直连的屏幕任务不能与电脑常驻控制会话同时开启。切换设备后，草稿和待发送项按电脑和配对凭据区分。旧版无法确认归属的记录不会自动转交或重发。

The phone can connect directly to a model over HTTPS or act as a paired companion. The following desktop instructions apply to paired mode. Closing the desktop window keeps the backend running. Quit stops it.

Desktop setup
1. Build the normal project (pnpm build). Use the desktop app, or run mobile/Start-Preview.ps1 for a separate preview on http://127.0.0.1:8820 with independent data. The preview copies existing local model settings once; it does not copy conversations.
2. Open Personal agent, choose a primary conversation and give the agent a name. The conversation's existing permission policy still applies.
3. Add a goal with completion criteria, cadence, launch limit and deadline. You can pause, resume or explicitly wake it. A model report can mark it complete; that is not independent verification. Interrupted/uncertain effects require review, never automatic replay. Existing task scheduling handles restart recovery.
4. View > Floating personal agent toggles the desktop companion window. It shows live goal state and reopens the primary UI.

Private remote access with Tailscale
Install Tailscale on the computer and phone, and sign into the same private network. Start the separate device gateway in Personal agent. It listens ONLY on loopback and remembers its port after restart.
Forward the displayed gateway address using:
  tailscale serve --bg --https=8443 http://127.0.0.1:8821
Replace 8821 with the actual displayed port. Enable HTTPS in the Tailscale admin page if prompted. The phone endpoint is https://YOUR-COMPUTER.YOUR-TAILNET.ts.net:8443 . This is reachable away from home while Tailscale is connected; it is NOT an unauthenticated public website. Never forward the local management UI port (8810/8820). No Funnel configuration is needed.
The client also supports other trusted HTTPS reverse proxies. No insecure certificates, cleartext connections, redirects carrying credentials, or browser-cookie authentication are accepted. Keep the terminating proxy on the same computer. Device credentials are scoped and revocable.

Phone setup
Build Android with JDK 17, Android SDK 36 and Gradle 8.13:
  gradle -p mobile/android :app:assembleDebug :app:lintDebug
The GitHub Android companion workflow publishes a downloadable preview APK artifact. Debug builds use a development signature and are intended for testing; preserve a production signing key before distributing release updates.
Install the APK on your own phone. In Device connection and permissions, enter the HTTPS origin and the one-use, five-minute code generated on the computer. Start the visible connection session. Notifications can report new replies; closing the app screen does not stop that explicitly started session. Stop in the app or notification. Android may suspend/kill services; this is not an unrestricted background-execution promise.

Capabilities and boundaries
- Chat, task status, goal creation/pause/resume/wake, stop current computer run, and optional approval responses all share the primary identity.
- Computer operation uses the existing agent tools and configured computer/browser adapters. This is not an independent remote desktop video-streaming product. Configure computer-use MCP for screen-level PC actions.
- Alarm, timer and calendar requests open the system application after phone confirmation. A handoff is not proof an alarm/event was saved.
- Amadeus maintains its own todo list and virtual photo collections. Samsung Reminder's private database is not accessed.
- Granted photo access enables metadata listing, bounded image previews for model analysis, and virtual collections. Original photos are not moved or deleted. Limited photo selection is respected.
- SMS, call history and contacts are read only if Android and the installer grant the respective permission. Restricted permissions may remain unavailable on Samsung/Play-distributed installs. There is no bypass, automatic SMS sending or deletion.
- A user-selected document folder supports listing and locally confirmed renaming. Use it for existing call recordings or exported files. No arbitrary filesystem access is exposed.
- Microphone recording starts only from a visible user action, with a persistent recording notification and stop control. It is not system call recording. Recordings are app-owned; upload a selected recording/file (up to 6 MB) for agent analysis. Transcription requires an appropriate configured audio/model tool.
- Email sorting uses a separately authorized email MCP/provider on the computer, or user-selected exported email files. The app does not read another email app's private data or contain mailbox credentials.
- Screen read/tap/swipe/back/home requires explicitly enabled Android accessibility AND a running user-started session. The locked screen is not controlled. Text nodes marked as passwords are omitted. All actions remain subject to agent approval.
- Pairing tokens are hashed on the computer and encrypted with Android Keystore on the phone. Revoking a device stops new requests; already executing operations cannot always be recalled.
- Phone actions are delivered at most once. Check the computer when a response is lost.
- Paired chat accepts up to 10,000 UTF-16 units and four attachments per message. A rejected message stays editable. Pending requests are stored separately by pairing and conversation.
- If delivery is uncertain, tap the notice above the composer to check the computer's receipt. A missing receipt lets you retry the original payload with its original request ID. For an uncertain or legacy request, inspect the task on the computer before dismissing the notice. Dismissal keeps your current draft and does not stop the task.

Extension points
server/services/personal-agent.ts: identity, goals, pairing and idempotent remote messages.
server/http/personal-agent.ts: separate scoped gateway, no arbitrary admin proxy.
server/services/device-commands.ts: durable one-claim action queue.
server/tools/device-tools.ts: model-visible discovery/action/result interface.
mobile/android/.../PhoneActions.java: advertise only currently permitted native capabilities and dispatch implementations. Add new adapters here without changing the generic queue protocol.

References
https://tailscale.com/docs/reference/tailscale-cli/serve
https://developer.android.com/reference/android/provider/AlarmClock
https://developer.android.com/reference/android/accessibilityservice/AccessibilityService
https://developer.android.com/training/data-storage/shared/media


Android 0.2.1 preview: chat-first interface
Ordinary and project conversations, history search, model selection, rename/pin, streaming replies, staged file/photo attachments, system speech input, text-to-speech, copy/share, and a separate tools/settings screen. Install over the locally signed previous preview to retain pairing.
The optional workspace device grant enables local workspace conversations and memory management; external-channel-only conversations remain excluded. Ordinary chats use shared user memory; projects use their own scope. The memory screen can enable/disable, create, edit and forget memories through the existing server memory APIs. Model changes use the normal conversation settings endpoint so memory policy remains consistent.
Speech input and read-aloud depend on installed Android services. Search, research and image-generation entries compose requests for configured agent tools/providers; they do not provide proprietary Gemini/ChatGPT services or real-time voice/video by themselves.


Android 0.2.2 preview
Chat updates reuse unchanged message views; partial replies update only their own text. State polling runs independently of interactive network operations, with slower idle polling. The history drawer opens immediately from its cached index and refreshes in the background.
Device switcher remembers separately encrypted paired computer credentials. Conversation histories belong to the selected host, not a merged global database. Each computer must be paired independently. Command receipts are namespaced by host; switching computers stops the old phone foreground session.
Phone-independent mode uses a user-configured HTTPS OpenAI-compatible chat/completions endpoint. It stores chats, project briefs, notebooks and reusable assistant text in application-private storage. Model keys are encrypted with Android Keystore. Changing the endpoint without supplying a key clears the previous key. No desktop credentials are copied automatically. Network/provider charges still apply. This is not an offline on-device model or a phone compiler. Phone projects currently organize conversations and project context.
Independent mode offers confirmed local alarm, timer, calendar, todo and recordings-list function calls when the model supports tool calls. A system application handoff is reported as unverified, and interrupted actions are not automatically replayed. The local model request is foreground-scoped; unattended independent goal scheduling is not implemented. Local saved preferences are manually edited and shared between independent chats, separate from desktop memory.
Remote reasoning choices come from the configured model's declared efforts. Unsupported choices are rejected. Web search preference is stored per conversation and blocks the built-in web_search tool when disabled; it is not an OS firewall or a disconnection of the model API. Independent mode does not currently have a search provider.
Native fenced code cards support copy, with isolated static HTML preview. Full document view renders LaTeX with bundled KaTeX offline; no privileged bridge or remote subresources are exposed to generated HTML. KaTeX assets retain their upstream license. Images/video generation still require configured providers; no proprietary Gemini or ChatGPT services are bundled.
Settings are grouped into device connections, persistent assistant, permissions, files/photos, audio recording, services, goals/approvals and phone tools. Android system permissions and overlay access must be granted by the user. Desktop can attach to an existing local Amadeus service using AMADEUS_BACKEND_URL; closing that desktop does not stop the independently owned service. AMADEUS_SHOW_DOT=1 opens the persistent dot window.


Android 0.2.3 preview: independent agent and interaction improvements
- Provider presets (DeepSeek, Gemini OpenAI compatibility, OpenAI and custom HTTPS); account model discovery via /models with manual fallback. Model listing is not proof of tool/chat support. Keys stay encrypted on the phone and are not forwarded across origins.
- Bounded multi-round native tool loop, scoped persistent memory (ordinary/project/character), and rolling conversation summaries. Original events remain on disk. This is not desktop-equivalent retrieval or a fully autonomous background runtime.
- Confirmed reminders (Android inexact delivery, restored on reboot), SMS drafts, maps, one-shot gravity/acceleration/gyroscope readings and permission-gated foreground location. Android permissions and system UI completion remain necessary.
- Direct HTTPS MCP 2025-11-25 Streamable HTTP: tool/resource/prompt discovery and calls, bounded JSON/SSE responses and encrypted bearer tokens. No OAuth, stdio, resumable tasks, sampling or 2026 protocol support in the phone client. Unknown tool outcomes are not replayed automatically. Use desktop connections for those unsupported transports/features.
- Tavern quick entry: create/edit/import/export JSON character cards, read PNG chara/ccv3 text chunks, persona and basic keyword/constant lore entries. Role memory is isolated and real-world tools are disabled by default. No recursive lore engine, group role chat or imported scripts. Inspired by https://docs.sillytavern.app/usage/core-concepts/characterdesign/ and https://docs.sillytavern.app/usage/core-concepts/worldinfo/ .
- Unified card styling on new configuration screens, improved settings touch spacing and a custom vector launcher icon.
- Remote chat switches cancel obsolete reads, reject late results, provide loading/slow/retry/connected feedback and block sending while switching. Duplicate in-flight conversation creation and message submission are guarded. Device-scoped index results cannot replace another device's list.
Validation: Android unit tests cover memory scopes, portable cards, lore matching, malformed imports, bounded MCP event responses, and cancellation of obsolete reads. Build/lint do not replace S25 device testing.

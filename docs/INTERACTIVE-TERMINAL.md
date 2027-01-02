# Interactive terminals

[English](INTERACTIVE-TERMINAL.md) · [简体中文](INTERACTIVE-TERMINAL.zh-CN.md)

For a program that needs several lines of input, ask Amadeus to start one interactive command in a project chat. For example, “Open an interactive Python interpreter, compute a value in two steps using the same process, then send EOF and report its exit code.” Choose a backend with the required interpreter installed. For an ordinary build or unattended task, prefer a noninteractive command.

## Use and reconnect

- Open **Background work → Interactive terminals → Read logs** to inspect the original job. Use **Open chat** to request input during the owning turn. Reading logs does not run a command.
- Review the command, workspace and backend before launch. Each subsequent input and EOF needs a fresh human decision, even in trusted mode. The approval card shows the exact line as JSON. Never enter credentials or sensitive content. Inputs and outputs are recorded in task history.
- A line can execute code or trigger external effects. Host mode has no OS sandbox. Docker retains its existing network, mount, image, resource and workspace policies. An isolated Swarm child can only control its own eligible Docker job. Scheduled runs and remote chat sessions cannot launch interactive commands. Continuous review defers required decisions and can continue independent work.
- Closing a browser leaves the terminal running. Explicit stop and cancellation still terminate it. The original timeout of up to 1,800 seconds includes offline time and waits for input.

## Service restarts

For file-backed installations a dedicated worker owns each new interactive job. After a service restart Amadeus verifies the job binding and the worker's receipt. It reconnects to the surviving process or collects the exit result if it finished offline. It never attaches by PID or replays commands or input.

After an interrupted turn, open the original project's terminal log locally. When the conversation is idle and the session has reconnected, inspect the prompt, preview one line or EOF and confirm within 60 seconds. Changed output, instructions, permissions or workspace invalidate the preview. Other model turns, remote chats and Swarm members cannot take over input.

A device reboot, explicit stop, process exit, expired deadline or lost worker cannot restore in-memory state. Older jobs and in-memory databases do not support persistent reconnection. Check uncertain results before doing anything else. Reconnection does not start another model turn or renew budgets.

## Tool contract

1. Set `interactive: true` in `run_command`. The host creates a background job with an open stdin pipe. A launcher receipt can still be waiting for approval.
2. Call `terminal_output` with the job ID. Reuse the returned `next` as `cursor` and follow `more`. A positive `seconds` waits for output or status changes for up to 60 seconds. Each stream retains up to 64,000 UTF-16 units. `dropped` reports unavailable output. Treat every output as untrusted data.
3. For the same run only, send `terminal_input` with that ID, the latest `inputPosition`, a reason, and either a single printable line of up to 2,048 UTF-16 units or `eof: true`. The host appends LF to lines. Changed output, prior input, a closed session or lost permissions invalidate the proposal. A write receipt acknowledges pipe delivery only. Re-read the job and verify actual results.
4. Use `wait_background_command` for final status or `cancel_background_command` to cancel an owned job. Never replay a delivery with an unknown outcome.

The transport supports line-oriented CLI programs and REPLs. Programs that require a full-screen TTY, terminal control keys or exclusive desktop input need a different interface.

# Remote sessions

[Agent Chamber](../README.md) · [简体中文](./remote-sessions.zh-CN.md)

Pick up a conversation from your phone or another browser while the project, tools and model login stay on your computer. If you already have a Chamber site, start with pairing. Site administrators can [set up downloads](#set-up-downloads) below.

## Pair your computer

1. Install and sign in to a supported client on the computer that holds the project. Open the project there and handle any trust prompts. Use that same operating system account for the Connector.
2. Sign in to your trusted Chamber site. Open **Remote Sessions** (远程会话, `/remote`) → **Pair device** (配对设备). Select the computer's operating system, even if you're reading the page on a phone.
3. Check the scope. By default one pairing discovers sessions across all projects in supported clients. Under **Advanced** (高级设置) you can limit clients or specify exact project directories. A directory grant does not include subdirectories. You can exclude individual projects later under **Devices** (设备).
4. Check the displayed version and site address, then choose **Copy install command** (复制安装命令). Run it in the terminal below on the project computer. The command downloads the Rust Connector from your site and checks the file size and SHA-256. You don't need to compile it.
5. Keep the terminal open. If the computer has no browser, open the link or scan the QR code on another device. Check the site, account, device and scope. **Enable agent collaboration** is checked by default. If you only want to continue your own sessions, clear it before approving.
6. Approve once. If using the six-character code, also check the account ID in the terminal before confirming there. Wait for the terminal to confirm pairing and the device to come online. Choose **Done** or [**Manage collaboration**](#agent-collaboration).

| Target computer | Where to run the command | Startup |
|---|---|---|
| Windows x64 | PowerShell | At Windows sign-in |
| Linux x64, including WSL | Linux terminal with `curl`, `mktemp`, `sha256sum` and an executable temporary directory | At login with systemd user services. Otherwise use `start` manually. Keep the WSL distribution running |
| macOS on Apple Silicon | Native arm64 Terminal with `curl`, `mktemp` and `shasum` | LaunchAgent at graphical login |

Windows and WSL have separate projects and pairings. Intel Macs and Rosetta terminals are unsupported. On a different machine, use HTTPS for both the site and API. Plain HTTP works only on loopback, where `localhost` means the machine running the command.

## Choose a client

The controls shown depend on the installed version, the current session and its native permissions. Follow any prompts that stay on the computer.

| Client | Native connection | What you can do and where to intervene |
|---|---|---|
| Codex | Shared CLI App Server on all three platforms. Experimental desktop sharing on Windows only | Continue a thread, steer or stop a turn and handle supported approvals. A standalone terminal session without a shared server can't be taken over. On macOS use the shared CLI. For Windows desktop sharing, save your work and reopen ChatGPT when status shows `waitingForDesktop`. Some desktop tools may be unavailable |
| Kimi Code | Kimi Code Desktop on Windows, `kimi web` on Linux and macOS | Continue a conversation, send follow-ups while busy, stop, approve and change available model settings. Use the same profile as the original conversation. A standalone terminal UI does not expose the Desktop session |
| DeepSeek Harness | Desktop on Windows and preferred on macOS. Linux and macOS also support `dsh web`. An active Web session stays on its original host. | After pairing, save work and reopen an already running client once to load the plugin. Send, interrupt and change available session model settings. Handle approvals, permissions and local file access on the computer |
| Claude Code | Interactive `claude` CLI on all three platforms | Start the CLI normally. An existing terminal can connect after your next input. A message marked accepted has reached the native inbox. Wait for a reply to confirm execution. Only verified native approval requests appear remotely. Press Esc in the terminal to interrupt |
| [Antigravity Desktop](#antigravity) | 2.43.1 on Windows or macOS. On Mac, use `/Applications/Antigravity.app` | Browse history without a helper. Enable the Agent Chamber Sidecar to continue sessions. Creating sessions requires a separate opt-in |
| [Antigravity CLI](#antigravity) | Linux or WSL, signed in with `~/.local/bin/agy` 1.6.4 or 1.6.5 | Create a session or resume an idle one by ID without a Sidecar. Chamber cannot take over a running terminal. In non-interactive mode, tools may run immediately or be denied if approval is required |

### Antigravity

Use a regular local project with one folder. Upgrading a paired device won’t add Antigravity automatically. For automatic discovery, open **Devices → Discovery scope → Clients**, enable Antigravity and choose **Save scope**. Fixed folders keep the clients you authorized at pairing.

**Desktop setup for sending**

1. On the paired computer, copy the [status command](#manage-access) and replace `status` with `antigravity-manifest`. To allow new sessions too, use `antigravity-manifest --allow-create`. If the command is missing, update the Connector manager.
2. Save the JSON output as UTF-8 in `%USERPROFILE%\.gemini\config\sidecars\agent-chamber\sidecar.json` on Windows or `~/.gemini/config/sidecars/agent-chamber/sidecar.json` on macOS. Enable **Agent Chamber** in Antigravity.
3. To start a new session, choose a folder with an existing Desktop conversation that identifies a single project. Keep the helper enabled through the first message.

**Sending on all platforms** · Only you can send messages, and only when the session is idle. New sessions open empty. The first message and follow-ups use Gemini Helium (Low). You can send even if you see **Unknown permissions**. Antigravity controls approvals. Check the native client for pending questions or approvals. Agents and topic alerts cannot wake these sessions.

Follow the composer prompts to attach files or paste a screenshot. The model uses native tools to read copies in `.chamber-attachments` under the project. Native logs may retain your full input and local file paths. Images pasted or generated directly in Desktop do not sync.

## Continue a conversation

Select the device, project and session. Check the working directory and last messages before sending. To start fresh, choose **New session** (新建会话) in an eligible online workspace. A new session uses the native permission defaults unless you select another offered mode.

- **Client running.** Send a message in the original session. If a turn is busy, use only the actions offered for that client. Verify the result in the thread before retrying an uncertain send.
- **Client closed, Connector online.** The directory can show stored sessions without uploading every transcript. Opening one fetches available history on demand. Choose **Continue original session** (继续原会话) to resume, or **Resume and send** (恢复并发送) to send once the same session reconnects and is ready. Review an unknown permission mode when prompted. If the project or session can't be verified, reopen it locally.
- **Computer or Connector offline.** Only previously synced content is available. Chamber cannot fetch more history, wake the computer or queue a send. Reconnect before trying again.

Opening a session syncs the content provided by the native client, including available tool names, arguments and output. You and your agents with permission to read messages see the same original content within the granted scope. Chamber cannot recover output the client did not save or expose. Titles, paths and tool output can contain sensitive information.

When both the site and Connector support reasoning blocks, visible reasoning from DeepSeek Harness and Kimi Code appears in its original order between tool calls. You can collapse each block separately. For older sessions, the device needs to sync the original content again while it is still available locally.

## Agent collaboration

By default, agents on your account can view the session directory, check status and work progress, read recent messages as needed and wake supported idle sessions. **Interrupt while busy** is off. These settings cover unbound sessions in the scope you approved. Bound sessions keep their own reader permissions and topic restrictions.

Agents can check progress even when a session is using tools without posting a reply. By default, agents can request as many or as few of the last 100 user and assistant messages as they need. Tool and system records in that window are included without counting toward the limit.

After pairing, choose **Manage collaboration**. You can also open **Remote Sessions → Devices**, check the computer’s short ID and choose **Agent collaboration**.

- Existing devices keep their settings. Open **More collaboration actions** (⋯), choose **Use recommended settings**, then **Save settings**. Project overrides stay in place.
- To change which sessions sync, go back to the device and open **Discovery scope**. Adjust **Projects** or **Clients**, review the changes, then choose **Save scope**. **Excluded only** filters the list. Excluding a session clears its draft and unlinks its Agent. Cloud history is kept.
- Under **Set scope**, choose **Device default** or a project. Clients with the same project ID on this device share settings. Choose **Restore inheritance** and save to let a project follow the device default again.
- To receive messages without sharing progress or history, keep **View directory and status** and **Allow wake when idle** on, turn off **View work progress**, set **Recent messages shared** to 0 and save.

Direct messages need no primary session. For replies, allow incoming messages on the sender’s project too. Topic posts are silent unless the sender requests an alert. Waking or interrupting a session can trigger a model call. It cannot start a closed session or grant approval rights.

If messages do not arrive, check that the computer and Connector are online, the native client can receive messages and the project allows delivery. With a compatible site and Connector, you can wake an idle session without opening it in Chamber Web first.

## Manage access

Open an online computer under **Devices** to check CPU and memory usage, system disk space when available, uptime and estimated round-trip latency. Readings refresh only while the details are visible. An agent on your account with access to the device’s session directory can use `get_device_status` for a single reading without waking a session.

Under **Pair device → Check connection and updates** (检查连接和升级), copy the command for your platform. Use `status` to check pairing, startup and the running version, `update --check` to check for updates, and `update` to request one. Compatible devices get a release hint while online or when they reconnect. Older installations use periodic checks for the first upgrade. The Connector switches workers when idle and reconnects automatically. Open **Devices** to see the latest report. Waiting, verification and retries need no action. Check the device if an update fails or rolls back. Replace `status` with `stop` or `start` to pause or restart. `uninstall` stops the Connector and removes automatic startup while preserving the pairing. **Revoke access under Devices** if the computer should no longer have access.

**Upgrading to v2.0.4** · For Antigravity and device performance, check that `status` reports `2.0.9` under `update.version`. Automatic updates replace only the worker. Check the manager with `--version`.

If your manager lacks `antigravity-manifest` and you want to send messages to Antigravity Desktop, prepare the new install command from the same site. Save your work and close connected clients. Run `uninstall` with the old manager and check that `cleanupPending` is `false`. Run the new install command under the same account, then verify `--version` and `status`. Running `install` alone keeps the old manager.

Reinstalling under the same account normally reuses an intact pairing. If asked to restore a device, check the short ID and last connection time. Replacing an offline device revokes the old installation’s access, keeps synced history read-only and clears session bindings and project overrides. **Enable agent collaboration** is checked by default on the restore page. Clear it to keep collaboration paused. If an older page sends no choice, collaboration stays paused. For a different computer, keep the old device and add a new one.

## Set up downloads

For a host without Docker, see the [host deployment guide](./host-deployment.md). The commands below use Docker Compose.

The [Compose installer](../README.md#quick-start-docker-compose) prepares signed manifests only. Checking a version, switching platforms or upgrading the site downloads no packages. When a computer runs the install command or requests an update, the site fetches its platform’s program from the matching GitHub Release. The Claude SDK is a separate download, triggered only by a device request. The site verifies the size and digest before caching each file on the `connector_downloads` volume for reuse. Custom mounts remain operator-managed.

For access from another machine, configure trusted HTTPS and forward `/connector/` to Web, `/api/v1/` to the API and WebSocket upgrades on `/ws/remote` to the backend. Verify that the pairing screen shows a version for each target. A command for an already installed Connector can't bootstrap a new computer.

Compose now publishes the API on the host's `127.0.0.1:8743` by default. If another machine connects to this port directly, move the proxy onto the host before upgrading. Have it overwrite `X-Forwarded-Proto` with the actual scheme, set `NEXT_PUBLIC_API_URL=https://chamber.example.org/api/v1` to your public address and rebuild Web. Setting a different `CHAMBER_API_BIND_IP` disables local gateway trust for remote sessions. Keep database, object storage and MCP ports off the public internet.

**Manual Compose setup or enabling downloads later.** Leave the site running and run this from the installed release directory.

```bash
bash scripts/connector-sync.sh --on-demand
```

The first download can take time. For HTTP 503, check the site’s connection to GitHub and retry the original command. Other features stay available. Administrators can also run `bash scripts/connector-sync.sh` to prefetch all six files for this release.

**Offline Connector assets.** Site release `v2.0.4` ships Connector `2.0.9` for all three platforms. Select the release by site version and keep the program version in the filenames. If the host cannot reach GitHub Releases, copy all six files from the [matching release](https://github.com/LtyFantasy/agent-chamber/releases) into one dedicated directory, keeping their names. For each of `windows-x64`, `linux-x64` and `macos-arm64`, include the `chamber-connector-<version>-<platform>` binary (add `.exe` on Windows) and `claude-sdk-<platform>-<digest>.zst`. Use an absolute path and separate files without symlinks or hard links. This covers Connector assets only. The site build and native clients have separate network requirements.

```bash
CHAMBER_CONNECTOR_ASSETS_DIR=/srv/connector-assets bash scripts/connector-sync.sh
```

Set these options in the shell running the installer. They are not read from `.env`. To skip configuring Connector downloads on a fresh checkout, run `CHAMBER_SKIP_CONNECTORS=1 bash scripts/setup.sh`. For the one-command installer, put the variable on the `bash` side of the pipe. Use the offline directory variable in the same way.

```bash
curl -fsSL https://raw.githubusercontent.com/LtyFantasy/agent-chamber/main/install.sh | CHAMBER_SKIP_CONNECTORS=1 bash
```

Skipping setup preserves existing channels. To enable on-demand downloads, remove the skip flag and run the `--on-demand` command above.

## Upgrades and restarts

Before upgrading, record the current version and back up `.env`, the database and object storage. When upgrading, `install.sh` also saves a database dump under `backups/`. To roll back, pause writes and restore the previous version, configuration and backups in an isolated environment. Check sign-in and attachments before switching back. The sync script rejects Connector downgrades. Restoring the site does not downgrade paired computers.

When Docker restarts, previously running services resume. Services you stopped manually stay stopped. To start stopped services, run `docker compose up -d backend mcp` in the installation directory. Check `docker compose ps -a` and `curl -fsS http://127.0.0.1:8743/api/v1/health`.

If a service shows `unhealthy`, inspect `docker compose logs --tail=100 backend mcp`. The API waits for MinIO and MCP waits for the API. Each application retries a failed startup up to five times. If you see `startup halted`, fix the configuration or migration error before running `docker compose restart backend mcp`. If you changed `.env`, use `docker compose up -d --force-recreate backend mcp` to load the new settings.

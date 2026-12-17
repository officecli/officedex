# OfficeDex desktop privacy

Opening and editing a local file happens on your device. **Local storage does not mean every feature works without a network.** What leaves your device depends on the tools you use and the model you select.

## Files and settings

OfficeDex uses a local workspace. The default locations are:

| System | Workspace |
| --- | --- |
| macOS | `~/Library/Application Support/OfficeDex/workspace` |
| Windows | `%APPDATA%/OfficeDex/workspace` |

You can also use a custom folder. If you choose a location managed by a sync or backup service, that service's settings determine where copies go. The local host keeps provider profiles and preferences in the app's user data directory.

## AI requests

An AI task can send your prompt, conversation context, selected text or cells, document content, screenshots and reference material to the selected model. Review the material and the selected endpoint before using AI with sensitive files.

- **Bring Your Own Key (BYOK):** Model requests use the endpoint you configure, not the OfficeDex Hosted Runtime. The endpoint operator's data handling rules apply. A local OpenAI-compatible server can run inference on your machine; check whether that server forwards requests.
- **Optional Hosted Runtime:** If you choose the official model, requests go through the hosted proxy for model processing. You do not supply your own model key. Account and usage charges may apply.

**App proxy:** This setting is separate from the official hosted proxy. With the app proxy off (the default), BYOK requests go directly to your endpoint. With it on, the [host](apps/host/src/provider-settings.mjs) rejects both BYOK and Hosted chat and editing requests rather than bypassing the proxy. For generation, the host passes the configured proxy URL to [OfficeCLI](packages/harness-tools/src/officecli-env.mjs).

OfficeCLI generation needs Hosted or an OpenAI-compatible endpoint, even for a Responses profile. Anthropic Messages is available for chat and editing, not OfficeCLI generation. Web research can separately send queries and fetch pages from external services.

## Optional external tools

If you [connect and enable](apps/host/src/mcp-servers.mjs) external MCP servers in OfficeDex, the agent can [call their tools](packages/harness-tools/src/mcp-client.mjs) subject to your approval policies. Each server receives the tool arguments, which may include relevant parts of your prompt or document. Review the server operator's data practices before enabling it. These connections are separate from the bundled OfficeCLI engine, which OfficeDex invokes through its CLI and `agent-bridge`.

## Usage Reporting

**On by default** (`usageAnalyticsEnabled: true`). To opt out, switch off **Settings → About & support → Privacy** (accessible label: **Anonymous usage events**) or select **Turn off** on the first-run usage notice.

The Settings disclosure lists five events for usage counts: app opened, signed in, updated, document generated, and generation failed. Counts include the app version, operating system and document type where applicable. They are tied to a random install ID and, once you sign in, your account ID.

**Usage reporting never includes document content, file names, prompts or error messages.** Turning it off does not disable AI requests, sign-in, update or license checks. Diagnostics you choose to share for support are separate; review them before sending.

See the [host defaults](apps/host/src/provider-settings.mjs), [Settings switch](apps/shell/src/shell/pages/SettingsPage.tsx) and [in-app disclosure](packages/ui-shared/src/renderer/i18n/en.ts).

## OfficeCLI licensing and updates

OfficeDex bundles a separately distributed, closed-source OfficeCLI binary. By default it contacts the platform for a license check, even with BYOK or a local model, unless a verified offline configuration has been provisioned. A local model alone does not remove that requirement.

The [OfficeCLI updater](apps/desktop/officecli-update.mjs) can check for and download engine releases independently of the desktop app. It checks the candidate's version, binary digest and bridge compatibility before activation in local user data.

## Contact

For privacy questions, email [support@officedex.ai](mailto:support@officedex.ai). Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

[OfficeDex README](README.md) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [License](LICENSE)

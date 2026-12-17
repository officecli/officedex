# Security Policy

## Supported versions

OfficeDex follows a rolling release model. Only the [latest `1.x` release](https://github.com/officecli/officedex/releases/latest) receives security fixes. Older releases are unsupported.

## Reporting a vulnerability

**Please do not open a public GitHub issue for security vulnerabilities.**

Instead, use one of the following private channels:

- **GitHub Security Advisories** — preferred: <https://github.com/officecli/officedex/security/advisories/new>
- Email: `security@officedex.app`

Please include:

- A description of the issue and the impact
- Steps to reproduce (or a proof-of-concept)
- Your platform (macOS / Windows version, OfficeDex version from **Settings → About & support**)
- Whether you'd like to be credited in the fix advisory

## Response expectations

- We will acknowledge receipt within **3 business days**.
- We will share a triage assessment (confirmed / not-applicable / need-more-info) within **7 business days**.
- For confirmed issues, we aim to release a fix within **30 days** for high-severity bugs and **90 days** otherwise.

## Scope

In scope:

- The Electron desktop app and renderer (`apps/desktop`, `apps/shell`), including preload and IPC boundaries
- The local Node.js host (`apps/host/src`), including file access, tool approvals, settings and session storage
- Credential handling (`apps/desktop/credential-store.mjs`) and OfficeCLI invocation (`apps/host/src/generation.mjs`, `agent-bridge`)
- Desktop and engine updates, including artifact validation (`apps/desktop/update-channel.mjs`, `apps/desktop/officecli-update.mjs`)
- Diagnostics bundle / issue-report submission

Out of scope (report to the respective project instead):

- Bugs in `officecli` itself → <https://github.com/officecli/officecli>
- Vulnerabilities in upstream dependencies (we will pick them up via Dependabot once disclosed upstream)

Thank you for helping keep OfficeDex users safe.

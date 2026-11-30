# Roadmap

SingDeck connects directly to the native sing-box Service API for control, diagnostics and observability. The [enhancement plan](native-api-enhancement-plan.md) lists acceptance criteria. The [RPC matrix](native-api-capabilities.md) records contract coverage, and the [verification record](verification.md) records executed checks.

| Milestone | Status | Scope |
| --- | --- | --- |
| v0.8.1 baseline | Implemented | Responsive static workspace, explicit native/demo entry, API 4 monitoring, proxy groups and URL testing, connection actions, ANSI logs, optional saved single connection, English/Simplified Chinese and light/dark/system themes. |
| Phase 1 · v0.9.0 | Released | Per-instance API capability registry, full Outbound inventory, network quality and STUN diagnostics, and configuration deprecation warnings. [Stable release](https://github.com/KnowSky404/SingDeck/releases/tag/v0.9.0) |
| Phase 2 · v0.10.0 | Released | Runtime Monitor, Connection Inspector with export and bulk disconnect, Traffic Analytics, core log controls, native Clash Mode, and the Notification Center. The Inspector can find retained logs by source, and observed desktop permission revocation requires a new opt-in. [Stable release](https://github.com/KnowSky404/SingDeck/releases/tag/v0.10.0) |
| Phase 3 · v0.11.0 target | Implemented and locally verified | Saved instance roster and quick switching with one active session, opt-in per-instance credentials, and a bounded foreground overview for up to two saved inactive instances. [Overview verification](verification.md#bounded-multi-instance-overview-evaluation) |
| Phase 4 · v0.12.0 target | In development | Settings shows Tailscale, OpenConnect and OpenVPN endpoint status and USB/IP counts. Taildrop supports marking an inbox read, viewing and canceling active receives, and downloading or deleting completed files. Private test tailnets verify live receipt and cancellation. [Live read-state verification](verification.md#live-taildrop-read-state) · [Receiving verification](verification.md#live-taildrop-receive-cancellation) |
| Phase 5 · v1.0.0 target | In development | Overview ordering, chart windows, local runtime history, the default workspace page and preference-file import/export are available. Headed desktop Chromium installation is verified. Physical mobile installation and acceptance of the current release candidate remain open. [Default page PR](https://github.com/KnowSky404/SingDeck/pull/55) · [Preference files PR](https://github.com/KnowSky404/SingDeck/pull/57) · [Cross-tab layout fix](https://github.com/KnowSky404/SingDeck/pull/85) |

Versions are targets. Work is accepted against its phase criteria before moving to the next phase. Publication requires a separately authorized release.

## Next delivery sequence

1. **Advance Phase 4 using verified service capabilities.** Use the [RPC matrix](native-api-capabilities.md) to track Tailscale topology and actions, VPN challenges, and browser bidirectional features. Each capability needs its own applicable fixture and browser transport evidence.
2. **Close Phase 5 against the release candidate.** Recheck the merged connection and log display protections alongside physical mobile installation and the candidate's browser, hosting and recovery paths. Use prior workload evidence where the tested inputs still apply. [Current candidate](verification.md#current-phase-5-acceptance-candidate) · [Android](verification.md#physical-android-chrome-acceptance) · [iOS](verification.md#physical-ios-safari-acceptance) · [Actual HTTPS target](verification.md#actual-https-target-acceptance)

On another machine, follow the [development setup](development.md), verify current `origin/main` and its CI, then create an isolated worktree for the selected task. Reconcile imported candidate commits and carried review cycles with the current base before editing. Record the exact source and verification in the PR or per-worktree notes.

## Current limits

- The application gates connections on stable sing-box 1.14.0 or later with Service API 4. See the [API compatibility contract](api-compatibility.md) and runtime evidence before relying on another core build.
- URL-test history can be absent after a failed test. An accepted request and a fresh measured result are distinct.
- The workspace has one active session and at most one automatic startup connection. The roster can store up to 20 instances. Each instance can have a saved credential after the browser user enables per-instance storage.
- The verified static deployment paths use browser gRPC-Web. Taildrop sending, Tailscale SSH and USB device provision require a verified browser transport path. See the [deployment guide](deployment.md) for browser TLS and remote access requirements.

# Changelog

## Unreleased

- View the current Tailscale device, grouped peers and reported exit selection in Settings.

## 0.11.1

- Place Customize Overview, the Outbounds view switch, and the Diagnostics tool switch beside their page titles.
- Group Outbounds filtering, sorting, layout, and batch testing controls on narrow screens.
- Keep playback controls beside the Logs title and fit log actions beside the Runtime stream title on mobile.

## 0.11.0

- View the current workspace and sample up to two explicitly selected saved inactive instances from Instances. The inactive readings stay in the current visit.
- View live Taildrop unread counts from Tailscale endpoint status and confirm marking an inbox read. The core reports the new count and keeps the files.
- View live Taildrop receive progress and confirm cancellation of one current incoming transfer.
- Keep Outbounds rows compact when content wraps on narrow screens.
- Strengthen native Logs credential redaction in the dashboard, clipboard and downloads while preserving ordinary formatting and source lookup.

## 0.10.0

- Find retained logs for a current connection's source endpoint from Connection Inspector.
- Require fresh in-app opt-in after the dashboard observes desktop notification permission revocation.
- Use redacted text across connection display and search, and check native log text after display transformations.
- Keep distinct Traffic Analytics labels and focus the updated result after applying a window.
- Manage saved instances and switch between them with one active workspace. Opt into encrypted per-instance credentials in Instances. The last remembered instance opens automatically, and individual credentials can be forgotten separately.
- View Tailscale endpoint status and download or delete completed Taildrop files. USB/IP status shows bounded shared-device and device-state counts.

Per-instance credential migration is optional for each browser origin. An older dashboard can connect manually after migration. Reopening this version restores eligible credentials from its separate vault. [Storage and recovery](architecture.md#profile-and-credential-boundaries)

## 0.9.0

- The Outbounds page adds a live inventory alongside group controls. It includes ungrouped records, native latency history and filters, plus explicit per-node and queued batch tests.
- Diagnostics adds native network quality and STUN tests with live readings, cancellation, export and optional in-page comparison.
- Configuration health shows core-reported deprecations and official migration links. The per-session Capability Registry reflects runtime evidence and distinguishes unavailable capabilities from request failures.
- Runtime Monitor shows connection, memory and traffic history. Traffic Analytics groups browser-observed bytes by connection metadata and exports a selected window with coverage indicators.
- Connection Inspector adds observed rates, retained history, configurable columns, JSON export and confirmed filtered close. After a stream interruption, connection export and close wait for the replacement reset.
- Settings adds native Clash Mode and read-only USB/IP, OpenConnect and OpenVPN status. The workspace also adds a Notification Center and an explicit action to clear the core log buffer.
- The dashboard can be installed in supported browsers. Display preferences include Overview layout and history controls, a native workspace default page and preference file import and export.

Existing bookmarks use the same hash routes. The sing-box configuration, dashboard installation path, credentials and supported stable API revision carry over. The [deployment guide](deployment.md) documents diagnostic use and limits. [Previous releases](https://github.com/KnowSky404/SingDeck/releases)

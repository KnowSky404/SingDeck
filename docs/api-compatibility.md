# Native API compatibility

Research baseline: **sing-box v1.14.0**, commit `0b8995879f29a9b98ee027bc17b75e101445b238`.
The dashboard uses an independent UI. The upstream dashboard was consulted for protocol behavior.

## Authoritative sources

- [Service API documentation](https://sing-box.sagernet.org/configuration/service/api/)
- [Pinned Protobuf](https://github.com/SagerNet/sing-box/blob/v1.14.0/daemon/started_service.proto)
- [Pinned implementation](https://github.com/SagerNet/sing-box/blob/v1.14.0/daemon/started_service.go)
- [HTTP bridge and CORS](https://github.com/SagerNet/sing-box/blob/v1.14.0/service/api/web_bridge.go)
- [WebSocket bridge](https://github.com/SagerNet/sing-box/blob/v1.14.0/service/api/web_bridge_websocket.go)
- [Network quality implementation](https://github.com/SagerNet/sing-box/blob/v1.14.0/common/networkquality/networkquality.go)
- [STUN implementation](https://github.com/SagerNet/sing-box/blob/v1.14.0/common/stun/stun.go)
- [RPC inventory and verification matrix](native-api-capabilities.md)
- [Dashboard hosting](https://github.com/SagerNet/sing-box/blob/v1.14.0/service/api/dashboard.go)
- [Official dashboard transport reference](https://github.com/SagerNet/sing-box-dashboard/tree/main/src/api)

## Wire contract

Service: `daemon.StartedService`; POST `/<service>/<RPC>`. Native HTTP/2 gRPC and HTTP gRPC-Web binary/text are accepted. The bridge flushes streaming responses and embeds trailers in gRPC-Web frames. Connect **protocol** is not accepted: use ConnectRPC's `createGrpcWebTransport`, binary Protobuf and browser fetch readable streams. No WebSocket adapter is needed for the unary/server streams in P0. The official core also serves the `grpc-websockets` protocol. A loopback Chromium proof exercised authenticated bidirectional framing and client half-close. SingDeck currently uses fetch gRPC-Web. TLS trust, Origin enforcement, flow control and each feature's lifecycle need independent validation before adding a WebSocket client.

Metadata: `authorization: Bearer <secret>`. No query credentials. Unary deadline 10s; subscription scope cancellation; status watchdog; bounded exponential reconnect for transient failures. Authentication, permission, unsupported API and malformed requests require correction, not an insecure retry/fallback.

Authorization and session redaction use the same effective Bearer token. Trailing HTTP whitespace is removed as in Fetch header normalization. Leading and internal token characters are preserved. [Fetch header normalization](https://fetch.spec.whatwg.org/#concept-header-value-normalize)

`GetVersion` returns core `version` and integer `apiVersion`; **v1.14.0 uses API version 4**, not 1. SingDeck gates on API 4 and core >=1.14.0 stable; other API revisions fail explicitly until verified. The vendored proto and API 4 are unchanged in the v1.14.5 stable and v1.15.0-alpha.14 sources. Stable v1.14.5 received a targeted STUN runtime check. Prereleases remain outside SingDeck's connection gate. [Upstream releases](https://github.com/SagerNet/sing-box/releases)

| RPC | Input | Output / semantics |
| --- | --- | --- |
| GetVersion | Empty | Version: version, apiVersion |
| SubscribeServiceStatus | Empty | stream ServiceStatus; IDLE/STARTING/STARTED/STOPPING/FATAL, errorMessage |
| SubscribeStatus | interval int64 **nanoseconds** | stream Status; memory bytes, connectionsIn/Out, trafficAvailable, interval byte deltas uplink/downlink, cumulative totals |
| SubscribeGroups | Empty | stream Groups.group[]; tag/type/selectable/selected/items |
| SubscribeOutbounds | Empty | stream OutboundList.outbounds[]; tag, type, URL-test timestamp/delay. Endpoint and outbound records share the same shape. |
| GetDeprecatedWarnings | Empty | DeprecatedWarnings.warnings[]; message, description, impending, deprecatedVersion, scheduledVersion, migrationLink |
| StartNetworkQualityTest | configURL, outboundTag, serial, maxRuntimeSeconds, http3 | stream NetworkQualityTestProgress. Capacity in bit/s, response count per minute, idle latency and elapsed time in milliseconds. |
| StartSTUNTest | server, outboundTag | stream STUNTestProgress. Binding address, latency in milliseconds, NAT mapping and filtering, NAT support flag, final state. |
| SelectOutbound | groupTag, outboundTag | Empty; await server response and groups subscription for selection |
| URLTest | outboundTag | Empty; observed results arrive through groups and the inventory subscription |
| SubscribeLog | Empty | stream Log.messages[] (level/message), reset flag; no server timestamp |
| ClearLogs | Empty | Empty. Resets shared in-memory history and sends current subscribers a Log reset frame. |
| SubscribeNotifications | Empty | live `NotificationEvent` send/cancel stream without initial frame, heartbeat or replay. Cancellation matches identifier and type ID. |
| GetDefaultLogLevel | Empty | DefaultLogLevel.level |
| SubscribeConnections | interval int64 nanoseconds | stream ConnectionEvents (reset + NEW/UPDATE/CLOSED); UPDATE deltas increment totals, CLOSED stores final counters/closedAt; Active/Closed filters use the timestamp |
| CloseConnection | id | Empty; closed state confirmed by stream |
| CloseAllConnections | Empty | Empty; destructive action requires confirmation |
| GetClashModeStatus | Empty | modeList/currentMode, NotFound if mode manager absent |
| SubscribeClashMode | Empty | stream ClashMode; initial and changed mode, with an empty mode during a service stop |
| SetClashMode | mode (field 3) | Empty; the core may acknowledge an unknown name without changing mode |
| GetStartedAt | Empty | startedAt Unix **milliseconds**, used for uptime |
| SubscribeTailscaleStatus | Empty | stream TailscaleStatusUpdate with configured Tailscale endpoints |
| SubscribeUSBIPServerStatus | Empty | stream USBIPServerStatusUpdate with configured dynamic USB/IP servers and their shared devices |
| SubscribeOpenConnectStatus | Empty | stream OpenConnectStatusUpdate for configured OpenConnect endpoints |
| SubscribeOpenVPNStatus | Empty | stream OpenVPNStatusUpdate for configured OpenVPN client endpoints |

Status rates divide the native byte deltas by the requested interval in seconds. The initial sample, gaps, and counter resets leave the rate unavailable. Status frames carry no timestamps. Runtime Monitor uses browser receipt time for its observed history. Inbound counts and cumulative traffic require the core's traffic manager. The outbound count comes from the separate connection manager and is available on a running service even when traffic tracking is disabled. Memory is the process measurement exposed by the core's platform implementation. Zero memory is shown as unavailable. `GetStartedAt` measures service start time and can change after a reload in the same process. [Pinned status implementation](https://github.com/SagerNet/sing-box/blob/v1.14.0/daemon/started_service.go#L463-L511) · [Core attachment](https://github.com/SagerNet/sing-box/blob/v1.14.0/daemon/attached_service.go)

Group `urlTestTime` is Unix **seconds**, with 0 meaning no history. Failed tests delete history, so a missing measurement can indicate an untested or failed probe. A zero delay with a valid timestamp can represent a truncated sub-millisecond result. Negative delays are invalid. Log receipt times are local.

Clear local logs empties the panel buffer. The separate confirmed core action calls `ClearLogs` and the panel applies the subscribed reset frame. The core RPC only clears in-memory history, and new log messages continue to arrive.

Outbound group expansion remains a browser view preference. In the v1.14.0 implementation, `SetGroupExpand` stores a flag by group tag if the core has a cache file and otherwise returns success without storing it. `SubscribeGroups` reads that flag when it builds a snapshot. An absent cache entry and an explicitly collapsed group look the same on the wire. The setter does not emit a group update itself. [Core setter](https://github.com/SagerNet/sing-box/blob/v1.14.0/daemon/started_service.go#L773-L787) · [Group snapshot](https://github.com/SagerNet/sing-box/blob/v1.14.0/daemon/started_service.go#L586-L609)

Connection `chainList` runs from the resolved outbound back through its selecting groups. Connection Inspector reverses the reported list for display. The native `outbound` and `outboundType` identify the resolved outbound, while `fromOutbound` comes from the original connection metadata. The chain describes selection. It omits transport detours. The rule contains the matched predicate when supplied. Connection creation and close times are Unix milliseconds. Process information and other absent fields are shown as unavailable. [Pinned tracker](https://github.com/SagerNet/sing-box/blob/v1.14.0/common/trafficcontrol/tracker.go#L67-L104) · [Connection encoding](https://github.com/SagerNet/sing-box/blob/v1.14.0/daemon/started_service.go#L1043-L1080)

The inspector displays per-connection UPDATE byte deltas and keeps cumulative totals separate. The first update may cover part of a polling interval, and a frame carries no elapsed duration. A reset snapshot supplies cumulative counters. An all-zero UPDATE can be an idle marker or a counter reset, so zero-only fields do not establish an interval measurement.

While the inspector is open, it can show browser-observed upload and download rates. It divides the change in cumulative bytes between two fresh observations of the same active connection by the elapsed browser time. Both directions use the same observation interval. A pair must span at least half the configured polling interval and less than two intervals. The display expires two intervals after its latest observation. A rate becomes unavailable after idle markers or a gap, on an invalid or reset counter, or when the current connection scope changes.

The connection traffic accounting model treats NEW counters as baselines, adds UPDATE deltas and credits only the uncounted remainder of CLOSED counters with a known baseline. A live NEW with nonzero totals can already include bytes from a short-lived connection. The model flags those skipped totals and each UPDATE that lacks an active baseline as partial coverage. A CLOSED event can omit the counters. An all-zero UPDATE makes the closing remainder uncertain because the core also uses it to signal counter resets. A new subscription or reset starts a new baseline. The connection subscription supplies observed attribution and retains at most 10,000 samples over five minutes. It uses the resolved outbound once per connection. Stream failures, uncertain core lifecycle and pages that temporarily swap the connection subscription for outbound inventory interrupt observation until a fresh reset. Global rates and cumulative core counters come from Status. [Pinned subscriptions](https://github.com/SagerNet/sing-box/blob/v1.14.0/daemon/started_service.go#L789-L1041)

The browser tracks up to 10,000 settled connection IDs per uninterrupted stream. A duplicate CLOSED for a retained ID leaves totals and coverage unchanged. A CLOSED without a known baseline or retained settled ID marks the window partial. A replacement subscription must deliver its reset before cached connection rows can be exported or used for close operations.

The connection JSON download includes the retained records that match the current filters across all pages. It annotates retention truncation and preserves exact counters and timestamps as decimal strings. Native text fields go through the inspector's redaction. The file can contain network and process metadata.

The demo stream starts with a reset and cumulative counters. Subsequent UPDATE events carry per-interval byte changes for active connections. CLOSED events carry final totals and a closing timestamp.

Filtered batch close sends one `CloseConnection` per confirmed active ID, sequentially. The selection covers all matching pages and is available with a narrowing filter and a current, untruncated connection list. It skips IDs already marked closed and stops queueing requests when the records reset, the instance becomes unavailable, a request fails, or the user stops the batch. Only the subscription confirms closed state. A request already in flight when stopped may still take effect.

The v1.14.0 log stream carries only level and text. Its optional rendered context ID differs from the connection UUID. **Search logs for source address** matches the complete reported IPv4 or unscoped bracketed IPv6 endpoint, including its port, against retained `inbound/` and supported `endpoint/` connection-start text. The source may be reused across connections. The lookup uses redacted log text, keeps the source in memory for the visit, and clears it when either stream loses currentness, the connection list resets, or the workspace changes. [Log format](https://github.com/SagerNet/sing-box/blob/v1.14.0/log/format.go#L106-L141) · [Connection encoding](https://github.com/SagerNet/sing-box/blob/v1.14.0/daemon/started_service.go#L1060-L1068) · [Endpoint example](https://github.com/SagerNet/sing-box/blob/v1.14.0/protocol/wireguard/endpoint.go#L243-L267)

Settings shows Clash Mode when the native service reports a mode manager. The core supplies selectable names. SingDeck confirms changes only from the live subscription, which also reports changes made by other clients. On a `with_clash_api` core, configure `experimental.clash_api` and omit `external_controller` to use native mode control without opening a Clash REST listener.

The USB/IP status view opens from Settings and shares the fifth streaming slot while open. The pinned core only lists configured dynamic USB/IP servers. An empty list means the core reported no dynamic servers. A named server can report zero shared devices. The build stub returns NotFound, which the dashboard presents as unavailable. The dashboard keeps only bounded and redacted service labels and the reported device counts. [Pinned status implementation](https://github.com/SagerNet/sing-box/blob/v1.14.0/daemon/started_service_usbip.go) · [Build stub](https://github.com/SagerNet/sing-box/blob/v1.14.0/daemon/started_service_usbip_stub.go)

The Tailscale endpoint status view uses that same detail slot and waits for current Status, a started service and compatible-core validation before opening or resuming the subscription. A route or instance change cancels the scope. The dashboard keeps only redacted endpoint tags and an allowlisted backend state, up to 64 endpoints. It drops control URLs, raw state text, tailnet names, peers, account details and private addresses before publishing the workspace snapshot. An empty report means the core reported no endpoints. A denied detail subscription remains scoped unless primary `GetVersion` also rejects the credential. [Pinned protobuf](https://github.com/SagerNet/sing-box/blob/v1.14.0/daemon/started_service.proto)

The native VPN endpoint status view shares the detail stream slot and opens the selected protocol when the core service is ready. A protocol or route change cancels the previous subscription. During recovery the view waits for current service status. An authentication rejection on a VPN subscription stays scoped to the view unless a primary `GetVersion` also rejects the credential.

The view displays up to 100 endpoint tags, each redacted and limited to 160 characters. It recognizes the native values `connecting`, `auth-pending`, `connected` and `error`. Other values display as unknown. SingDeck discards raw errors, state text, authentication challenges and tunnel metadata before publishing the workspace snapshot. An empty update reports no matching endpoints. The protocol build stubs reject configuration of those endpoint types, so an empty update cannot establish build support. [Pinned status subscriptions](https://github.com/SagerNet/sing-box/blob/v1.14.0/daemon/started_service.go#L1785-L1935)

## Native diagnostic semantics

- Both diagnostic RPCs use the core's configured outbound when the tag is empty. A missing selected outbound can yield `NotFound` before a test runs. Both report execution failures inside an `isFinal` message, even when the RPC trailers are OK. SingDeck requires a final done message with an empty error and a clean stream end. It treats cancellation and interruption as incomplete.
- Network quality defaults to Apple's measurement configuration and a 20-second measurement budget. Configuration fetch and idle probing can extend wall-clock duration. The core accepts an explicit HTTP(S) URL or a bare host for `/.well-known/nq`. The core can follow redirects and configuration-defined measurement/dial targets. SingDeck requires explicit custom-target confirmation and bounds the measurement budget at 1–120 seconds. HTTP/3 additionally needs a QUIC build, an appropriate measurement service and a usable UDP path.
- Network quality phase codes are Idle 0, Download 1, Upload 2 and Done 3. Confidence codes are Low 0, Medium 1 and High 2, independently reported for both capacities and both RPM values. In parallel mode each direction supplies its own live values because the opposite direction in a frame can carry an older snapshot. The terminal result provides both directions and omits elapsed time, so SingDeck retains the reported measurement time. [Parallel measurement](https://github.com/SagerNet/sing-box/blob/v1.14.0/common/networkquality/networkquality.go#L743-L843)
- STUN defaults to `stun.voipgate.com:3478`. The phase codes are Binding 0, Mapping 1, Filtering 2 and Done 3. Mapping codes are Unknown 0, reserved 1, Endpoint-independent 2, Address-dependent 3 and Address and port-dependent 4. Filtering codes are Unknown 0, Endpoint-independent 1, Address-dependent 2 and Address and port-dependent 3. A binding can report an external address without supporting RFC 5780 NAT behavior discovery. A successful binding establishes the tested path only.
- The RPC identifies a missing tag with `NotFound`. Core-side execution failures share a single unstructured final error field, and inventory rows expose no UDP capability flag. Check the core logs to distinguish a route without UDP support from a timeout. SingDeck excludes raw error details. [STUN RPC](https://github.com/SagerNet/sing-box/blob/v1.14.0/daemon/started_service.go#L1529-L1562)
- The pinned v1.14.0 core can fail direct STUN to an IPv4 literal with a native UDP address error. A hostname resolved by the core worked in the same fixture. v1.14.5 passed the literal-address fixture after the upstream change. [Pinned STUN](https://github.com/SagerNet/sing-box/blob/v1.14.0/common/stun/stun.go) · [Stable STUN](https://github.com/SagerNet/sing-box/blob/v1.14.5/common/stun/stun.go)
- The stock CLI's attached API may return an empty deprecation list because the context lacks the daemon's collector. Daemon collection is drained by reads. SingDeck retains reported warnings for a confirmed core lifecycle and displays an empty result as no warnings reported. Live monitoring can resume while the optional start timestamp retries. If two timestamp checks fail, SingDeck archives the prior warnings while it reads fresh reports. A match with the last confirmed timestamp restores archived reports. Reports from before a lifecycle gap are discarded if no previous timestamp can confirm their boot. A confirmed restart refreshes live data and retains fresh reports collected while the lifecycle stream remained connected. Run `sing-box check` or inspect the core logs for configuration validation. [Warning collector](https://github.com/SagerNet/sing-box/blob/v1.14.0/daemon/deprecated.go)

## Browser security and deployment

The Notifications page shares the fifth streaming slot with Connections, Outbounds and the Clash Mode control in Settings to leave room for unary and diagnostic requests on HTTP/1.1. It captures native events during the visit. Other routes use the slot for their own active subscription. When Connections resumes, its snapshot includes the core's bounded history. Connections opened and closed during the visit can fall outside that window. After opening or retrying the notification stream, the app waits for a native event before reporting receipt. Runtime shows when capture is inactive and retains the last receipt time. Native text is bounded and rendered as plain text. Fields with the current token, common credential fields or URLs are masked, including common percent-encoded forms. The session matches native send and cancel events by the original bounded identifier and type ID. The browser view uses locally generated keys. Local alerts are recorded separately across the workspace for the active session and use predefined internal destinations. The most recent 100 records stay in memory until disconnect. Browser alerts require explicit permission for the active connection and use fixed local messages only, while the workspace is in the background.

An observed loss of browser permission clears the workspace's desktop opt-in for the active session. If browser permission is restored, enable alerts again from Notifications. Earlier notices, including updates accepted before the new opt-in, stay in the notification history without replay.

Server CORS allows POST/GET/OPTIONS and Content-Type, Authorization, X-Grpc-Web, X-User-Agent, Grpc-Timeout; exposes gRPC status headers. Set explicit trusted origins (the upstream empty-list default is `*`). `access_control_allow_private_network` is opt-in; browser local-network permission policies can still block access. HTTPS pages cannot freely reach HTTP APIs. Certificate trust is enforced by the browser. Prefer same-origin HTTPS or loopback through SSH/Tailscale. Never automatically downgrade or strip authentication.

Built-in static hosting is `/dashboard/`; a populated user directory disables upstream auto-download. Vite relative assets and hash routing preserve refresh/navigation on `/dashboard/` and arbitrary independent static paths.

The instance roster leaves the native API and its validation unchanged. Only the active instance opens the monitoring streams. An instance switch cancels the previous session and opens the selected instance's connection form. The roster stores an endpoint binding revision separately from the existing encrypted credential slot. It is browser state and is never sent to the core. A stale endpoint binding prevents the old form or remembered request from dispatching. Only supported browsers with storage locking and encryption can remember a connection.

## Licensing and generation

Vendored proto is unmodified GPL-3.0-or-later, copyright nekohasekai / SagerNet; original notice in `proto/LICENSE.sing-box`. Generated code derives from it. Repository's existing AGPL-3.0 is preserved; GPLv3 section 13 permits combination with AGPLv3 under AGPL terms for the combined work. Distribute corresponding source, notices and both license texts. Official dashboard is also GPL-3.0-or-later: consulted for protocol only, no components/styles copied. Bun runs local Buf and protoc-gen-es pinned in bun.lock; `bun run proto:generate` needs no remote generator.

## Verification ledger

Source review verifies the contract above, not a deployed server. Runtime integration and browser results are recorded in `docs/verification.md` after execution. External VPS TLS, reverse-proxy buffering, CORS/PNA and large real workloads must be verified in the deployment environment.

Connection status: API 4 provides `closedAt` and CLOSED events plus closed history in initial snapshots. SingDeck derives Active/Closed only from those server fields; the contract has no independent Blocked flag. Rejected requests may never appear in tracking, so missing rows are not labeled blocked.

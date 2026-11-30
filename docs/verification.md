# Verification record

Implementation validation: 2026-11-17, Linux x86_64, Bun 1.4.4, Node 26.13.0, TypeScript 6.0.3, Playwright Chromium 159. CI targets Node 24 and the same Bun version. This file distinguishes mock evidence from real native Service API evidence.

## Phase 1 — Native Diagnostics

Validation on 2026-11-27 used Linux x86_64, Bun 1.4.4, official sing-box v1.14.0 release revision `0b8995879f29a9b98ee027bc17b75e101445b238`, and Playwright Chromium. The released SingDeck v0.8.1 checkout at `dfb16e8` is the comparison baseline. Browser plugin was unavailable, so browser checks used Playwright directly.

| Check | Result and scope |
| --- | --- |
| Frozen install, lint, typecheck, and production build | Pass |
| Proto and license regeneration | Pass with no generated diff. The pinned schema is unchanged. |
| Unit tests | 112 pass, including capability discovery, warning retention and redaction, request slot switching, recovery action gating, duplicate inventory rows, pending cross-stream latency history, per-tag cooldown, diagnostic terminal semantics, and cancellation. |
| Official v1.14.0 integration | 12 pass across native SDK, diagnostics and built-in hosting suites. Fixtures used loopback API, HTTP and UDP endpoints, including a local dashboard archive download. No production services were accessed. |
| Chromium desktop and emulated mobile | 28 pass in the workspace and new Phase 1 suites, including Close all gating while the Connections subscription resumes. Feature interactions use the explicit demo. Four native fixture cases skip in this run because the native binary is excluded. Connection failure and credential persistence checks are separately scoped in the suite. |
| Chromium with official v1.14.0 | 2 pass in a separate desktop-only run. Covered cross-origin diagnostics and inventory, real selector confirmation, per-tag latency cooldown, navigation and reload under the built-in dashboard, credential behavior and viewport-safe latency feedback. |

The native integration tests streamed inventory including an ungrouped direct outbound and measured network quality using a paced HTTP fixture. STUN used loopback UDP responders with and without RFC 5780 support. The suite covered a missing outbound, an in-band diagnostic failure and an abort that closed a pending core HTTP request. The pinned CLI fixture emitted a DNS deprecation in logs and returned an empty warning list. [Native integration](../tests/native.integration.test.ts) · [Diagnostic integration](../tests/diagnostics.integration.test.ts)

Additional controlled local checks against official binaries:

- `SubscribeOutbounds` on v1.14.0 returned a configured userspace WireGuard endpoint alongside a direct outbound. The endpoint row exposed its tag, native `wireguard` type and zero-valued test history. The API provides no separate endpoint field. This check used a loopback peer and exercised inventory only.
- The official v1.14.0 SFL Linux daemon returned a nonempty deprecation warning, including its version fields and migration anchor. A second unary returned an empty list, confirming drain semantics. Chromium rendered the warning, preserved it across refresh in the same core lifetime, and recovered after a managed reload with a new start time and a different warning. A same-origin production rerun delayed delivery of the new warning by 2.5 seconds. The browser made one warning request and retained its result.
- Chromium confirmed the API used HTTP/1.1. Six permanent subscriptions queued additional calls. The shared fifth stream slot allowed the warning-refresh unary to run, and retrying server-canceled subscriptions restored live monitoring after reload.
- The v1.14.0 QUIC build negotiated HTTP/3 with a loopback Caddy measurement fixture using a trusted temporary certificate. Both capacities completed with positive native values. The v1.14.0 direct outbound failed the literal-IP STUN case. The v1.14.5 official binary completed it with the same UDP fixture.
- Chromium exchanged interleaved authenticated USB-provider messages and a client half-close with the official WebSocket bridge. Missing credentials returned Unauthenticated. The server accepted an Origin outside the HTTP CORS list. The proof used an absent service tag without hardware and does not verify USB operations or production TLS and reverse proxies. [Transport notes](api-compatibility.md)
- At `ccb84bd`, Chromium 159.0.8154.6 used the production dashboard to run two separately authorized two-second quality tests against official sing-box 1.14.0/API 4. Both selected outbound tags matched the native requests and the distinct source addresses seen by a paced loopback HTTP fixture. The comparison kept both reports and matched the native capacity values of 12.7 down and 50.8 up, then 25.5 down and 67.7 up, in Mbit/s. Both idle latencies were 2 ms. The core returned zero for RPM and the interface showed it as unavailable. These are paced loopback observations.

Phase 1 trust checks verified that explicit diagnostics wait for a user action, require consent for a custom core-side destination, suppress raw RPC error details, reject nonofficial migration links, and omit the custom configuration URL from exports. Custom STUN consent covers alternate addresses or ports supplied by the server for NAT behavior discovery. Report and comparison history remain in memory. STUN reports intentionally include the external address when the user copies or exports one. Credential persistence and TLS policy retain the existing scope. Full browser/proxy compatibility, broader security review and high-volume performance remain later gates.

### Browser performance and rendering

In the final production build, initial HTML-declared JavaScript and CSS, including preloads, grew from 210,795 to 219,183 gzip bytes (+3.98%). Total emitted JavaScript and CSS grew from 330,777 to 356,471 bytes (+7.77%). These totals were measured by compressing each emitted asset separately at gzip level 9 and exclude HTML and fonts. Diagnostics and Configuration Health are lazy routes.

A prefinal candidate and the `dfb16e8` baseline were measured with Chromium 159 at 1280×800 on a Linux x86_64 2-vCPU workstation, using unthrottled loopback static hosting. The median first animation frame with **Explore demo** visible moved from 197 to 242 ms with a cold cache and from 103 to 103 ms with a warm cache. The click-to-**Connected** and Overview median moved from 471 to 312 ms cold and from 442 to 262 ms warm. Each build had 12 interleaved samples after one warmup. Host workload and timing varied, so these are local observations. Workload, long-run and real network measurements are Phase 5 gates.

Visual inspection of a prefinal candidate used desktop light and emulated mobile dark screenshots, plus 320–1440 CSS pixel checks for layout overflow. Screenshots used demo inputs without private instance data. Desktop and mobile browser tests distinguish demo interactions from real-core browser coverage.

## Phase 2 — Runtime Monitor

The official sing-box v1.14.0 Linux integration measures the received runtime counters and rate conversions. It waits across four status intervals while the lifecycle stream stays quiet, then sends SIGHUP and checks that the changed native service start time records one restart and a gap in the rate history. The mock unit tests cover the observation limits, counter resets, and gaps after late frames. Browser history is bounded to the current session.

**Clear older chart samples** removes earlier in-memory samples from the current session and keeps the newest sample. Runtime Monitor and Overview use that same buffer. Current readings, service events and stream receipt times stay in place. New samples continue to arrive through the existing stream.

**Clear service event history** empties the current session's in-memory timeline. Runtime Monitor keeps the current readings, chart samples and stream receipt times. A confirmed restart marks the prior sample as stale until the next status sample arrives, including when the restart and prior sample share a receipt timestamp. Clearing the timeline leaves that freshness check in place. Later lifecycle and status-stream events appear in the cleared timeline.

In Chromium 159.0.8154.6 on the official sing-box 1.14.0 built-in dashboard, clearing by keyboard emptied a real service event timeline while keeping the memory curve and status and lifecycle receipt times. Both subscriptions stayed live. The next status frame advanced its receipt time, and returning to Runtime Monitor showed the cleared timeline in the same session.

In a separate run with the same production build and official core, stopping the disposable loopback core after clearing added a stream interruption to the empty timeline. Restarting the core on the same endpoint produced stream recovery and core restart entries, and fresh status and lifecycle frames arrived. The same workspace retained its earlier chart without a new login.

In a local production Chromium run with official sing-box 1.14.0/API 4, **Clear older chart samples** reduced a populated memory curve to its newest marker. The visible memory and traffic readings and the exact status and lifecycle receipt times stayed the same. Both streams stayed Live. The next regular status sample extended the curve and made the action available again. The browser used one status subscription and made no mutation request in this fixture.

The chart-sample regression also clears while a newer status sample is queued for publication. The clear publishes that exact sample and leaves lifecycle events, stream state and sibling receipt times intact. Desktop and 320px mobile Demo tests separately check keyboard or touch, retained readings, new samples, the wider window and the same cleared buffer after navigating through Overview.

Overview and Runtime Monitor share a stale-data threshold of three configured Status intervals. In isolated Chromium with the production dashboard and official sing-box 1.14.0/API 4, a loopback fixture held Status frames for about 4.15 seconds on one open subscription. Overview stayed connected and kept its last readings. It showed the stale notice and labeled its traffic chart with the last observed rates. On release, fresh frames cleared the notice and restored the current rate label without opening another subscription. Desktop and 320px mobile Demo tests separately verify the retained cards, chart and recovery.

## Phase 2 — Per-connection observed rates

A production Chromium 159.0.8154.6 browser connected to the built-in dashboard on official sing-box 1.14.0/API 4 with a one-second Connections interval. An isolated TCP fixture sent 128 B up and 256 B down after the inspector opened. The first live update established the baseline and both rates stayed unavailable. The next update of 192 B up and 384 B down displayed 192 B/s and 384 B/s in that run. Reported interval fields kept their original byte values.

A zero marker and the ensuing idle period cleared the rates. A fresh update reestablished a baseline. The next one-way update showed 320 B/s up and 0 B/s down, and the confirmed close cleared both rates again. The browser used one native Connections subscription. The amounts and timings describe this loopback fixture and its browser observations. Chromium desktop and emulated mobile tests separately exercise Demo rate display, an observation gap, resumption and inspector reopening.

### Linux process metadata

At `ccb84bd`, one owned TCP fixture connection ran in isolated network and PID namespaces. The official sing-box 1.14.0/API 4 native record matched the fixture's executable, UID and user name. Chromium's Connection Inspector showed those fields and a Process route step. A matching filter returned that row, a nonmatching filter excluded it, and the one-row JSON export matched the native attributes. The core supplied neither a PID nor Android package names for this fixture, and those fields stayed unavailable in the view.

### Native connection filters and route chain

At `ccb84bd`, official sing-box 1.14.0/API 4 and Chromium 159.0.8154.6 observed three controlled loopback connections. The native attributes were TCP/IPv4 HTTP, UDP/IPv4 DNS and UDP/IPv6 DNS. Combined network, IP-family and application-protocol filters returned the expected rows or no match. Keyboard **Clear filters** restored all three. Inspector preserved the bracketed IPv6 destination from the native record. The browser used one HTTP 200 gRPC-Web Connections subscription.

In a separate controlled connection with the same build and core, an explicit inbound rule selected an outer group, an inner group and a direct leaf. The native chain ran from leaf to inner to outer, and native `outbound` identified the leaf. Inspector showed Inbound, Matched rule, Outbound chain in outer-to-leaf order, and Destination. The Outbound field identified the leaf. The core omitted `fromOutbound`, so the field displayed Unavailable. The exact rule matched one row, a different rule matched none, and clearing restored the row without opening another browser subscription.

### Inspector source lookup in Logs

Chromium 159.0.8154.6 used a production build on the official sing-box 1.14.0/API 4 built-in dashboard. Two live TCP connections shared a loopback destination and had distinct source ports. Selecting **Search logs for source address** by keyboard focused Logs search and showed the selected source's single retained start message. The source value stayed out of the URL, history state, and Web Storage. Desktop and 320px emulated mobile each passed with one worker. [Official-core regression](../e2e/native.spec.ts)

The Demo regression independently interrupts Connections and Logs while a lookup is active. Either interruption drops the lookup without disconnecting the workspace. It also checks Back and Forward, ordinary text search after editing, and a no-match result. Parser cases cover adjacent ports, destinations, quoted text, authenticated inbound messages, and native-style fixtures for WireGuard, Tailscale, OpenConnect and OpenVPN logger forms. [Demo regression](../e2e/connection-inspector.spec.ts) · [Parser regression](../tests/log-source-search.test.ts)

### Closed connection history

The **Closed** view offers an optional **Closed at** column with millisecond precision. It starts hidden, and the default remains **Start time** descending. In Chromium 159.0.8154.6 using the official 1.14.0/API 4 built-in dashboard in a loopback-only namespace, two real connections closed in reverse creation order, 146 ms apart within the same second. Both rendered timestamps matched the native milliseconds, and both close-time sort directions gave the expected order. Hiding or resetting the column, selecting **All statuses**, and clearing filters each restored the default from the close-time sort. The browser used one live Connections subscription throughout. Desktop and 320px mobile Demo coverage separately verified keyboard controls and records with close times 1 ms apart.

## Phase 2 — Native notifications

At `ccb84bd`, Chromium 159.0.8154.6 used a source-built `v1.14.0` fixture with a synthetic in-process producer. The upstream daemon observer and authenticated gRPC-Web served the notifications page in an isolated loopback-only namespace. A wrong Bearer was rejected. The browser kept two events with the same identifier and different types separate. A type-mismatched cancel affected neither. A matching cancel marked only its target canceled and read, and the other item remained unread.

Leaving the page closed the browser observer. An independent observer received a notice while the browser was away. Returning opened a quiet subscription and kept the browser's two existing records without replay. A fresh event arrived on the new subscription. The tested notification URL and shared identifier stayed out of the page. The fixture text and Bearer were absent from Web Storage and IndexedDB. Separate checks with the official release CLI verified live idle subscription and teardown on route exit.

The `ccb84bd` production build ran in headed Chromium 159.0.8154.6 in a disposable profile under Xvfb and an isolated loopback network namespace. The dashboard button opened Chromium's notification permission prompt. XTest activated **Allow** and the permission changed from default to granted. A foreground Demo STUN completion made no desktop notification request. After selecting another browser tab, a Demo network quality completion in the hidden workspace sent one SingDeck notification containing the fixed completion text to a private Linux D-Bus notification service. A new native-source Demo event arrived in the hidden workspace without an additional desktop notification. This verifies Chromium delivery to the Linux notification service.

On desktop and 320px emulated mobile Chromium, the production preview observed a simulated permission loss during a foreground Demo STUN completion. The notice remained in the workspace history and no desktop alert was constructed. Restoring browser permission and moving to the background kept alerts off until a fresh in-app opt-in. The next local notice produced one alert. The checked-in Demo regression also covers permission events, repeated enable interactions, stale prompt completion and notices accepted before opt-in. These checks simulate browser permission and visibility transitions. Browser changes that occur entirely between observations cannot be detected. [Demo browser regression](../e2e/notifications.spec.ts)

## Phase 2 — Local outbound group disclosure

At `9687377`, Chromium against official sing-box 1.14.0/API 4 used the keyboard to open one of two groups. The same group remained open after returning from Logs and from All outbounds, and the other stayed collapsed. Disconnect and reconnection in the same tab returned both groups to their initial collapsed state. Changing the group disclosure left Web Storage unchanged, and the browser sent no native mutation. The checked-in desktop and emulated mobile Demo regression also verifies temporary filtering. A separate synthetic stream sent an empty frame and then the original list, which kept the open group. After a subsequent nonempty list omitted that group, it returned collapsed when it reappeared. [Native browser regression](../e2e/native.spec.ts) · [Demo browser regression](../e2e/workspace.spec.ts)

## Phase 2 — Core log buffer and browsing

An active subscriber received a reset after an authenticated `ClearLogs` call on official sing-box 1.14.0 over loopback. Browser checks use explicit demo mode for the confirmation and cancellation flows, local-only clearing, ANSI rendering and filtered export. The core action clears the shared in-memory history after confirmation. The local action clears the current browser view. Exports are explicit local files using filtered plain text with the active API credential redacted. The scale fixture and screenshots used synthetic data outside the repository.

A local comparison used production builds on loopback with Chromium 159.0.8154.6. Each viewport received 2,505 synthetic ANSI messages across the initial burst and five append batches. Both builds retained 2,000 messages. The paged build rendered at most 200 rows and exported all 500 matches from the tested level and source filters. Older and newer controls reached the boundary pages, and Resume returned to live rows. The timings are single local observations of the isolated builds.

| CSS viewport | Initial log view before → paged | Clear search before → paged |
| --- | ---: | ---: |
| Desktop 1280 × 720 | 4,652 → 722 ms | 3,045 → 294 ms |
| Emulated mobile 320 × 700 | 4,209 → 679 ms | 4,036 → 283 ms |

## Phase 3 — Single-active instance roster

### Per-instance credential migration

The migration regression aborts the IndexedDB upgrade transaction after it starts. The legacy slot remains usable before a new explicit attempt commits. The compatibility test serves a checksum-verified v0.9.0 release on the same browser origin. It saves a legacy credential, confirms the newest build can adopt it, then exercises manual connection in the older app and restores the original credential on return to the current build. The isolated roster preserves the newer endpoint binding across the old app's roster rewrite. Configure `SINGDECK_LEGACY_DIST` with the extracted v0.9.0 release archive to repeat this check. [Browser regressions](../e2e/profile-credentials.spec.ts) · [v0.9.0 release](https://github.com/KnowSky404/SingDeck/releases/tag/v0.9.0)

The two-profile test distinguishes the single startup selection from an explicit saved connection. It exercises authentication rejection for one profile and preserves the other profile, then verifies individual Forget and site-wide Forget. Additional cases withhold the storage notification to test the native dispatch lock for an old connection form. The roster editor checks its original endpoint binding before saving. When the browser denies both persistence APIs, the workspace allows a manually entered endpoint in memory. [Credential boundaries](architecture.md#profile-and-credential-boundaries)

The one-worker Chromium regressions cover a third tab holding the Web Lock beyond the peer-read deadline. The old Status subscription stays active until the observer can read the committed binding. It then closes and the form shows the new address with an empty token input. A separate pair of regressions holds a v1 IndexedDB handle during explicit migration. A short block permits the same attempt to complete. A block through the deadline leaves the v1 record intact after the handle closes and requires a new explicit attempt. [Browser regressions](../e2e/profile-credentials.spec.ts)

Against two independent official sing-box 1.14.0/API 4 loopback cores, the production build at `28704c3` completed the v1 to v2 flow on desktop and emulated 320 px Chromium. The legacy read transaction finished before the upgrade opened. Migration sent zero daemon requests. A fresh visit restored only the last remembered instance, and explicitly restoring the other instance and disconnecting revoked only its record. After global Forget, a fresh visit sent zero daemon requests. The pinned build emitted 56 files with a sorted SHA-256 manifest digest of `9529b4bead086099e23e970595bc6e10e7fc78973c79d978e47344672726ee88`.

### Single-active roster regression

The synthetic Chromium suite uses one origin and two browser tabs to verify that Forget targets the selection current when the lock is acquired. A delayed Remember operation cannot commit after the instance endpoint changes away and back. A stale Connect or Test connection refreshes the saved address and clears the private draft before an RPC starts. Retry on a restored workspace also rechecks the current saved binding. When an endpoint cannot be written to browser storage, unrelated persisted edits leave the temporary connection and its current stream in place. Changing the active binding ends that session. These tests use an emulated 320px mobile viewport and a desktop viewport. [Roster browser tests](../e2e/instances.spec.ts) · [Profile and storage tests](../tests/profiles.test.ts)

The official sing-box 1.14.0 loopback browser suite exercises the built-in dashboard and the existing single remembered connection slot. Switching to a second roster entry without opting in preserves the independently scoped remembered connection. The slot remains usable on a fresh visit. A denied roster edit preserves the saved binding, and a successful endpoint edit prevents the previous record from restoring. [Native browser tests](../e2e/native.spec.ts)

### Bounded multi-instance overview evaluation

A standalone Chromium probe used the existing HTTP gRPC-Web client against two authenticated official sing-box 1.14.0/Service API 4 cores on distinct loopback origins. It opened one probe at a time. Each performed one `GetVersion` and read the first `SubscribeStatus` frame with a 4.5-second overall per-profile deadline, then canceled that stream. The samples reported memory, goroutines, traffic tracking and zero inbound and outbound connections. The two local version-plus-first-frame measurements were 26 ms and 13 ms.

A third loopback origin had no listener. It produced one version attempt and an unavailable result. The browser observed five RPC requests in total, two canceled Status streams and zero warning calls.

The integrated production build at `133b7df` passed on desktop and 320 px Chromium 159.0.8154.6 against two official sing-box 1.14.0/API 4 loopback cores. Active instance A stayed connected without extra RPCs. Sampling B sent one `GetVersion` and one `SubscribeStatus`, read the first frame and canceled the stream. A saved profile sharing A's origin was deferred. Canceling a held B sample stopped the request. The fixture compared browser storage and the encrypted vault before and after, including the startup selection. All digests matched. The build emitted 56 files with a sorted manifest SHA-256 of `ed87f563342a6c0a151130f4897bf36ffac86e0eaa13d3aa0d825daef8f96792`.

Synthetic browser cases cover the two-instance limit, sequential admission, incompatible API metadata, route exit, peer revocation, a hidden document before its event and a terminal Status error with surviving native streams. Unit cases use the real gRPC-Web transport against binary fixtures to verify exact locked fetch dispatch and cancellation across a delayed transport setup. [Browser cases](../e2e/instance-overview.spec.ts) · [Unit cases](../tests/instance-overview.test.ts) · [Overview acceptance criteria](native-api-enhancement-plan.md#phase-3--multi-instance-management)

## Phase 4 — Tailscale endpoint status

The stock sing-box 1.14.0/API 4 core ran in a disposable container with only loopback. Authenticated gRPC-Web reported an empty list without an endpoint and a named `NeedsLogin` endpoint with a fresh state directory, no assigned IPs and no peers. The core rejected an incorrect Bearer in both cases. The loopback control listener received no requests. The bundled SingDeck SDK and session also observed both reports, published only the projected state and canceled the detail stream on exit.

The production-preview Chromium regression uses separate synthetic gRPC-Web responses on desktop and 320 px emulated mobile. It checks on-demand subscription, configured and empty reports, unsupported status, absence of private native fields in the UI, keyboard focus and subscription cancellation. Session regressions verify that runtime and service recovery wait for compatible metadata and current status before reopening, and that a scoped credential denial cannot clear the primary credential without primary confirmation. [Browser regression](../e2e/tailscale-status.spec.ts) · [Session regressions](../tests/tailscale-status.test.ts)

### Read-only peer topology

Official sing-box 1.14.0/API 4, Headscale 0.29.8 and Tailscale 1.102.1 ran with two userspace peers, private DERP and a disjoint test MagicDNS domain. A pinned Chromium browser showed the reported self and grouped peer on desktop and 320 px, and the peer filter matched the displayed data. An independent native fixture client selected and then cleared the exit on the disposable tailnet. The browser's existing status stream observed both transitions, and leaving Settings closed it. The browser itself sent zero mutations. TLS validation remained enabled.

Synthetic browser and session checks cover private alias filtering, Unicode endpoint label collisions, shared unread actions and a 1,500-peer frame. The large frame retains current endpoint status and bounds displayed peers to 128. A response above the 4 MiB envelope limit displays a fixed error and clears stale action targets. [Topology browser cases](../e2e/tailscale-topology.spec.ts) · [Topology unit cases](../tests/tailscale-topology.test.ts)

## Phase 4 — Taildrop inbox and download

An official sing-box 1.14.0/API 4 Linux fixture ran in a loopback-only network namespace. Its named Tailscale endpoint stayed in `NeedsLogin` with zero peers while the authenticated HTTP gRPC-Web inbox stream reported one preseeded completed file. The reported name, size and modification time matched the file.

Downloading the 4,194,357-byte file returned a size frame and 258 data frames. The largest data frame carried 16,320 bytes, and the assembled SHA-256 matched the fixture file. A missing filename returned `NotFound`. In a second download, closing the client after one data frame released the core's open file handle. The file checksum stayed intact and the API remained responsive. This check covers seeded inbox listing, download and download cancellation.

### Seeded inbox deletion

A separate loopback-only fixture on official sing-box 1.14.0/API 4 seeded two completed synthetic files while the endpoint had no peers. A `DeleteTaildropFile` call with an incorrect Bearer returned `Unauthenticated` and left both files unchanged. The authenticated call named one file and succeeded. The original inbox subscription then reported one file instead of two. The target was absent on disk and a download returned `NotFound` without data. The remaining file's metadata, bytes and SHA-256 matched its pre-delete state. The API stayed responsive and the disposable fixture cleaned up its files and listener.

This check covers deletion of a completed file at the core API. The live peer receipt and inbox read-state evidence below uses an authenticated test tailnet.

### Live Taildrop read state

Official Headscale 0.29.8, Tailscale 1.102.1 and sing-box 1.14.0/API 4 ran in a disposable private container network. The two userspace peers registered through locally trusted TLS and used private DERP. The network had no public route, published ports or TUN device. Browser certificate validation remained enabled. The test retained private relay evidence for this topology.

At `88ac062`, the production build passed on desktop and 320 px Chromium. A real file sent by the peer raised the unread count from zero to one. Opening the confirmation sent zero mutation requests. Confirming sent one `MarkTaildropInboxRead` to the configured test endpoint. After acknowledgement and the subscribed zero, the dashboard displayed success. The file remained in the inbox, and browser and native downloads matched the original SHA-256. The production manifest digest was `29074ea6cd919760a868b35dc48ffd59cde099987d56c5d15acefd6fb0750c92`.

The synthetic browser cases verify stale confirmations, retaining the observed count through the unary acknowledgement, and canceling the in-flight request on a rapid route exit and return. The action is endpoint-wide across dashboards. API 4 reports the resulting count and does not provide a conditional mark operation. [Browser regression](../e2e/tailscale-status.spec.ts) · [Session tests](../tests/tailscale-status.test.ts)

### Completed-files workspace

The bundled SingDeck SDK ran against official sing-box 1.14.0/API 4 in an isolated disposable container. It observed an absent provider and completed files with exact names and Unix-second modification times on a configured provider. The download adapter validated the 4,194,357-byte checksum, accepted a zero-byte file and canceled a partial stream without changing the source. The fixture exercised an exact name with spaces and a non-ASCII character, incorrect Bearer rejection and authenticated deletion with live confirmation. The remaining file and its digest were preserved. The container exposed only loopback, and the control listener received zero requests.

Production-preview Chromium passed four synthetic completed-file browser cases with one worker on desktop and 320 px emulated mobile. They cover explicit save, hiding private fields, exact endpoint and name requests, stale confirmation and waiting for the authoritative snapshot. They also verify absent and empty reports, protection against over-limit and truncated downloads, and cancellation on route change. Unit coverage verifies bounded wire frames, byte counts, clean completion, canonical filename collisions, the deletion deadline and stale detail references. [Browser regression](../e2e/taildrop.spec.ts) · [Unit coverage](../tests/taildrop.test.ts)

### Live Taildrop receive cancellation

Stock Headscale 0.29.8, Tailscale 1.102.1 and sing-box 1.14.0/API 4 ran in a disposable private container network with no default IPv4 route or published ports. The userspace sender and receiver shared a disposable owner and used private DERP. The production browser connected to the stock daemon with certificate validation enabled and a fixture-local CA. Two stock CLI processes from the same sender held separate files in flight. The inbox reported both with positive byte counts and unknown totals.

The native API fixture used a wrong sender with the target name and the correct sender with a wrong name. Both transfers stayed active. Canceling with the observed endpoint, exact sender ID and exact filename removed the target and its partial file, and the target sender exited unsuccessfully. The other transfer remained active and completed when its input finished. Its source, on-disk file and native download matched by SHA-256.

Production Chromium at 1280×720 desktop and 320×740 mobile replayed the two active transfers. Dismissal sent zero cancellation requests. Confirmation sent one `CancelTaildropReceiving` with the exact fields observed by the native inbox. The browser and native inboxes both saw the target disappear. The target partial file was removed and the unrelated transfer completed. Its generated source, on-disk file, browser download and native download matched.

| Viewport | Unrelated file size | SHA-256 |
| --- | --- | --- |
| Desktop | 262,147 bytes | `565346d25af8756a9580806aa24147ae08410e75128c3a56564fa8a333300b0b` |
| 320 px mobile | 262,148 bytes | `0c8f55edff67405198ca1f987e96c518da7779a6d838054703dbac877713276c` |

The stock browser replay used `0301f304660b37080fc1ee10f353d14e50ece19d`, tree `224d4a473526a8857eb1e41bdc354044480a176e`. The frozen production manifest SHA-256 was `e2cceb65e79416731738f4d7365b2bb9c342df304bb7f6027c13aa75df15b0fd`. The runner observed no off-fixture browser requests, verified the manifest was unchanged, and removed its container and network.

A separate production-preview run passed all eight synthetic Taildrop cases with one Chromium worker across desktop and 320 px. The incoming cases held the subscribed update after a successful acknowledgment, verified that adjacent receives and completed files stayed available, and checked stale sender identity and rapid route exit and return. Unit cases verify that filtering a row cannot confirm disappearance and that previously observed sender IDs remain private across inbox frames. The UI treats acknowledgment and exact subscribed absence as evidence that the transfer is no longer listed. A transfer can complete before cancellation takes effect. [Browser cases](../e2e/taildrop.spec.ts) · [Unit cases](../tests/taildrop.test.ts)

### Browser storage research

In a separate loopback-only fixture, a standalone Chromium 159.0.8154.6 harness downloaded a seeded Taildrop file from official sing-box 1.14.0/API 4 through authenticated Connect gRPC-Web. The browser awaited all 258 writes to its disposable origin-private file system (OPFS) and held at most one application-owned payload chunk. Its largest chunk was 16,320 bytes. Readback in chunks of at most 32 KiB produced a SHA-256 matching the 4,194,357-byte source. A separate cancellation after the first write removed the partial local entry. The harness rejected a declared size above a configured 1 MiB cap before it consumed a data frame or created a file. These measurements cover application-held chunks and local cleanup. Browser internal buffering and real peer transfers need separate evidence. OPFS remains a research path for larger files.

An ephemeral Firefox 159.0 context and a disposable WebKit 27.2 profile backed by disk each wrote and read back 20,771 synthetic bytes through awaited origin-private storage writes. Aborting another write left a zero-byte entry that was removed. The tested ephemeral WebKit context exposed `getDirectory()` and returned `UnknownError` when it was called. These small sink checks cover browser API feasibility.

## Phase 4 — USB/IP Server status

An official sing-box v1.14.0 Linux loopback fixture returned a named, configured dynamic server with an empty device list through authenticated HTTP gRPC-Web. A fixture without the dynamic service returned an empty server list. An incorrect Bearer was rejected as Unauthenticated. Both fixtures used synthetic credentials and no attached devices.

Chromium desktop and emulated mobile opened the status view under Settings against the official configured service from a local production build. The subscription began when the view opened, displayed the service name and zero shared devices, and was canceled when the view closed. The browser checks also covered horizontal overflow. The session regression covers raw and encoded credential redaction, late-frame rejection, restoration of the Connections stream, and the distinction between an empty result and NotFound. The view regressions cover stopped and fatal services, and metadata revalidation failure before or after the first USB/IP frame. The browser regression also checks keyboard entry focuses the USB/IP heading. Real-device descriptors and hardware behavior await a device fixture. [Browser regression](../e2e/usbip.spec.ts) · [Session tests](../tests/session.test.ts)

At `c87a20a`, an isolated software fixture registered one inert synthetic descriptor with the dynamic service in official sing-box 1.14.0. Native API 4 reported the expected descriptor and interface fields, `DYNAMIC` backend and `IDLE` state. Both the raw authenticated status stream and the unmodified Chromium 159.0.8154.6 Settings view observed counts of `0 → 1 → 0` when the fixture registered and disconnected. The app displayed the shared count, kept the synthetic serial out of the page, used one status subscription and canceled it on route exit.

A follow-up ran entirely in userspace in a loopback-only Linux namespace with official sing-box 1.14.0/API 4. A software provider registered an inert device over authenticated `grpc-websockets`. A TCP client imported the device and sent one `GET_DESCRIPTOR` control request. The provider matched the request sequence and returned the expected 18-byte synthetic descriptor. The TCP completion carried the original client sequence, status `0` and the same bytes. After the client and provider closed their connections, the native device count returned to zero and the API still responded. [Linux USB/IP protocol](https://docs.kernel.org/usb/usbip_protocol.html)

A separate fixture held one software control request pending. The provider received a cancellation for the same device and control endpoint. The TCP unlink reply reported `ECONNRESET`. On the same imported device session, the next request completed with status `0` and the expected 18-byte descriptor. Clean disconnect returned the device count to zero. Browser device permissions, physical transfers and unplug behavior, and browser-provider cancellation remain separate checks.

### Software device attachment state

One authenticated API 4 status subscription on official sing-box 1.14.0 reported an empty device list, then one `DYNAMIC` synthetic device in `IDLE` after registration. A normal USB/IP import by a loopback userspace client changed the same device to `ATTACHED`. Closing the client connection returned it to `IDLE` while the provider stayed connected. Closing the provider removed it from the list. Stable and bus identities matched across all three device observations, and the API remained responsive. The fixture ran entirely in userspace with a synthetic device. Physical hardware and the `UNAVAILABLE` state still need separate verification.

The production build at `15c616b` displayed both counts in a 320 × 740 Chromium 159.0.8154.6 viewport against stock sing-box 1.14.0/API 4. Registration, attachment, client disconnect and provider removal changed the shared and attached counts from `0/0` to `1/0`, `1/1`, `1/0` and `0/0`. The page used one HTTP 200 status subscription and canceled it when leaving the USB/IP view. It displayed no device identities or descriptor data. This browser check used the isolated software device fixture. [Attached-count change](https://github.com/KnowSky404/SingDeck/pull/82)

A separate run on the same production build configured two dynamic services on distinct loopback ports. The native subscription and Chromium both kept the unaddressed service at `0/0` throughout the five shared and attached count observations for the addressed service. Only the addressed service's counts changed. One browser subscription covered both services and canceled on route exit. This completed run used one software device and one import. Earlier fixture startup and device registration attempts did not complete. Physical hardware remains a separate check.

### Bounded USB/IP operator status

An official sing-box 1.14.0/API 4 fixture with only loopback configured two dynamic services. It registered one inert synthetic device through the native provider API and imported it from a local userspace client. The authenticated HTTP status stream reported shared and attached counts of `0/0 → 1/0 → 1/1 → 1/0 → 0/0`. The other server stayed at `0/0`. The reported backend was `DYNAMIC`, the device moved between idle and attached, and the core rejected the wrong Bearer. The fixture used no hardware or USB control or data transfers.

The production-preview Chromium test uses a separate synthetic HTTP gRPC-Web server on desktop and 320 px emulated mobile. It checks state and backend counts, server isolation, suppression of identity and descriptor fields, keyboard entry, and cancellation when leaving the status view. Unit coverage verifies the 64-server projection and rejects an oversized envelope before decoding. The native software fixture establishes the dynamic backend and idle/attached behavior. Other backend values and unavailable/unknown projections use synthetic evidence. [Browser regression](../e2e/usbip-operator.spec.ts) · [Unit coverage](../tests/usbip-status.test.ts)

## Phase 4 — VPN endpoint status

An isolated official sing-box v1.14.0 Linux fixture reported named `connecting` endpoints for OpenConnect and OpenVPN over authenticated HTTP gRPC-Web. Both endpoints used userspace networking and targeted a bound loopback TCP port that accepted no connections. Certificate verification stayed enabled. A fixture with neither endpoint configured returned an empty list for each RPC, and each RPC rejected an incorrect Bearer credential. Terminal endpoint errors, tunnel establishment and authentication exchanges require separate fixtures.

On the earlier `671ec83` candidate, desktop and emulated mobile Chromium tests against the same official core displayed the reported endpoint tags and connecting states. The tests confirmed that switching protocols and leaving the view canceled the prior subscription. They also exercised Settings keyboard entry, focus restoration on return and the narrow layout. Session tests on that candidate used synthetic replies to cover bounded redacted fields, late frames, a service stop and terminal metadata revalidation. [Browser regression](../e2e/native.spec.ts) · [Session tests](../tests/session.test.ts)

## Phase 4 — WebSocket proxy and cancellation research

At `1fd28e9`, a standalone Firefox 159.0 fixture used TLS 1.3 with a disposable CA trusted in its temporary profile. Same-origin WSS through Debian Nginx 1.26.3 upgraded successfully at the proxy and official sing-box 1.14.0. The browser negotiated `grpc-websockets` and received two authenticated `SubscribeStatus` frames with native runtime values, about one second apart. Canceling the open subscription produced a clean browser close and released the upstream TCP connection. Nginx denied a request from a separate local frontend origin with HTTP 403 before any upstream request. This check covers transport and socket teardown on that loopback configuration. [Nginx WebSocket proxying](https://nginx.org/en/docs/http/websocket.html) · [Official bridge](https://github.com/SagerNet/sing-box/blob/0b8995879f29a9b98ee027bc17b75e101445b238/service/api/web_bridge_websocket.go)

A separate strict-origin loopback fixture used Firefox 159.0, TLS 1.3 and official sing-box 1.14.0/API 4. The allowlisted browser origin completed authenticated `GetVersion` after client half-close, received two live Status frames and one empty USB/IP list, and released all upstream sockets. The proxy denied a wrong or missing Origin before opening an upstream connection. An unauthenticated allowed-origin call returned gRPC status 16.

Chromium 159.0.8154.6 connected through a disposable TLS 1.3 origin gate to official sing-box in a private Headscale 0.29.8 tailnet. A 65,537-byte Taildrop send completed with a matching SHA-256 at the exact recipient. The other eligible peer's inbox stayed empty. Canceling a separate send closed the browser and upstream sockets, removed its active receiving entry and preserved the earlier file. The receiver still held 8,192 bytes of partial data five seconds later. The observed local queue peaks were 8,204 bytes in Chromium and 8,212 bytes at the relay.

Taildrop sending still needs defined partial-file recovery and sustained send and receive bounds on the intended deployment. The core limit applies per incoming message, and the browser's `bufferedAmount` measures its local send queue. Tailscale SSH needs a controlled peer to check startup, terminal errors and cleanup. Browser USB/IP provision needs an authorized device fixture to check permissions, transfer completion and removal. [WebSocket send queue](https://websockets.spec.whatwg.org/#dom-websocket-bufferedamount) · [Native capability matrix](native-api-capabilities.md#browser-bidirectional-transport)

## Phase 5 — Connections capacity baseline

The baseline uses application source `ec030fb`, Bun 1.4.4, Playwright 1.65.1 and headless Chromium 159.0.8154.6 at 1280 × 720 on a shared Linux x86_64 host with two available CPUs. The [measurement script](../scripts/measure-connection-capacity.ts) serves an isolated production-mode fixture build on `127.0.0.1:15926` and blocks browser requests to other origins. The initial reset seeds active connections and closed history. The test reads both through the status filter and observes subsequent traffic updates on active rows. The fixture build emitted 376,544 gzip bytes of JS and CSS, compressed individually.

Run `bun scripts/measure-connection-capacity.ts` after the frozen install with the pinned Playwright Chromium available. The script requires clean application source and configuration and disables Vite env-file loading during the build. The printed JSON report records application HEAD, worktree changes and SHA-256 hashes for the script and this document as measured. Only those two files had local changes in the recorded run.

All cases use one browser process and fresh contexts, with one discarded warmup and three alternating runs per in-limit workload. Timings include Playwright actions, assertions and two animation frames. Explore demo to first rows includes the startup and Connections navigation. Connected to rows starts after the workspace reports Connected, when connection data may already be available. The long-task window ends after returning from Diagnostics for every case, before the separate eight-second update observation. Heap samples use Chromium CDP without forcing garbage collection.

| Synthetic input | Retained active / closed | Explore demo / Connected to rows median | Search / clear median | Next page median | Return from Diagnostics median | First-page heap median | Longest observed task |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 799 / 201 | 401 / 197 ms | 226 / 133 ms | 118 ms | 344 ms | 12.6 MiB | 84 ms |
| 10,000 | 7,999 / 2,001 | 567 / 306 ms | 226 / 133 ms | 117 ms | 371 ms | 29.1 MiB | 236 ms |

The 12,000-record smoke retained 9,599 active and 401 closed records, showed the display-limit notice and kept the 50-row page. Its longest task was 224 ms. In one 10,000-record sample, traffic values changed during the eight-second update observation after the timed work. Heap use went from 50.1 to 45.1 MiB during that observation. These are short synthetic measurements on a shared host.

The same fixture at `0c2c67c` used Bun 1.4.4 and Chromium 159.0.8154.6 at 1280 × 720 on a shared Linux host with four reported logical CPUs. It emitted 417,664 gzip bytes of fixture JS and CSS. Each in-limit input used three samples from one browser. The 12,000-record smoke retained 10,000 records, displayed the limit notice and kept the 50-row page. One 10,000-record sample also verified that traffic kept updating for eight seconds. [Measurement script](../scripts/measure-connection-capacity.ts)

| Synthetic input | Retained active / closed | Search / clear median | First-page heap median | Longest observed task |
| --- | --- | --- | --- | --- |
| 1,000 | 799 / 201 | 228 / 154 ms | 13.7 MiB | 195 ms |
| 10,000 | 7,999 / 2,001 | 278 / 249 ms | 36.8 MiB | 310 ms |

One ten-minute follow-up at `5404626` used the same 10,000-record synthetic fixture in a foreground Chromium 159.0.8154.6 context at 1280 × 720. The initial list had 7,999 active and 2,001 closed records. At the start and each of ten one-minute checkpoints, **All statuses** retained 10,000 records and displayed 50 rows on page 1 of 200. The displayed upload counter on one mock row advanced from 12 KB to 1.7 MB. Unforced Chromium JS heap samples ranged from 34.2 to 53.2 MiB and ended at 34.2 MiB. After setup, the browser observed 131 tasks of at least 50 ms, with a maximum of 444 ms. Browser errors, failed requests and off-origin attempts stayed at zero. This single shared-host run covers bounded synthetic updates over ten minutes.

### Filter and sort cost during traffic updates

At `b93fd87`, an instrumented production-mode Demo build ran in Chromium 159.0.8154.6 at 1280 × 720 with Bun 1.4.4 and Playwright 1.65.1. The loopback-only fixture held 9,600 closed and 400 active records and displayed 50 rows. For each view, two quiet and two traffic-only 3.4-second windows alternated in fresh browser contexts. The traffic fixture published updates for the 400 active records while the closed records, filters and sort settings stayed the same. Quiet windows did no filter or sort work. Traffic windows had three or four connection table publications and one filter-and-sort pass per publication.

Median filter-and-sort time per publication was 0.8 ms in default Active, 10.6 ms in Closed sorted by close time, and 10.2 ms in All statuses with three matching search terms. Sorting took most of the Closed time. Filtering took most of the broad search time. Chromium recorded zero tasks of at least 50 ms across the twelve windows. The measured work was concentrated in large Closed and broad-search views on this shared host. This fixture did not measure native traffic or longer retention behavior.

### Native TCP connection baseline

At `ccb84bd`, official sing-box 1.14.0/API 4 served the production dashboard to Chromium 159.0.8154.6 at 1280 × 720 in an isolated loopback-only Linux namespace. The fixture opened 50 TCP flows at a time with a 100 ms pause between batches. The native subscriber and browser both reported 1,000 active connections. The browser displayed 50 rows per page, stayed on page 2 of 20 and used one HTTP 200 gRPC-Web Connections subscription.

Three controlled traffic rounds on all 1,000 sockets delivered 512,000, 1,024,000 and 2,048,000 bytes. The native stream reported 1,000 positive updates per round, with subsequent update receipts 995 and 1,000 ms apart. During a two-second update observation, unforced browser JS heap samples were 14.1 and 18.5 MiB and no task of at least 50 ms was recorded. Longer retention and higher-volume native throughput remain separate measurements.

A separate ramp used the same production build, native core, Chromium viewport and loopback isolation. At the 2,500-flow checkpoint, the native subscriber and browser both reported 2,500 active connections and the browser rendered 50 rows. The fixture stopped after opening 3,250 socket pairs when the host's available memory reached about 529 MiB, below its configured 560 MiB reserve. The fixture closed all sockets and listeners. A 10,000-flow run and traffic updates above the earlier 1,000-flow baseline remain unverified.

A `c2a9c3c` preflight for 3,000 real flows stopped before starting any listeners or opening sockets. Available host memory was 1,180 MiB, below the fixture’s 1,250 MiB start threshold for maintaining a 640 MiB in-run reserve. The previously verified 2,500 simultaneously active connections remain the highest accepted native checkpoint on this host.

A separate bounded churn run used the same production build, native core and loopback isolation. It opened and closed 10,200 TCP flows over time, with at most 400 simultaneously active. The native observer recorded distinct creation and close events for each flow. Chromium showed 10,000 retained closed records across 200 pages and mounted 50 rows on page 2. With another 200 flows active at the cap, the browser retained all 200 active records, 9,800 closed records and the 10,000-record limit notice. Once all flows closed, the dashboard again retained 10,000 closed records on the same Connections subscription. During this roughly 39-second run, unforced Chromium JS heap samples were 8.1 and 26.6 MiB, with 13 tasks of at least 50 ms and a maximum of 91 ms. These observations cover bounded connection churn and retained history. The preceding ramp measures simultaneous activity separately.

### Connections table copies between publications

A separate Chromium CPU profile of the bounded native churn sampled the connection-event reducer and garbage collection 147 times each within 427 samples in long tasks. The profile locates work in the reducer and the collector. It leaves the individual cost of copying the table unresolved.

Two paired runs compared the production build at `d700159` with the candidate that reuses the unpublished connection table between snapshot publications. Fresh Chromium 159.0.8154.6 profiles at 1280 × 720 and the pinned official sing-box 1.14.0/API 4 ran sequentially in baseline–candidate–candidate–baseline order. Each isolated loopback run opened and closed 10,200 flows, with at most 400 active at once. The test read Chromium DevTools performance counters during the workload. It then compared every one of the 10,000 retained records' keys, creation and close timestamps, and traffic totals with the independent native observer. All four runs matched, kept 50 mounted rows, used one browser Connections subscription, and sent no mutation RPC.

Median browser main-thread task time across the two runs per build went from 18.18 to 11.69 seconds. Median script time went from 4.14 to 3.88 seconds and style recalculation from 1.50 to 1.63 seconds. Tasks of at least 50 ms went from 9 to 3 in the first pair and from 7 to 0 in the second. Wall-clock durations stayed near 39 seconds under the fixed fixture cadence. Unforced heap samples varied by run. These results cover this bounded native history workload on the shared test host.

## Phase 5 — Sustained Runtime Monitor updates

At `1fd28e9`, a foreground Chromium 159.0.8154.6 context at 1280 × 720 with reduced motion ran the production build in explicit Demo mode at its default one-second interval. The shared Linux host exposed two CPUs. Seven checkpoints over 330.03 seconds stayed Live. The browser observed 330 distinct status receipt timestamps. Each of the six plotted series rendered 299 points at the final five-minute checkpoint. Switching to a one-minute window reduced each series to 60 points. Restoring five minutes returned each to 300 points.

Before switching windows, the browser observed 177 tasks of at least 50 ms, with a maximum of 113 ms. Chromium's coarse JS heap metric reported 23.4 MiB at each checkpoint. There were zero browser errors, failed requests or off-origin attempts. This single run measures foreground synthetic updates and chart bounds. Longer memory behavior, higher event rates and real-core performance remain separate checks.

### Continuous-series marker rendering

A follow-up compared `dfb3e14` and the chart marker change in alternating order, two runs per build. Source-mapped production builds used Chromium 159.0.8154.6, Playwright 1.65.1 and a 1280 × 720 foreground viewport on the shared two-CPU Linux host. Each fresh Demo context seeded the history with an accelerated clock, then resumed wall-clock speed for one-second updates and an 8.5-second CPU profile per window. Both builds showed the same four chart sizes and six series, and the status stream stayed Live. The measurements began with 300 points per series at five minutes and 60 at one minute.

Median sampled Recharts time including callees went from 1,234 to 724 ms at five minutes and from 647 to 538 ms at one minute. Its marker traversal accounted for 395 and 83 ms of baseline self time, respectively. No marker traversal time was sampled after the change. The normal production builds added 38 gzip bytes across JavaScript and CSS, including 30 in the Runtime Monitor chunk. This comparison measures continuous Demo data. The browser regression separately checks the marker and split segments around a gap. Real-core throughput and long-run memory remain separate checks.

### Chart isolation during unrelated updates

At `c2a9c3c` and with the chart change now in `b93fd87`, instrumented production-mode Demo builds ran matched 2.25-second windows in fresh Chromium 159.0.8154.6 contexts at 1280 × 720. Each run seeded 300 samples and selected the five-minute window. Three log, connection or combined publications in a window caused 12 chart renders before the change and zero afterward. All six SVG series paths stayed identical in these windows. Across the three unrelated-update workloads, median main-thread task time ranged from 121.5 to 125.5 ms before the change and from 20.3 to 22.1 ms afterward. The status-only control still rendered 12 times and changed all six paths. Switching to Simplified Chinese updated chart labels and retained the selected window. [Chart isolation change](https://github.com/KnowSky404/SingDeck/pull/77)

The matching uninstrumented `b93fd87` build ran the five-minute window for 310 seconds in foreground Chromium on the built-in dashboard of stock sing-box 1.14.0/API 4. The isolated idle core sent 310 status frames during the observation, and the browser displayed 310 receipt updates. Each of the six series held 300 points at the 300- and 310-second checkpoints. The status stayed Live and keyboard focus stayed on the Memory chart. Unforced JavaScript heap samples ranged from 19.7 to 32.0 MiB. The browser observed 31 tasks of at least 50 ms, with a maximum of 80 ms, and recorded zero page errors, write RPCs or off-origin requests. This single loopback run covers idle native status updates. Native traffic throughput and longer memory behavior remain separate checks.

## Phase 5 — Outbound inventory capacity baseline

Run `bun scripts/measure-outbound-capacity.ts` after the frozen install with the pinned Playwright Chromium available. The [script](../scripts/measure-outbound-capacity.ts) builds a disposable production-mode fixture, adds synthetic tags to the explicit demo inventory and blocks requests outside its loopback origin. The JSON report records application HEAD, worktree status, the measurement script hash and raw samples.

The initial run used source `845ce6c`, Bun 1.4.4, Playwright 1.65.1 and headless Chromium 159.0.8154.6 at 1280 × 720 on shared Linux x86_64 with two available CPUs. One browser process ran a discarded 1,000-row warmup, then three runs in fixed order from 1,000 to 20,000 rows using fresh contexts. Inventory time begins after the Outbounds navigation click and includes any wait for the **All outbounds** control. Search finds the last synthetic tag. Both timings include Playwright actions, assertions and two animation frames. Heap is sampled after the inventory renders without forced collection. The longest task is the maximum observed from before inventory selection through visible search results.

| Synthetic input | Rows rendered per page | Inventory median | Exact tag search median | Heap median | Longest observed task |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 60 | 772 ms | 110 ms | 11.7 MiB | 161 ms |
| 10,000 | 60 | 757 ms | 159 ms | 13.9 MiB | 304 ms |
| 20,000 | 60 | 1,224 ms | 229 ms | 16.7 MiB | 492 ms |

Pagination bounded mounted rows in every run. The timings varied under shared host load and cover first display and one search. Real-core throughput, repeated stream churn and multi-group scale require separate measurements.

The updated script also holds the 20,000-entry inventory for four synthetic revisions with at least two seconds between dispatches. A filter shows the one changed tag from each full snapshot. In one Chromium 159.0.8154.6 run on four shared Linux CPUs, the observation lasted 9.35 seconds. Each revision reached the filtered UI in 241–380 ms, sampled JS heap ranged from 13.8 to 31.5 MiB, and the longest observed task in that window was 170 ms. Navigating to Overview and back restored the unfiltered 60-row page in 338 ms for the return action. The instrumented fixture contained 427,144 bytes of gzipped JavaScript and CSS. These numbers cover the synthetic revision and navigation check.

One separate CPU profile used `98347c4`, the same browser, viewport and synthetic 20,000-row fixture. Outbounds navigation to visible controls took 852 ms with no task of at least 50 ms. Selecting **All outbounds** to the first 60 rows took 346 ms with a 106 ms long task. Exact tag search took 87 ms. During the inventory phase, sampled inclusive stack time was about 108 ms for React and DOM work, 37 ms for mock acquisition and Protobuf cloning, 13 ms for inventory filtering, mapping and sorting, and 1 ms for indexing. Garbage collection accounted for about 41 ms. These categories can overlap. This single observed long task was shorter than the earlier 20,000-row samples, and the profile did not attribute their long tasks or measure a real core.

### Collapsed outbound groups

Production builds used `834bdd3` as the baseline and deferred member filtering and rendering until a group was expanded in the candidate. The same explicit Demo fixture supplied 20 groups of 500 members. One Chromium 159.0.8154.6 browser at 1280 × 720 with reduced motion ran on a shared two-CPU Linux host. After one warm-up per build, three alternating pairs used fresh contexts. For each state, the settled sampling window lasted 2.66–2.74 seconds.

| Group state | Median main-thread task time before → after | Median sampled time with the Proxies chunk on stack before → after |
| --- | ---: | ---: |
| All collapsed | 502.0 → 150.9 ms | 113.4 → 5.2 ms |
| One expanded | 779.6 → 489.3 ms | 104.1 → 16.1 ms |

Across the three collapsed windows the baseline recorded 12 tasks of at least 50 ms, with a maximum of 168 ms. The candidate recorded zero. Both builds mounted zero member rows when collapsed and 500 when one group opened by keyboard. Closing it returned to zero, and an exact search showed one matching row after automatic expansion. These timings cover this synthetic group workload.

### Expanded outbound groups

At `e86ad4e` and the pagination change now on `542bf32`, two production-mode builds used the same Demo fixture of 20 groups with 500 members each. Headless Chromium 159.0.8154.6 used a 1280 × 720 viewport with reduced motion on a shared Linux host with two CPUs. After one warm-up per build, three paired runs used fresh contexts and alternating build order. The one-group state was sampled for 2.72–3.03 seconds. The keyboard interaction timing includes Playwright actions, assertions and two animation frames.

| Measurement | Before pagination | After pagination |
| --- | ---: | ---: |
| Mounted rows, one group open | 500 | 60 |
| Mounted rows, one Expand all check per build | 10,000 | 1,200 |
| Median main-thread task time in the one-open sampling window | 771.2 ms | 322.0 ms |
| Median keyboard open through visible rows | 1,155.4 ms | 262.8 ms |

Both builds mounted zero member rows while collapsed. Closing the test group by keyboard returned to zero, and an exact search found the last configured member. These performance numbers describe the synthetic Demo workload on this host. [Pagination change](https://github.com/KnowSky404/SingDeck/pull/73)

A separate native check used the uninstrumented `542bf32` production build, stock sing-box 1.14.0/API 4, and Chromium 159.0.8154.6 at 1280 × 800. The core ran inside a disposable loopback-only Linux network namespace with 1,000 configured direct members in one selector. An independent subscriber and the browser agreed on order across all 17 pages. The browser mounted at most 60 rows, found the first and last members with exact searches from distant pages, and returned to page one after clearing search. A single explicit fixture selection of the last member appeared in the native subscription and the UI. The browser kept one gRPC-Web Groups subscription, with no outside requests or generated proxy traffic.

The same native build and browser configuration handled a separate selector with 10,000 direct members. An independent subscriber matched every member in order and counted 10,001 outbounds including the selector itself. The browser traversed all 167 group pages by keyboard, mounted at most 60 rows, and showed 40 on the last page. The rows on pages 1, 2, 84, 166 and 167 matched the corresponding native order. Exact searches reached both ends of the group, and collapsing and reopening preserved the current page. In All outbounds, the browser showed 60 rows on the first page and found the last tag by exact search. At settled checkpoints the detail slot switched from Connections to Outbounds and back, while the Groups subscription remained open. The fixture generated no proxy traffic, mutation requests or outside requests.

In this single shared-host run, keyboard open to the first verified group rows took 455 ms, traversing the group pages took 12.5 seconds, and switching to the first verified inventory rows took 311 ms. Unforced Chromium JavaScript heap samples ranged from 8.1 to 21.9 MiB. These observations cover capacity and interaction on a configured loopback fixture. Native traffic churn and longer memory behavior are separate cases.

### Groups during unrelated stream updates

At `dd8313d` and `c2a9c3c`, matched instrumented production-mode builds used the same Demo fixture with 20 groups of 500 members. Both builds kept 1,200 member rows mounted. Chromium 159.0.8154.6 at 1280 × 720 ran in a loopback-only namespace on the shared two-CPU Linux host. Each build used two fresh-context 3.2-second windows per condition in alternating order. The conditions were quiet, repeated unchanged service status, Status only, Connections only, Logs only, and coalesced Status plus Connections. Group data stayed identical throughout these windows.

The baseline invoked the group list 3 times, individual groups 60 times, and member details 3,600 times per active window. The candidate invoked none of those views during the same windows. The lightweight workspace reader still processed the publications. Median Chromium main-thread task duration across the active conditions was 591.4–617.8 ms before and 26.7–33.2 ms after. Each baseline active window recorded three tasks of at least 50 ms. The candidate recorded zero. Separate fixture interactions confirmed group selection, service readiness and keyboard detail behavior. These timings measure controlled Demo updates. [Render isolation change](https://github.com/KnowSky404/SingDeck/pull/75)

The uninstrumented `c2a9c3c` build ran against stock sing-box 1.14.0/API 4 with a 1,000-member selector inside a separate loopback-only namespace. Desktop Chromium at 1280 × 800 received five decoded native Status frames over 5.34 seconds. The group card, its current-selection label, all 60 mounted member rows and the focused control kept their DOM identities. A second fixture client changed the selected outbound. The independent native stream and the browser's header and controls confirmed the update, while the page and keyboard focus stayed in place. The browser made zero mutation or off-origin requests. This check verifies live native display continuity.

## Phase 5 — High-volume core log fixture

At `c08b35a`, two fresh Chromium 159.0.8154.6 contexts used the production app with explicit demo mode and synthetic ANSI messages at 1280 × 720. A 1,000-message reset retained all 1,000 messages. The 12,000-message case applied the same reset and eleven 1,000-message appends, checking the latest displayed sequence after each batch. It retained exactly the latest 2,000 messages. The adjacent evicted sequence was absent from search. Both cases mounted at most 200 rows, showed the expected bold styling and exported one searched latest row as plain text without ANSI escapes. There were no page errors or off-origin requests.

In the 12,000-message case, browser dispatch through visible assertions took 167–329 ms per append. The live measurement window contained four long tasks with a maximum of 95 ms. The JS heap sample was 24.1 MiB without forced collection. These are single synthetic runs.

### Reproducible synthetic log capacity

Run `bun scripts/measure-log-capacity.ts` after the frozen install with pinned Playwright Chromium available. The [script](../scripts/measure-log-capacity.ts) builds a temporary production-mode app and supplies sequential synthetic ANSI messages through the explicit Demo adapter. The browser fixture permits app requests only to `127.0.0.1:15973`. Each fresh context starts with a 1,000-record reset. The larger cases add 1,000-record batches up to 10,000 and 12,000 records. The script checks the newest and older pages, the retained and evicted boundary records, exact search, and first display after switching back from Overview. One 12,000-record sample adds four paced 200-record batches and checks the new sequence and cap after each batch.

The JSON report includes the source SHA, any benchmark-file edits, script, mock source and lockfile hashes, the fixture JS/CSS gzip size, and browser and host details. It records browser action-to-render durations through two animation frames, Chromium script, style and layout metrics, long tasks and unforced JavaScript heap samples. These local Demo measurements record observed timings and short foreground stability. Native log delivery uses the separate fixture below.

At `a075901`, Bun 1.4.4 and Chromium 159.0.8154.6 at 1280 × 720 ran one warmup and two samples per input on a shared four-CPU Linux host. The fixture emitted 426,790 gzip bytes of JS and CSS. The three inputs retained 1,000, 2,000 and 2,000 records and mounted 200 rows per page. Across six measured samples, returning to Logs took 381–1,308 ms, exact search took 99–300 ms, and the longest observed task was 757 ms. The paced sample advanced to 12,800 delivered records over 8.2 seconds. Its five unforced JavaScript heap samples ranged from 12.0 to 21.7 MiB.

### Native high-volume log delivery

At `f71339b`, Chromium 159.0.8154.6 (Playwright 1.65.1, 1280 × 720) loaded the production dashboard served by official sing-box 1.14.0/API 4 in a Linux loopback-only network namespace. The fixture opened and closed owned TCP connections in waves of eight. An independent native observer and the browser's decoded gRPC-Web response contained the same ordered live log sequence. The 200-connection checkpoint delivered 1,000 live records in 1.205 seconds. The 2,000-connection checkpoint delivered 10,000 in 11.493 seconds. Three initial reset-history records were counted separately.

The Logs view rendered 200 rows on its oldest and newest retained pages. Its complete plain-text export matched the latest 2,000 records from both observers and confirmed the adjacent eviction boundary. The export used browser receipt times. The browser used one HTTP 200 log subscription and made no mutation requests. With CDP response capture enabled, the 11.895-second delivery and quiet window recorded no tasks of at least 50 ms. This was one paced loopback run. Sustained logging and long-run memory behavior remain unmeasured by this fixture.

### Five-minute native Logs run

At `d4ee7f2`, Chromium 159.0.8154.6 (Playwright 1.65.1, 1280 × 720) loaded the production dashboard from official sing-box 1.14.0/API 4 in an isolated loopback namespace. The fixture completed 3,200 owned TCP connections over 300.021 seconds in waves of eight, with at least 750 ms between waves. The browser's decoded gRPC-Web response and an independent subscriber matched all 16,000 live log records in order. Initial reset history was counted separately. At each one-minute checkpoint the page retained 2,000 records, mounted 200 rows and showed the latest matching message. One browser Logs subscription stayed open throughout.

Chromium's sampled JavaScript heap was 11.5, 12.6, 11.5, 13.3 and 15.3 MiB at the successive checkpoints, without forcing collection. With CDP response capture active, the page recorded no tasks of at least 50 ms during this run. This observation covers one paced desktop loopback run. Memory behavior over longer periods remains unverified.

## Phase 5 — Local browser and HTTPS compatibility

CI runs Chromium on desktop and with a mobile device profile. These local desktop Linux smoke checks use production builds and Playwright 1.65.1. [CI browser configuration](../playwright.config.ts)

- At `7a56518`, Firefox 159.0 and WebKit 27.2 each used Demo logs in a disposable desktop context. Copy and Export were disabled during the search transition, and the downloaded file and the text passed to the clipboard API each contained exactly the matching row after the search settled. The clipboard was captured in memory. Firefox ran in an isolated loopback namespace after its content process exited in the workspace sandbox. Both runs reported zero page errors or cross-origin requests.
- At `bcb7ee85`, Firefox 159.0 (revision 1572) and WebKit 27.2 (revision 2388) each loaded 19 assets from a static `/preview/` mount and rendered 28 Connections rows after explicitly starting Demo. Reload preserved the route URL. Starting Demo again restored access to the route. Both engines also connected over cross-origin loopback HTTP to official sing-box 1.14.0. The core rejected an incorrect Bearer token and accepted the valid test token on API 4. Remember was off by default. Explicitly enabling it restored the Logs route after reload. The token was absent from localStorage and sessionStorage. Both engines recorded zero page errors and zero failed asset requests.
- At `16a4ac58`, the same Firefox build negotiated TLS 1.3 for `/preview/` and the separate API origin. Caddy 2.11.9 forwarded API calls to official sing-box 1.14.0 over loopback HTTP. CORS allowed the configured origin to send `Authorization` and the gRPC-Web headers, and omitted the allow-origin header for an unapproved origin. Authenticated `GetVersion` and `SubscribeStatus` each returned HTTP 200 over gRPC-Web. Runtime reported the status stream as Live and its last-received timestamp advanced on the next frame. The page reported zero runtime errors.
- At `07cda9c`, Linux WebKit 27.2 reached a separate HTTPS API origin through Caddy 2.11.9 and stock sing-box 1.14.0/API 4. TLS 1.3 used a disposable CA in an isolated trust bundle. The approved frontend origin passed preflight, authenticated `GetVersion`, and received three advancing runtime receipts on one HTTP 200 gRPC-Web status stream. The unapproved origin sent one preflight and zero RPC POSTs at Caddy. WebKit reported the expected CORS rejection, and the app showed its connection guidance. The completed run had zero unexpected page errors, off-fixture requests or write RPCs. The disposable token was absent from browser storage, page text and URLs. This check covers Linux desktop loopback HTTPS and configured origins. Physical Safari and browser private-network grants remain separate checks.
- At `845ce6c`, Chromium 159.0.8154.6 loaded `/dashboard/#/runtime-monitor` from official sing-box 1.14.0 through a disposable OpenSSH 10.0p2 loopback forward. It inferred the forwarded origin, the core rejected an incorrect Bearer, and valid credentials reached API 4. Runtime reported the service and status streams as Live, and the displayed last-received timestamp advanced. Reload preserved the route and cleared the unremembered token. The browser reported zero page errors and zero requests outside the forwarded origin. The forwarded HTML matched the production candidate byte for byte. The SSH server required the disposable public key, preserved pre-authentication isolation and permitted only the API forward. The client pinned the temporary host key. Closing SSH closed the forwarded listener while the loopback core remained reachable. Temporary credentials, server and browser processes, and listeners were cleaned up.
- At `b93fd87`, Firefox 159.0 (revision 1572) loaded the byte-identical production HTML from stock sing-box 1.14.0/API 4 through OpenSSH 10.0p2 local forwarding. A wrong pinned SSH host key was rejected, and the forwarded listener stayed closed. With the correct host key, Firefox inferred the forwarded origin, authenticated `GetVersion` and showed two new runtime receipts about one second apart on one HTTP 200 gRPC-Web status stream. Reload kept the runtime route, cleared the unremembered token and made no native request. The browser reported zero errors, off-origin requests or write RPCs. Stopping the tunnel closed the forward while the core remained reachable in the isolated loopback namespace. The two SSH ends shared that namespace. Remote VPS access and network latency remain separate checks.

Firefox required an approved exception to the workspace execution sandbox to start its content processes. Firefox's own content sandbox and certificate validation remained enabled. The HTTPS test CA was trusted only in a disposable NSS profile. A fresh profile rejected both HTTPS origins with `SEC_ERROR_UNKNOWN_ISSUER`. Remote native API TLS deployments and physical mobile devices still need validation. The public Pages loopback test below covers Chromium's current permission behavior. [Browser security and deployment](api-compatibility.md#browser-security-and-deployment) · [Independent static hosting](deployment.md#b-independent-static-hosting)

### Web Locks and IndexedDB contention

At `ccb84bd`, fresh desktop Linux runs in Firefox 159.0 and WebKit 27.2 used Playwright 1.65.1 with the official sing-box 1.14.0/API 4 built-in loopback dashboard. One same-origin tab held the Web Lock while another attempted to restore a remembered connection. Each engine showed one held and one pending lock. The restoring tab made zero native requests during the 232 ms observation before release. After release, it restored the requested Runtime Monitor route and received fresh status data.

The opt-in IndexedDB record contained encrypted data and a nonextractable AES-GCM key. Web Storage contained no plaintext token. **Disconnect** removed the record. A fresh tab then showed an empty token field and made zero native requests during the observation. These checks cover restore and disconnect in the tested desktop engines.

### Official sing-box 1.14.5 built-in dashboard

At `dfb3e14`, Chromium 159.0.8154.6 opened the production build from the built-in `/dashboard/` of official sing-box 1.14.5 Linux amd64 (revision `a6844a780`). The 38 production files matched the merged build, and the core served the expected HTML byte for byte. The app inferred the loopback API origin, accepted the disposable Bearer on API 4, showed the Running service, and received two successive Runtime Monitor status frames. It displayed the configured selector and its selected and alternate nodes. Settings displayed the configured dynamic USB/IP service with zero devices and canceled that subscription on route exit.

The five observed native gRPC-Web methods returned HTTP 200. The browser reported zero page errors and zero off-origin requests. This loopback smoke covers the listed paths on 1.14.5. The pinned integration baseline remains 1.14.0. [Official 1.14.5 release](https://github.com/SagerNet/sing-box/releases/tag/v1.14.5)

### Nginx streaming and reconnect

At `88cf309`, Firefox 159.0 opened the production `/preview/` mount over TLS 1.3 through Debian Nginx 1.26.3 (`1.26.3-3+deb13u11`). Nginx forwarded same-origin requests to official sing-box 1.14.0 over loopback. The browser trusted a disposable CA only in its temporary profile and verified the server certificate. It authenticated against API 4 and received three successive runtime frames on one stream. Stopping the core interrupted the stream. After restart, the app ran another version check, returned to Connected and Live, and received two successive frames on a second HTTP 200 gRPC-Web subscription. The browser recorded zero page errors or off-origin requests.

At `c2a9c3c`, Linux desktop WebKit 27.2 (revision 2388) and Playwright 1.65.1 opened the same-origin `/preview/` production build through Debian Nginx 1.26.3 over TLS 1.3. A fresh run rejected the untrusted certificate. A private mount namespace added the disposable CA to a copy of the trust bundle with browser certificate validation enabled. The host trust bundle kept its original checksum. Authenticated `GetVersion` returned HTTP 200 from stock sing-box 1.14.0/API 4. One HTTP 200 gRPC-Web `SubscribeStatus` stream delivered three frames, with receipt intervals of 995 and 1,001 ms. The browser reported zero errors, write RPCs or off-origin requests. This check covers desktop same-origin HTTPS and live status.

At `b93fd87`, the same WebKit and Nginx versions served the production `/preview/` build over TLS 1.3 with hostname validation. A trusted-CA request using the IP literal failed the certificate name check. Stopping the stock sing-box 1.14.0/API 4 process closed its listener while Nginx stayed available. Runtime Monitor showed Reconnecting and Interrupted, marked its data stale, and retained the last receipt time. After a new core process started on the same port, the unchanged page issued another authenticated `GetVersion` and opened a second HTTP 200 gRPC-Web status stream. Two new receipts arrived about one second apart, cleared the stale state and returned the stream to Live.

In the completed run, the browser recorded four canceled reads during reconnection and zero unexpected browser or HTTP errors, off-origin requests or write RPCs. The disposable credential was absent from Web Storage, page text and URLs, and the host trust bundle was unchanged. The earlier run established transport recovery. Physical Safari devices and longer outages remain separate checks.

At `15c616b`, Linux WebKit 27.2 and Nginx 1.26.3 repeated the loopback HTTPS check with an independent authenticated `GetStartedAt` observer. Restarting only Nginx kept the stock core process and its startup marker unchanged. The dashboard recovered live status and recorded no core restart. Replacing the actual sing-box 1.14.0/API 4 process while Nginx stayed available changed the marker. An independent RPC and the browser agreed on the new value. Runtime Monitor showed exactly one restart event with the matching start time, and live data resumed on a new authenticated HTTP 200 stream. Five WebKit connection-termination messages matched the deliberately closed read subscriptions. The browser made no off-origin or write requests.

In a separate authenticated gRPC-Web probe against the same proxy and core, `proxy_buffering off` delivered four frames within 3.5 seconds. With response buffering enabled, the connection opened and stayed open without delivering headers or frames during that window. This comparison used one loopback Nginx configuration and a one-second status interval. [Nginx response buffering](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_buffering)

### Shared native detail recovery

At `e4d1879`, production browser checks against the stock sing-box 1.14.0 Linux AMD64 dashboard and API 4 used Playwright 1.65.1 Chromium on desktop and at 320 px with one worker. The fixture ended the first Status stream and held the following requests in order. The Notifications route sent its first `SubscribeNotifications` request after `GetVersion` returned and the replacement `SubscribeStatus` delivered a live frame. The same run covered the connection reset gate for export and close, real loopback traffic, VPN detail switching and USB/IP status. All eight browser cases passed. Isolated official-core SDK runs passed all 15 native and diagnostics cases.

Synthetic timing tests also held or invalidated readiness just before request dispatch, replaced the selected route, delayed metadata, and delivered a buffered Status frame after its watchdog had canceled the attempt. The test that holds an aborted reader open checks both an initial Status attempt and one that already recovered. In both cases a route change waits until the replacement subscription delivers a valid Status frame. With reconnect disabled, the wait ends without a request. Other cases cover incompatible and denied versions, healthy detail capture and connection freshness while the service is idle. Remote hosting and physical mobile acceptance remain separate.

Holding the watchdog-aborted Status reader open also verifies immediate Taildrop inbox invalidation on the open route. Synthetic files cover delete and download rejection, cancellation of a running transfer, and discarding a prepared save. The same route reopens after compatible recovery and receives a fresh inbox. The connection checks verify current export and single, filtered and all-connection close stay unavailable until the replacement reset.

### Published GitHub Pages baseline

Chromium 159.0.8154.6 loaded the public `/SingDeck/` mount with browser certificate validation and TLS 1.3. The browser's 15 distinct HTML and asset responses matched the published `v0.8.1` ZIP byte for byte. Explicit Demo reached Connections, and reloading `/SingDeck/#/connections` kept the hash in the address bar while returning to the entry screen. Choosing Demo again opened Overview as configured in `v0.8.1`. No page errors, failed requests or off-origin requests were observed. The Pages deployment run succeeded for `v0.8.1` (`dfb16e8`), and the `v0.9.0-pre.1` run published the archive with the deploy job skipped. The next check covers browser permission for a loopback native API from this deployed baseline. [Public dashboard](https://knowsky404.github.io/SingDeck/) · [Stable deployment](https://github.com/KnowSky404/SingDeck/actions/runs/45726481221) · [PRE archive run](https://github.com/KnowSky404/SingDeck/actions/runs/45956326830)

The `v0.9.0` tag, main CI and successful Pages deployment each verified `203701b`. Both release ZIPs passed the published checksum. All 48 files in the archive matched the accepted production preview and the independently fetched public Pages files. Managed desktop Chrome reached the public Demo, showed `0.9.0`, and switched the Traffic Analytics table from Domain to Outbound. The matching local production artifact passed Demo and official-core loopback browser checks on desktop and 320 px mobile Chromium. The public check used Demo data. [Stable release](https://github.com/KnowSky404/SingDeck/releases/tag/v0.9.0) · [Main CI](https://github.com/KnowSky404/SingDeck/actions/runs/46328778103) · [Pages deployment](https://github.com/KnowSky404/SingDeck/actions/runs/46329544091)

### v0.10.0 hosting and installation preflight

The 56-file production build from `4af8410` matched the published `v0.10.0` ZIP byte for byte. Both release archives passed `SHA256SUMS`. The archive SHA-256 was `5111b2996589deb2750f57ca898a90812434b8282d865501089165605208862d`. The deployed Pages HTML matched the archive. [Stable release](https://github.com/KnowSky404/SingDeck/releases/tag/v0.10.0) · [Main CI](https://github.com/KnowSky404/SingDeck/actions/runs/46355846450) · [Pages deployment](https://github.com/KnowSky404/SingDeck/actions/runs/46356724137)

All 56 public files matched the release archive over verified HTTPS. Managed Chrome opened Pages, displayed `Dashboard version v0.10.0` in About and reached the simulated Overview in Mock mode. A separate pinned Chromium replay of the verified public files exercised those steps at desktop and 320 px, checked the install manifest scope and observed zero off-mount or native daemon traffic. [Public dashboard](https://knowsky404.github.io/SingDeck/#/)

Isolated Chromium 159.0.8154.6, Firefox 159.0 and Linux WebKit 27.2 used the release files in the built-in dashboard of official sing-box 1.14.0/API 4 over loopback TLS 1.3. Each rejected a hostname mismatch, subscribed to live Status, and revalidated version and resumed Status after the core restarted. Reload preserved the hash and cleared the unremembered token. Browser certificate validation remained enabled. The network namespace permitted loopback only. The fixture recorded zero page errors, write RPCs and off-origin requests.

All three engines passed independent Demo hosting checks at desktop and 320 px. The checks covered the `/SingDeck/` and `/preview/` mounts, relative assets, install manifests and scoped reload. Headed Chromium installed the dashboard, launched it in a standalone window, rejected a launch outside its scope and uninstalled it. Desktop OS launcher integration, physical mobile installation, target reverse-proxy behavior and remote browser network permission remain separate acceptance items.

### v0.10.0 synthetic capacity replay

The connection and outbound measurement scripts ran from a clean tree with the `v0.10.0` application sources and the hosting record above. Both built disposable synthetic Demo fixtures using Bun 1.4.4 and Chromium 159.0.8154.6 at 1280 × 720 on a shared Linux x86-64 host with four available CPUs. The connection fixture emitted 423,113 bytes of gzipped JavaScript and CSS. Each script ran three samples per standard input after one warm-up.

| Workload | Synthetic input | Mounted rows | Median time to visible rows | Median sampled JS heap | Longest task observed |
| --- | ---: | ---: | ---: | ---: | ---: |
| Connections | 1,000 | 50 | 501 ms | 15.8 MiB | 149 ms |
| Connections | 10,000 | 50 | 325 ms | 36.3 MiB | 264 ms |
| Outbounds | 1,000 | 60 | 599 ms | 11.9 MiB | 0 ms at the 50 ms observation threshold |
| Outbounds | 10,000 | 60 | 657 ms | 15.8 MiB | 138 ms |
| Outbounds | 20,000 | 60 | 726 ms | 16.9 MiB | 177 ms |

Connection timing starts at navigation after Demo reaches Connected. Outbound timing starts after Outbounds navigation and measures opening All outbounds, including any wait for that control. In the single 12,000-connection overflow case, 10,000 records were retained and 50 rows mounted after 546 ms. The visible limit warning and retained count matched the fixture. These results measure a local synthetic workload on this release. [Connection benchmark](../scripts/measure-connection-capacity.ts) · [Outbound benchmark](../scripts/measure-outbound-capacity.ts)

### Public Pages to a loopback native API

Full headless Chromium 159.0.8154.6 loaded the actual `v0.8.1` Pages mount over TLS 1.3. Each of three fresh cases received the verified release HTML. A disposable official sing-box 1.14.0 listener used loopback HTTP and allowed CORS only for the Pages origin. Web security and certificate validation used stock settings. The temporary root fixture disabled Chromium's Linux process sandbox.

With the loopback permission left at its default prompt state in headless Chromium, and with an explicit per-origin denial in a second case, the ordinary CORS preflight returned HTTP 204. Chromium blocked the subsequent `GetVersion` POST with `LocalNetworkAccessPermissionDenied`, and the app could not verify the core. An explicit per-origin loopback grant in a third case let the core reject an incorrect Bearer with gRPC code 16 and accept the correct Bearer on API 4. The app reached Connected, rendered a numeric memory reading, and received three data events on an HTTP 200 native status subscription.

The grant case also emitted DevTools permission audit entries for RPCs that completed successfully at the network and app levels. No requests outside the two test origins or browser page errors were observed. None of the cases used legacy PNA preflight headers.

Two fresh headed Chromium 159.0.8154.6 Linux profiles also received the verified `v0.8.1` Pages HTML over TLS 1.3 and showed the browser's **Access other apps and services on this device** prompt. Selecting **Allow** verified the loopback official sing-box 1.14.0 on API 4, connected and received three native status data events. Selecting **Block** in the other profile left the app unable to verify the core. The CORS preflight returned HTTP 204, but Chromium reported `LocalNetworkAccessPermissionDenied` for the `GetVersion` POST. Both profiles used standard web security and certificate validation. These observations cover the published stable build and desktop loopback. The current candidate, LAN addresses and mobile browsers still need separate verification. [Public dashboard](https://knowsky404.github.io/SingDeck/) · [Chrome Local Network Access guide](https://developer.chrome.com/docs/modern-web-guidance/guides/security/local-network-access)

### Clipboard permissions

At `88cf309`, isolated Chromium 159.0.8154.6 contexts opened the production build over loopback. With clipboard permissions granted, **Copy domain** in the Demo Connection Inspector wrote the exact fixture value to the browser clipboard. A fresh context served `Permissions-Policy: clipboard-write=()`. Chromium reported the permission as denied, the inspector showed **Clipboard unavailable**, and the Connections JSON export still downloaded all 28 demo records. This check used the browser's Clipboard API and synthetic Demo data.

### Content Security Policy smoke

At `f28375e`, Chromium 159.0.8154.6 loaded the production app from static `/preview/` with a test response header using `default-src 'none'`, same-origin scripts, styles, images and fonts, and `connect-src` limited to the exact loopback API origin. The app connected to official sing-box 1.14.0 on API 4, rendered the runtime charts and reported a Live status stream with no browser errors or policy violations. A separate loopback destination was blocked by `connect-src` before its listener received a request. This check covers the Runtime Monitor path with a host-managed header. [CSP connect-src](https://www.w3.org/TR/CSP3/#directive-connect-src)

### Installability research

At `88cf309`, Chromium 159.0.8154.6 ran a disposable manifest prototype alongside the unmodified production build on loopback. Relative `start_url` and `scope`, the default start URL as app ID, and local 192px and 512px icons yielded separate launch identities under `/dashboard/` and `/preview/`. The regular temporary profile reported `no-manifest` for the baseline and zero Chromium installability diagnostics for the prototype at `/preview/`. All four mount and variant combinations loaded scoped resources and preserved the Connections hash on reload. The prototype loaded under `manifest-src 'self'`. A `manifest-src 'none'` control blocked the manifest before a request. No Service Worker registrations or CacheStorage entries were observed. [Web App Manifest identity](https://www.w3.org/TR/appmanifest/#id-member) · [Chrome installation criteria](https://developer.chrome.com/blog/update-install-criteria)

A follow-up reused the `88cf309` `/preview/` prototype in headed Chromium 159.0.8154.6 under Xvfb, with a disposable Linux profile and isolated desktop directories. Chromium's DevTools PWA commands registered the exact `/preview/` app identity and created a Linux desktop shortcut. An explicit launch outside the registered scope was rejected. After selecting standalone display mode through DevTools, the manifest start URL opened in a separate Chromium window and matched the standalone display-mode query. Uninstall removed the identity and shortcut, and a subsequent launch was rejected.

The experiment used the browser's install, launch and uninstall commands with a prototype manifest. It observed no service worker, CacheStorage entries, external requests or page errors. The interactive production-build check is recorded below. [DevTools PWA commands](https://chromedevtools.github.io/devtools-protocol/tot/PWA/)

The installable production candidate includes `manifest.json` and two PNGs derived from the unchanged project favicon. Compared with `269e6ff`, only `index.html` changed among the 38 existing output files. Headed Chromium 159.0.8154.6 under Xvfb parsed distinct identities and launch paths for `/` and `/preview/` in one disposable profile. Both PNG sizes decoded. DevTools installed both apps, and after setting standalone mode they opened separate windows at their own start URLs. The `/preview/` app rejected a launch outside its scope. Uninstall removed each registration and desktop shortcut without removing the other app. No service worker or CacheStorage entries were observed on the pages or after launch.

Chromium desktop and emulated mobile tests verify the production manifest, including its mount-relative icon URLs and the absence of application caches and service-worker registrations after opening Demo. The Playwright Pixel 7 profile also parsed the correct manifest and decoded both sizes at both mounts.

The 41-file production build for `0dfedf6` passed interactive installation in Chromium 159.0.8154.6 at the loopback `/preview/` mount. In a disposable Linux profile under Xvfb, Chromium's address-bar **Install** control opened the native prompt. After confirmation, **Open tab in app** opened SingDeck in a separate standalone window. The manifest identity, start URL and scope all resolved to `/preview/`. **Explore demo** opened Overview in Mock mode. The page reported zero service-worker registrations and CacheStorage entries. Confirming **Uninstall** from the app title bar closed the window. Desktop launcher and physical mobile installation remain separate checks.

Official sing-box 1.14.0 downloaded a root-layout ZIP over loopback and extracted all 41 files from the candidate byte for byte. The core redirected `/dashboard` to `/dashboard/` and served the manifest as `application/json` and both icons as `image/png`. A fresh regular Chromium profile parsed the built-in mount as the manifest identity, scope and start URL with zero installation diagnostics. The browser authenticated on API 4, observed live service and runtime streams, and received three data events on the native status stream. Reload kept the route and showed the unremembered entry form with an empty Bearer field. The profile had no service worker or CacheStorage entries.

On the same candidate, Firefox 159.0 and WebKit 27.2 opened explicit Demo at `/preview/` and rendered all 28 Connections rows under both CSP controls. With `manifest-src 'self'`, WebKit sent a native manifest request and received HTTP 200. With `manifest-src 'none'`, it produced a policy violation before sending the request. Firefox resolved the same-origin manifest link and made no manifest request in either desktop run.

The 54-file build at `e8c099d` passed six loopback hosting checks in the Playwright 1.65.1 Linux image with only a loopback interface. Chromium 159.0.8154.6, Firefox 159.0 and WebKit 27.2 each loaded `/SingDeck/` at 1280 × 720 and `/preview/` at 320 × 740 under a scoped CSP. All six resolved the mount-relative manifest and decoded both icon sizes, opened explicit Demo, moved keyboard focus to the updated Traffic Analytics result, and kept the URL through reload. The browser contexts emitted no application errors or off-origin requests and reported zero service worker registrations and CacheStorage entries. This run exercised Linux browsers in desktop and mobile-sized viewports. Physical installation and target network access have separate acceptance.

The 55-file `2350f21` production preview passed the same six checks. A separate headed Chromium 159.0.8154.6 run used the browser's DevTools PWA handler to install and launch `/preview/` in a standalone window, open Demo, reject a launch at `/SingDeck/`, then uninstall. It used a disposable profile and verified zero service worker registrations and CacheStorage entries. The 56-file `0c2c67c` build repeated all six browser checks and the install cycle. OS desktop shortcut integration and physical mobile installation require their target environments. [DevTools PWA commands](https://chromedevtools.github.io/devtools-protocol/tot/PWA/)

Runtime Monitor and the Overview Traffic activity chart offer 1, 3 and 5 minute history windows for the current visit. Both start with the configured profile window. Display settings can choose a preferred native landing page. On the first verified native workspace entry, an empty hash uses that preference. An explicit hash takes priority, and Demo starts on its explicit Overview route. The fallback is Overview. Returning to an earlier blank history entry follows the normal Overview route. The landing-page preference is stored separately from the exported display settings. Runtime history is bounded and held in the active session. Distinct manifest identities on one origin still share that origin's storage boundary. [Runtime Monitor](../src/features/dashboard/runtime-monitor.tsx) · [Overview](../src/features/dashboard/page.tsx) · [Architecture](architecture.md)

### Current Phase 5 acceptance candidate

The archived baseline production candidate uses main commit `17cfb0040ee7aa4df72392669ad458b7f10b99bd`, tree `d3c53aff4f8c6fe1d6803fc200f6fa507b30cf49`, Bun 1.4.4, Node 24.22.3 and the checked-in lockfile. Main CI passed the full workflow. The baseline candidate uses package version `0.10.0`. [Main CI](https://github.com/KnowSky404/SingDeck/actions/runs/46372525249) · [Candidate gates](development.md#candidates-and-publication)

The ZIP has 56 files at the static root. Its SHA-256 is `9abf36d6361da2672da13c464e4e58a57723170e85b9378bc763a09005049056`. The sorted SHA-256 file manifest with `dist/` paths has digest `affc89cbf2119213feb5560800fd340705dfd1d4e53a68d60d2f251b82d87c8a`. ZIP extraction preserved every file byte for byte, including the install manifest, icons and license notices. An isolated official sing-box 1.14.0 core downloaded this exact ZIP and served all 56 matching files under `/dashboard/`. The production assets also match the verified `7696330` build, so measurements from that artifact apply when their test inputs are equivalent.

| Candidate check | Verified locally |
| --- | --- |
| Build and source checks | Frozen install, typecheck, zero-warning lint and production build passed. All 377 unit tests passed. Production and full Bun dependency audits reported zero advisories for the frozen lockfile. The exact main CI also reproduced the generated schema and license notices. |
| Workspace browser regressions | One-worker Chromium at desktop and 320 px passed 157 production-preview cases. Five desktop-only cases were skipped on mobile. The tested flows include export and close actions, Logs copy and export, outbound selection, charts, preferences, explicit Demo, and credential migration from the verified v0.9.0 release. Eighteen cases that inject source-level fixture streams passed separately under the development server. |
| Stock native SDK and browser | Official sing-box 1.14.0/API 4 passed 16 SDK tests. One-worker Chromium passed 14 browser cases at desktop and 320 px, including traffic and reset recovery, exact source-to-Logs lookup, built-in hosting, USB/IP and VPN status. Four desktop-only scenarios ran on desktop and skipped their mobile duplicates. |
| Loopback HTTPS and desktop install | Chromium 159.0.8154.6, Firefox 159.0 and Linux WebKit 27.2 passed all 12 combinations of `/SingDeck/` or `/preview/` and 1280 or 320 px with trusted loopback TLS 1.3. They loaded the intended relative manifest and icons, ran explicit Demo and kept the route through reload. An incorrect certificate hostname was rejected. Headed desktop Chromium used DevTools commands to install the `/preview/` app, open it in a standalone window and uninstall it. No system launcher shortcut was observed in that environment. |
| Synthetic capacity | Connections exercised 1,000, 10,000 and 12,000 inputs, retaining at most 10,000 with 50 mounted rows. Logs accepted 12,800 paced messages, retaining 2,000 with 200 mounted rows. Outbounds exercised 20,000 entries and replacements with 60 mounted rows. A slower first 20,000-entry sample varied between runs and did not reproduce consistently on the same host. [Connections script](../scripts/measure-connection-capacity.ts) · [Logs script](../scripts/measure-log-capacity.ts) · [Outbounds script](../scripts/measure-outbound-capacity.ts) |
| Sustained native Runtime Monitor | The byte-equivalent `7696330` production artifact ran 305.266 seconds at 1280 px on the official loopback core. The browser and independent observer matched 4,976,640 cumulative bytes in each direction. A deliberate browser stream interruption was followed by `GetVersion` and a replacement Status subscription, with fresh data within 2.380 seconds. A separate 24.450-second replay at 320 px confirmed the same recovery sequence. |

The archived baseline had an open P2 from the independent native Logs review. The corrected projection and its acceptance are recorded below.

#### Native Logs credential privacy follow-up

The repair at `95c87fa7a0bd8979ae4644c7e485fc7c6758e308` screens the authenticated Logs projection before the app retains its display and export text. The comparison covers display-equivalent formatting and checks the retained length boundary. Both retained fields discard direction controls. Ordinary log text, ANSI styling and source search follow the existing interface.

One-worker Chromium at 1280 and 320 px passed Overview and Logs rendering, clipboard reads and exact downloaded text. The fixture used the built-in dashboard, real authorization and Status from official sing-box 1.14.0/API 4. A controlled synthetic log frame supplied the privacy cases. The test checked the exact outgoing disposable Bearer bytes and verified ordinary styled text and spacing. Separate real loopback cases confirmed exact source-to-Logs lookup at both widths. The 56-file `dist/` manifest had SHA-256 `b2eb9d4699805afccd2e2fc8c2939fa4c1425df7c759889b739ca07905031aba`. [Browser regression](../e2e/native.spec.ts) · [Projection tests](../tests/ansi.test.ts)

#### Manual acceptance handoff

The corrected local candidate uses main commit `ba28b5ae5aa0548870ad3f5d6b6cb325aba255d2`, tree `65e5f0dfbd6ba8a31418ce958f74c62ad309fcac` and package version `0.10.0`. Full main CI passed. Its build matches the native Logs privacy follow-up above byte for byte, closing the P2 in the baseline. The local ZIP SHA-256 is `bc7368cde8558bdd4b604b94449c46dfbc4e642bd0d2d48d732e0bbe52c46d34`. The 56-file `dist/` manifest SHA-256 is `b2eb9d4699805afccd2e2fc8c2939fa4c1425df7c759889b739ca07905031aba`. Official sing-box 1.14.0 downloaded this exact ZIP in a loopback fixture and served all 56 matching files at `/dashboard/`. [Corrected main CI](https://github.com/KnowSky404/SingDeck/actions/runs/46390693071)

Once the release archive is available, verify `singdeck-v0.11.0.zip` against its published `SHA256SUMS`. Use that archive, or a deployment verified against its contents, for the pending [Android](#physical-android-chrome-acceptance), [iOS](#physical-ios-safari-acceptance) and [actual HTTPS target](#actual-https-target-acceptance) checks. [v0.11.0 release](https://github.com/KnowSky404/SingDeck/releases/tag/v0.11.0) · [Candidate gates](development.md#candidates-and-publication)

Record each run's date, tested tag or full source SHA, archive or file-manifest SHA-256, device and browser versions or hosting topology and mount, core and API versions, and observed permission and recovery outcomes. Use aliases for private hosts and omit credentials, private configuration and real traffic or logs from shared evidence.

### Physical Android Chrome acceptance

Physical Android Chrome acceptance is pending. Use the exact frozen release candidate on a trusted HTTPS test origin and record the mount it serves. Use Chrome's normal certificate and network permission settings. For the native case, use an owned test core with synthetic traffic and a disposable Bearer token. Record the core version and API revision. [Installation and deployment](deployment.md#install-the-dashboard) · [Candidate gates](development.md#candidates-and-publication)

1. Open the candidate in Android Chrome and use its **Install app** or **Add to Home screen** menu to confirm installation. Record the wording Chrome shows. Verify the SingDeck icon appears in the system launcher, then leave Chrome and launch from that icon. Check the expected mount and app window without Chrome's tab and address bars. If Chrome offers or opens a tab shortcut, record that outcome separately. A debugger, when available, can confirm `matchMedia("(display-mode: standalone)").matches`.
2. Open **Explore demo** from the installed app. Verify Overview updates and Connections opens. Switch to another app, lock the phone for at least five minutes, and return through the SingDeck icon. Record the elapsed time, whether Android resumed the app or reloaded it, and how you got fresh Demo updates after returning. Treat a reload after process eviction as a new visit.
3. Connect the installed app to the owned test core. Confirm live Status samples on Overview or Runtime Monitor and observe a synthetic connection on Connections. Repeat the background and return check with the native workspace open. Record whether the session resumed or required a new connection and which fresh samples confirmed recovery.
4. While the native workspace is open, temporarily disconnect the phone from the test core and verify the visible loss of current data or connection. Restore access and observe a fresh Status sample and fresh Connections data. Record whether the configured reconnect preference recovered automatically or required an explicit reconnect, plus any certificate or network permission prompt. Verify stale connection actions stay unavailable until fresh data arrives.

Copy the table into the candidate verification record and fill it from the device run. Use only sanitized observations. Omit secrets, private URLs and addresses, account details, and real connection records or logs from screenshots or shared evidence.

| Evidence | Record |
| --- | --- |
| Candidate and hosting | Tag or full source SHA, SHA-256 of the tested artifact or build-file manifest, hosting type and mount path |
| Physical device | Test date, Android version, device model, and full Chrome version and channel |
| Install and launch | Pending. Chrome prompt, launcher icon, and installed launch mode |
| Demo foreground recovery | Pending. Background duration, resume or reload, and fresh Demo updates |
| Native streams and foreground recovery | Pending. Core and API versions, background duration, resume or reload, and current Status and synthetic Connections before and after return |
| Native network recovery | Pending. Outage and recovery behavior, fresh Status and Connections evidence, reconnect preference, and observed prompts |

### Physical iOS Safari acceptance

Physical iOS Safari acceptance is pending. Use an actual iPhone running a supported iOS release and the exact frozen candidate on a trusted HTTPS test origin. Use Safari's normal certificate and network settings. Test native flows with an owned nonproduction core and a disposable Bearer token. [Install the dashboard](deployment.md#install-the-dashboard) · [Profile and credential boundaries](architecture.md#profile-and-credential-boundaries)

1. Open the intended mount in Safari and verify explicit Demo. Use Safari's **Share** menu to choose **Add to Home Screen**, enabling **Open as Web App** where offered. Record the available controls. Launch from the Home Screen icon and verify the expected mount and standalone presentation. Record a shortcut that opens Safari separately from a standalone launch.
2. Test in both Safari and the installed app. Observe current Demo updates, then connect to the owned core and verify fresh Status and synthetic Connections data. Background the app, lock the phone, and return. Separately relaunch from the Home Screen after closing the app. Record elapsed time, resume or reload, any manual reconnect, and fresh evidence after each transition.
3. In a clean test context, leave Remember off and verify that relaunching after the process exits requires manual connection. Then explicitly enable Remember and record which profile, if any, restores in Safari and in the installed app, and whether they share site data. Where per-instance credentials are available, verify that a second profile requires **Use saved credential**. If storage is unavailable, test a manual temporary connection. Forget the disposable saved credential and verify the next launch.
4. With the native workspace open, interrupt access to the test core and restore it. Verify the visible stale or disconnected state, unavailable stale actions and fresh data after recovery. If the browser requires a local network grant, record the prompt, denial and explicit recovery after a grant. Record whether recovery required a manual reconnect.

Record the tested source SHA or tag and artifact SHA-256, date, iPhone model, iOS build, Safari version if shown, mount path, core and API versions, install and launch modes, storage and permission outcomes, and fresh data before and after each recovery. Share sanitized outcomes only. Omit tokens, private URLs and addresses, account identifiers, and actual connection records or logs.

### Actual HTTPS target acceptance

Actual HTTPS target acceptance is pending. Use the operator-approved HTTPS staging topology with an owned test sing-box core reporting Service API 4. Use a diagnostic machine that can reach the dashboard and the browser-visible API. Record the dashboard origin and mount path, the browser-visible API origin, whether the deployment is same-origin or split-origin, and the serving or proxy topology. Keep private endpoint details in the operator's record and use aliases in shared evidence. [Independent static hosting](deployment.md#b-independent-static-hosting) · [Diagnosing access failures](deployment.md#diagnosing-access-failures) · [Candidate gates](development.md#candidates-and-publication)

1. Pin the tested source SHA or tag, artifact SHA-256, and full `dist/` file manifest. From the diagnostic host, fetch the mounted files over HTTPS and compare each decoded response body to the accepted build byte for byte. In the target browser, open the actual mount, verify the browser trusts the dashboard and API certificate chains, check the build version, and load explicit Demo.
2. Connect from the dashboard with a disposable token. Verify `GetVersion` reports API 4, an incorrect token is rejected in a clean session, and `SubscribeStatus` delivers advancing receipts on a held gRPC-Web stream. Check that any reverse proxy preserves the native RPC path, binary request body, Bearer header and gRPC-Web status, and passes frames as they arrive. For split origins, verify the exact allowed dashboard origin and preflight, plus rejection from an unapproved test origin. Exercise local network permission denial and recovery if required for the chosen route.
3. Interrupt the approved test listener, proxy or network path, then restore it. Record the outage duration and what was restarted. Confirm the dashboard signals lost freshness and then receives fresh Status and synthetic Connections data. Verify that stale controls remain unavailable until fresh data arrives. Record whether the core startup marker changed and whether a manual reconnect was needed.
4. After any separately authorized production deployment, record the deployed tag or SHA, artifact match, reported version, applicable Demo smoke and monitored window for TLS, asset or stream errors. Record the known-good release and archive, the authorized rollback path, and any rollback result if exercised. Capture only sanitized counts, outcomes and timings from the target.

### Overview card layout

Customize Overview reorders the four metric cards and four detail panels in their respective groups. Detail panels can move between rows. Changes apply immediately and follow the browser origin. Reset layout restores the original order. The preference stores the card IDs. An unreadable or invalid preference uses the original order, and a write failure leaves the selected layout usable while this Overview is open.

Chromium desktop and 320px emulated mobile verified visual and keyboard order, focus, reload, reset and a 250px-tall scrollable settings dialog. The chart continued rendering its selected history window after moving between panel slots. A Chromium session on the official sing-box 1.14.0 built-in dashboard measured real traffic before and after the reorder using the same status subscription. It restored the layout after a reload and new login.

### Display preference files

Settings exports the current theme, language and Overview card order in a versioned JSON file. Import accepts a file of up to 4096 bytes and validates the values and card order before applying them together. The imported snapshot is stored in a single entry. Later individual edits use separate entries associated with that import. Existing independent settings stay in use until the first successful import. If a save fails, Settings reports that the import applies for the current visit. A reload uses the persisted preferences.

Chromium desktop and emulated mobile verified actual file export and import, legacy storage compatibility, atomic rejection and live preferences after a denied write. Desktop tests preserved a panel order when a second tab reopened Overview and moved a metric, and preserved simultaneous theme and language changes from separate tabs. An already-open Overview refreshes its order when an edit is based on an older saved layout. The stale action preserves storage and opens a review step. Continue editing restores the controls for a separate action. A file import that cannot be saved remains editable for the current visit. The official sing-box 1.14.0 built-in dashboard in Chromium kept its status subscription live as the three display preferences changed and restored those preferences after a reload and fresh login.

### Overview traffic history window

In a production Chromium 159.0.8154.6 browser, official sing-box 1.14.0/API 4 served the built-in dashboard and reported traffic from one isolated QA connection. Overview showed a nonzero chart while the browser switched through the 1-, 3- and 5-minute views. Later status updates and the confirmed connection close kept the 5-minute selection. The browser used one native status subscription throughout. This check used the stock one-minute profile default.

Chromium desktop and 320px emulated mobile also exercised explicit Demo in the production build. Each series rendered 59–60, 179–180 and 299–300 samples as the selected interval widened. Keyboard and touch controls stayed within the viewport. Live updates kept the selected window, a later visit restored the default, and widening an empty view after more than five minutes kept expired samples hidden. The Runtime Monitor chart and keyboard regressions passed on the same build.

### Documentation asset isolation

Clean archived worktrees of `2350f21` used the same frozen Bun 1.4.4 and Node 24.22.3 toolchain. Adding new utility-like text to all four allowlisted Markdown files preserved every path and SHA-256 digest in the 55-file production build. The complete manifest also matched the original worktree build. Re-enabling the four sources while leaving the inserted text in place changed the CSS and its dependent asset names. Main and publication CI run the full route. [CI scope](development.md#ci-and-review-evidence)

### Credential handling and dependency audit

- At `f17c32c`, a production Chromium session used the built-in dashboard on official sing-box 1.14.0. A synthetic 401 for the USB/IP subscription displayed an error in that view. The real `GetVersion` accepted the same Bearer and the saved connection restored after reload. The same browser flow confirmed that a primary 401 revokes the saved credential and a primary 403 preserves it. The session tests cover confirmation coalescing, cancellation and outdated responses. [Authentication verification](https://github.com/KnowSky404/SingDeck/pull/40)
- The native core version, Notifications and USB/IP label regressions cover reflection of the active credential in untrusted text, including cases where rendered whitespace would reveal it. Browser checks exercised the displayed core version, diagnostics exports and the relevant native and demo status views. [Version redaction](https://github.com/KnowSky404/SingDeck/pull/34) · [Shared native text projection](https://github.com/KnowSky404/SingDeck/pull/37)
- A 2026-11-27 Bun audit found a moderate advisory in the development-only shadcn CLI dependency graph. At `f28375e`, the updated graph resolved minimatch 11.0.9. Both production and full dependency audits returned empty advisory sets. The regenerated notices and all 38 production files matched the prior build. [Dependency audit and remediation](https://github.com/KnowSky404/SingDeck/pull/36)
- On 2026-11-30, Bun 1.4.4 ran the production and full dependency advisory checks with the `b029fd7` lockfile. Each returned an empty advisory set. The lockfile SHA-256 was `2bbe5f69b2f8a8c2993f970b84f21563c00c6c426e2d9dbcd4618343eb02b761`.

The display protection candidate at `a362b22` on `151d1e7` passed lint, typecheck, production build and 284 unit tests with Bun 1.4.4 and Node 24.22.3. Tests cover visible connection text, stable outbound aliases and exact filtering, and the final rendered and plain log projections. Normal ANSI styling and source classification also passed. [Connection search checks](../tests/connection-filters.test.ts) · [Log checks](../tests/ansi.test.ts)

Chromium 156.0.8078.79 with one worker passed 16 production-preview Demo checks on desktop and mobile. These covered connection filtering, close and export, the inspector and filtered log copy. Four synthetic Vite fixture checks exercised colliding outbound aliases and exact Inspector-to-Logs lookup on desktop and 320 px mobile. The pinned official sing-box 1.14.0 binary passed four selected SDK cases for native authentication and streams, log reset, connection close and traffic attribution in a network-isolated container with loopback fixtures. Physical mobile installation and remote native access still require their target environments.

At `b029fd7`, one pinned Chromium 159.0.8154.6 worker tested the exact frozen build at 1280 and 320 px. It passed 30 preference and history cases and 14 production privacy cases, with four desktop-only preference variants skipped. A separate Vite replay of exact source passed 16 synthetic module-injection cases. The same frozen build passed six stock sing-box 1.14.0/API 4 browser cases covering current reset gating, detail revalidation and real source-to-Logs lookup. All 56 files matched the production artifact manifest before and after the replay.

A separate 320 px Outbounds group-density check measured a maximum ordinary row height of 42.27 px against the existing 40 px assertion. The same result reproduced in the published v0.10.0 build. That result sits outside the passing preflight cases above. [Outbounds workspace cases](../e2e/workspace.spec.ts)

The production candidate at `b59383c` adjusted the wrapped Outbounds group-list line height at widths up to 600 px. The original `d19ab76` production artifact reproduced the 42.27 px row at 320 px. The candidate kept all seven ordinary rows at 40 px, with the same long-label wrapping, visible protocol labels, and keyboard and pointer target geometry. Unchanged card measurements were checked at 320, 390 and 1280 px. One Chromium worker passed the existing group-list and All outbounds inventory cases at all three widths.

## Phase 2 — Traffic Analytics

The official sing-box 1.14.0 integration waits for a native connection baseline and an active loopback connection through the mixed inbound. The fixture then sends a 4 KiB response body and observes the attributed byte increment while the connection remains open. The observed grouping uses the reported inbound, resolved outbound, TCP and IPv4.

Traffic exports are R3 because connection metadata can reveal network activity and CSV labels may be interpreted by spreadsheet software. The report schema allows only the selected aggregate dimension, rounded shares, exact byte counters and window coverage. It omits raw connection IDs, source and destination fields, full process paths and API credentials. The rule breakdown uses rank numbers in downloaded reports to exclude private operands embedded in the native rule description. Unit checks cover credential reflection, formula-like leading text including full-width characters and controls, and quoted labels that contain separators. For formula-like labels, CSV adds a visible text prefix. JSON preserves the redacted label. The demo browser tests use explicit mock data. The official-core browser regression interrupts Status and holds the replacement connection reset, then verifies action reactivation and the attributed loopback bytes in the JSON export on desktop and 320 px mobile Chromium. [OWASP CSV Injection](https://community.owasp.org/attacks/CSV_Injection)

## v0.3.0 local regression record

Worktree feature validation on 2026-11-17: lint, typecheck, production build, frozen installation, actionlint, schema regeneration and license reproducibility pass. Unit tests: **26 pass**. Official sing-box 1.14.0 integration: **5 pass**, including download of a root-layout ZIP from a loopback HTTP fixture, extraction into a new directory and serving HTML/assets under `/dashboard/`. This proves core archive handling; it does not prove a user's GitHub download route.

Desktop/mobile Playwright: **21 pass, 1 intentional duplicate native mobile fixture skip**. The real native browser test checks API CORS and built-in hosting; product feature interactions use explicit mock mode. Covered: separate group/node card controls, collapsed groups, Active/Closed history and filtering, disabled close actions for closed rows, INFO threshold including WARN/ERROR while excluding DEBUG/TRACE, English/Chinese switches, persistent theme/language, current-connection menu/disconnect and absence of removed Settings/profile/sandbox controls. Session unit coverage keeps outage/rejection/cancellation and verifies closed history is evicted before active records at the memory cap.

Visual QA used Playwright (Browser plugin absent), 1440×1000 desktop and 390×844 mobile, with overflow checks at 320/390/768/1440px. Light/dark and English/Chinese views were inspected. Per-page slogans no longer consume body space; navigation hover/focus exposes descriptions. Screenshots are outside source control. Tagged release CI repeats these checks; its final status is recorded on GitHub, not inferred from local validation.

The following sections preserve the **initial implementation** record and its original limits; they are not the v0.3.0 test counts or publication status.

### Commands and results

| Gate | Result | Evidence scope |
| --- | --- | --- |
| `bun install` / `bun install --frozen-lockfile` | Pass | Exact dependency installation; restricted workspace cache paths documented in development guide |
| `bun run dev` | Pass | Vite listening and browser-loaded at `http://127.0.0.1:4173` |
| `bun run lint` | Pass | ESLint including TS and React hook rules, zero warnings |
| `bun run typecheck` | Pass | Strict app, tests, e2e, scripts and build-tool types |
| `bun run test` | 17 pass | Binary gRPC-Web framing/trailers, safe endpoint/auth metadata, state reducers, log bounds/reset/redaction, nanosecond/rate conversion, zero-millisecond probe results, selection confirmation/rejection/timeout, cancellation, reconnect and API revalidation after an outage |
| `bun run build` | Pass | Production SPA with relative assets, split feature/chart chunks and local font files |
| `bun run preview` | Pass | HTTP preview at loopback port 4273, title and relative asset references checked |
| `bun run proto:generate` | Pass, unchanged output | Local Buf/protoc-gen-es; generated SHA-256 unchanged before/after regeneration |
| `bun run licenses:generate` | Pass | 124 package/source notices, assertions reject missing license texts; committed build notice inventory |
| `bun run test:integration` with official 1.14.0 binary | 4 pass | Real native RPCs and server, detailed below |
| `bun run test:e2e` with official binary | 9 pass, 1 intentional skip | Eight mock/native-failure flows across desktop/mobile; one real native desktop browser flow; duplicate mobile native fixture skipped |
| GitHub Actions | Configured; equivalent local steps pass | Workflow has not been pushed or executed remotely in this task |

The vendored proto SHA-256 is `4feeac3166f38074888d9a5e04e69c5f92a178d2a2c3e94a963d2999ef4a3994`, matching the official release source byte-for-byte. Generated descriptor SHA-256 at initialization: `a01f056f869a2dfc8c30def87177ea7b9ee15a2593ea9a48315c812aad430a6b`.

### Real service tests (not mock)

Official Linux 1.14.0 binary from SagerNet's GitHub release, revision `0b8995879f29a9b98ee027bc17b75e101445b238`. Disposable mode-0600 config with random secret; only loopback listeners and local proxy/URL-test traffic. No private production configuration was used.

- `sing-box check` accepts the included sample configuration.
- Correct Bearer token returns core 1.14.0/API 4; incorrect token yields gRPC Unauthenticated.
- GetStartedAt and GetDefaultLogLevel return real metadata.
- SubscribeServiceStatus, SubscribeStatus, SubscribeGroups, SubscribeLog and SubscribeConnections produce decoded native messages, including reset semantics and available traffic tracking.
- SelectOutbound changes the group subscription's selected outbound; a nonexistent outbound produces NotFound.
- URLTest acknowledges a real local-test group and history appears in its group subscription. The fixture uses a local HTTP probe, not fabricated latency. An absent tag returns NotFound.
- A local HTTP request through the real mixed inbound creates tracked traffic; native CloseConnection/CloseAllConnections close it. The subsequent server snapshot excludes that active connection.
- GetClashModeStatus and SetClashMode correctly return NotFound without a configured mode manager. Successful mode changes on a mode-enabled instance remain unverified; the UI is P1.
- The actual server serves production `index.html` and relative JS assets under `/dashboard/`.
- CORS OPTIONS allows the configured development origin and omits allow-origin for an untrusted origin.
- Chromium connects from Vite's origin to the separate native API origin, tests credentials, selects an outbound through real streaming confirmation, and loads/navigates/reloads the built SPA under `/dashboard/#/logs`.

### Browser QA

Browser plugin classification: **absent**. Regular Playwright Chromium was used. Main entry: `http://127.0.0.1:4173`; native built-in path also tested. Automated desktop viewport is 1280×720; mobile is the iPhone 13 Chromium profile (390×664 CSS pixels). Visual review additionally used 1440×1000 and 390×844, with overflow checks at 320, 360 and 768px.

| Check | Result |
| --- | --- |
| Page identity/title and nonblank feature pages | Pass |
| No framework error overlay or relevant app console/page errors in healthy workflows | Pass |
| Light/dark/system theme rendering and system preference changes | Pass |
| Responsive rearrangement and no horizontal page overflow | Pass |
| Keyboard skip-to-content, route focus/navigation and modal dismissal | Pass |
| Route changes reset viewport; log autoscroll stays inside console | Pass |
| Proxy search, list/cards and server-confirmed selected state | Pass |
| Log pause/search/reset/export and bounded view | Pass |
| Connection details, single close, close-all cancellation/confirmation | Pass |
| Mock stream interruption/recovery and rejected mutations | Pass |
| Native failure remains native; token absent from persistent storage and URL | Pass |

Visual evidence was captured outside the repository and inspected alongside the generated concept. Desktop overview, proxies, connections, logs, settings, dark overview and mobile layouts share the same tokens, borders, type scale and navigation. Required API truth takes precedence over concept example values: API revision is 4, current metrics derive from streams, unsupported proxy/config editing controls shown by the concept generator were omitted. A discovered mobile scrolling issue was fixed by restricting log autoscroll to its viewport and resetting scroll on route changes.

### Remaining verification at v0.3.0

- Public VPS HTTPS/TLS certificate deployment, reverse-proxy streaming/buffering and browser private/local-network permission policies need environment-specific verification. Local CORS checks do not prove those environments.
- Firefox, WebKit, screen-reader/full WCAG audit, real hardware touch interaction and sustained 10,000-connection workloads were not tested. Caps and pagination are implemented; no production performance claim is made.
- Clipboard behavior depends on browser secure-context permissions; the UI provides an explicit failure message and export fallback. Export was browser-tested.
- Only stable core ≥1.14.0 with API 4 is accepted. New API revisions, prereleases, successful mode changes and P1/P2 tools need dedicated fixtures before claiming support.
- The native API deletes failed URL-test history; “No result” cannot reliably distinguish never tested from a failed test. UI copy states this limit.
- Remote GitHub CI, publication, pushing and deployment to a user's VPS were not performed. No access token or private config is included in source/builds. Downstream deployment must provide corresponding modified source under applicable licenses.

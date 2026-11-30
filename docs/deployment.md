# Static deployment

Build once with `bun install --frozen-lockfile` and `bun run build`. Deploy **the contents of `dist/`**. No backend, environment-injected secrets or RPC forwarding is needed. Vite uses relative asset URLs; navigation uses hashes, so both `/dashboard/#/logs` and an arbitrary static subdirectory survive refresh without an HTML fallback rule.

## A. sing-box built-in dashboard

The included [1.14.0 example](../examples/sing-box-1.14.0.json) was validated using the actual release binary, including `sing-box check`. It listens on loopback only, configures an explicit secret placeholder and serves `./dist` at `/dashboard/`.

1. Copy the example outside version control. Replace `REPLACE_WITH_A_LONG_RANDOM_SECRET` with a strong unique secret. Restrict the configuration file's read permissions. Never add the private config to this repository.
2. Set `dashboard.path` to the absolute directory containing the built `index.html` and `assets/`. Alternatively keep `./dist` and launch sing-box from the project root.
3. Run `sing-box check -c /path/to/private-config.json`, then `sing-box run -c /path/to/private-config.json`.
4. Open `http://127.0.0.1:19090/dashboard/`. The entry form infers `http://127.0.0.1:19090`; enter the secret, test the connection, then Connect. To change the service later, use the top-right connection icon → Disconnect and return to the entry form.

For a VPS, retain loopback bindings and use an SSH tunnel from your own computer:

```sh
ssh -N -L 19090:127.0.0.1:19090 user@your-vps
```

Then open the same local dashboard URL. The dashboard uses the browser-visible endpoint, not the VPS's private address. Use a dedicated HTTPS listener/reverse proxy or a trusted Tailscale path for persistent remote access. Remote plain HTTP is rejected by SingDeck. Do not disable certificate checks.

A populated custom dashboard directory is served as-is by sing-box and prevents upstream auto-download. Do not copy an upstream `.etag` file into the directory. The sample's outbounds are direct connections for reproducible integration, not a production proxy configuration; add your real outbounds privately.

## A2. Automatic release download and local hosting / 自动下载后本地启动

The official [native API dashboard options](https://sing-box.sagernet.org/configuration/service/api/#dashboard) support downloading a ZIP, extracting it into `dashboard.path` and serving it from the API listener. This is local hosting, with no dependency on visiting GitHub Pages.

将下面对象合并到你已有配置的 `services` → `type: api` 中，保留现有的出站、规则和 API 密钥。完整可检查示例见 [sing-box-dashboard-download.json](../examples/sing-box-dashboard-download.json)。

```json
{
  "type": "api",
  "tag": "api",
  "listen": "127.0.0.1",
  "listen_port": 9090,
  "secret": "REPLACE_WITH_A_LONG_RANDOM_SECRET",
  "dashboard": {
    "enabled": true,
    "path": "./singdeck-dashboard",
    "download_url": "https://github.com/KnowSky404/SingDeck/releases/latest/download/singdeck.zip",
    "update_interval": "24h"
  }
}
```

- `dashboard.path` 最初应不存在或为空，且运行 sing-box 的用户有写入权限。相对路径基于 sing-box 的工作目录，建议按自己的系统改成绝对路径。
- 重启 sing-box 后会异步下载；下载完成再打开 `http://127.0.0.1:9090/dashboard/`，入口会识别 API 地址。填写相同的 `secret` 即可连接。勾选「记住此设备」后，同一浏览器下次打开会自动重连。
- `latest/download/singdeck.zip` 跟随最新稳定版本；`update_interval` 控制后台更新检查。首发下载需能访问 GitHub 及其发布资产域名，失败会在核心日志中显示。
- 如需固定本版，将 URL 改为 `https://github.com/KnowSky404/SingDeck/releases/download/v0.8.1/singdeck-v0.8.1.zip`。固定 URL 不会自动跳到后续版本。
- 已手动放入文件且没有 sing-box 管理标记的目录，会被当作用户提供的面板，自动更新不会启用。切换到自动下载时使用新的空目录，保留旧目录作备份；不要删除私人配置，也不要手工伪造 `.etag`。
- 如果下载需要经代理，可按官方 [HTTP client options](https://sing-box.sagernet.org/configuration/shared/http-client/) 配置 `dashboard.http_client`；不要把代理或 API 密钥放到下载 URL 中。

For offline/manual installation, download the versioned ZIP and `SHA256SUMS` from the same release, verify the archive hash, and extract its **contents** into `dashboard.path`. The ZIP root contains `index.html`, `assets/` and license notices. GitHub's automatically generated source archives are source code, not `dist`. All release ZIP names point to the same tested build. Manual files are served as-is rather than auto-updated.

A local official-binary fixture tests ZIP download/extraction and `/dashboard/` assets. Public GitHub reachability, a user's proxy route and browser permissions still depend on their environment.

## B. independent static hosting

Upload `dist/` to any static HTTPS host, including a subdirectory. Configure the real HTTPS API endpoint and Bearer token in the browser. No runtime environment file is needed. Do not embed tokens in a Vite variable: all Vite client variables are public.

On the sing-box API service, set `access_control_allow_origin` to the exact dashboard origin (scheme, hostname, port; no path/trailing slash), e.g. `https://dashboard.example.org`. The native server handles OPTIONS/POST and the required gRPC-Web authentication/status headers. Preserve the full `/daemon.StartedService/<Method>` path if routing via a prefix.

For HTTPS reverse proxies, forward binary POST bodies, authorization and gRPC status headers, disable response buffering for server streams, and allow long streaming responses. Terminate TLS with a browser-trusted certificate; never create a publicly accessible unauthenticated relay. Prefer same-origin deployment to minimize browser policy issues. Use a restrictive CSP suited to your host, including `connect-src` only for explicitly trusted API origins; do not permit arbitrary third-party scripts on a management dashboard.

## GitHub Pages

The repository publishes to [https://knowsky404.github.io/SingDeck/](https://knowsky404.github.io/SingDeck/). Click **Explore demo** for the clearly labeled simulated workspace. The public site contains only frontend assets; no private API credentials or backend relay are deployed.

`.github/workflows/pages.yml` calls the full reusable CI workflow for a published release and uses the exact verified `dist/` artifact. Stable releases update Pages. Prereleases receive their tested archive. The workflow attaches `singdeck-<tag>.zip`, `singdeck.zip` and `SHA256SUMS` to each release. The stable filename supports `/releases/latest/download/singdeck.zip` for core-managed updates. The release tag must match `package.json` and point to merged source on `main`. The tag suffix must agree with the GitHub prerelease field. An explicitly authorized recovery dispatch requires full validation and a published stable `vX.Y.Z` whose tag points to the tested `main` commit. Ordinary PR and main CI never deploy Pages.

Set **GitHub Actions** as the Pages source. The `github-pages` environment must allow release tags (`v*`) and the main branch. Verify the deployed package version and applicable smoke checks after publication. Relative assets and hash routes work under `/SingDeck/` and the built-in `/dashboard/` deployment. See [development](development.md) for PRE evidence and release recovery.

For a real connection from Pages, use your own trusted HTTPS API and allow the exact CORS origin `https://knowsky404.github.io` (without `/SingDeck/`). Plain HTTP APIs may be blocked by mixed-content policy; private-network endpoints also depend on browser permissions. Tokens stay in browser memory by default. On a trusted device, choose **Remember this device** to reconnect automatically in the same browser profile. This requires HTTPS or loopback hosting and browser site storage.

In a build with per-instance storage, use **Enable per-instance credentials** in **Instances** to move an eligible remembered credential. The last remembered instance opens automatically. To connect to another saved instance, select it and choose **Use saved credential**. Use an instance's **Forget saved credential** action to delete its record, or **Forget all saved credentials** to clear them for this browser origin. Disconnect revokes the credential owned by the current workspace. Older builds can connect manually after the upgrade. [Storage and recovery](architecture.md#profile-and-credential-boundaries)

## Install the dashboard

Use your browser's install or Add to Home Screen action when it is available. Open the dashboard on trusted HTTPS or a loopback address the browser treats as secure. The installed app opens the same dashboard mount in a standalone window on supported browsers. It still uses the normal login and Remember this device behavior for that browser profile.

Serve `manifest.json` and both PNG icons from the dashboard directory with the rest of `dist/`. If your host sets a Content Security Policy, allow the same-origin manifest with `manifest-src 'self'` and the same-origin icons with `img-src 'self'`. Keep the existing API origin restrictions. The mount path identifies the installed app and limits its navigation scope. Site storage and permissions follow the browser's origin and profile rules.

SingDeck does not register a service worker or cache credentials, API responses, connection details or logs for offline use. Live monitoring requires an open dashboard, a reachable core and a browser that allows the window to run.

## Old dashboard after switching or updating / 切换或更新后仍显示旧面板

First try **Ctrl + Shift + R** in Firefox on Windows/Linux. In a confirmed migration case, the core was already serving SingDeck while the browser still showed the previous dashboard; a force reload resolved it. This is different from the core failing to download the new files.

先按 **Ctrl + Shift + R** 强制刷新。已确认的迁移案例中，服务端已经返回 SingDeck，浏览器仍显示旧面板，强制刷新后恢复；这种情况无需重新下载面板或修改入口配置。

If force reload does not help, compare a private window and the server response. A remaining Service Worker from a previous dashboard may also need unregistering. See the bilingual Wiki: [English troubleshooting](https://github.com/KnowSky404/SingDeck/wiki/Troubleshooting#old-dashboard-after-switching-or-updating) / [中文排查步骤](https://github.com/KnowSky404/SingDeck/wiki/Troubleshooting-zh-CN#切换或更新后仍显示旧面板). Avoid clearing unrelated sites or deleting the dashboard/configuration directory to fix browser caches.

## Diagnosing access failures

| Symptom | Check |
| --- | --- |
| Authentication failed | Secret must match Bearer token; no query auth, cookies or URL credentials |
| Connection interrupted | Listener address, trusted TLS chain, exact CORS origin and browser network console |
| HTTPS dashboard → HTTP API | Mixed content; use HTTPS or same-origin/tunnel deployment |
| Browser local/private network denial | Browser permission, secure context and optional `access_control_allow_private_network`; CORS alone cannot override browser policy |
| Connected, missing groups | The instance may have no visible group outbounds |
| Missing traffic/connections | Tracking capability unavailable; UI marks it explicitly |
| Graph stops behind reverse proxy | Disable buffering and increase streaming timeout |
| Reload asks for the token | Re-enter it and select **Remember this device**. Check browser site-data settings if the option was already enabled. |
| The per-instance credential upgrade could not finish | Close other dashboard tabs on this origin, then reopen the enable dialog and confirm again. If this is an older dashboard build after successful migration, enter the token manually. |
| API version unsupported | Only API 4 and stable core ≥1.14.0 are accepted; verify new versions before upgrading the gate |

Local HTTP SDK/browser tests prove baseline transport, CORS, streaming and built-in hosting. They do **not** establish external VPS TLS/PNA correctness. Verify those policies in your target browser and network before using remote management. See [verification](verification.md).

## Native diagnostics and configuration health

Open **Diagnostics** after a core connects. Network quality and STUN traffic originates at the core and follows the selected outbound or core default. The network quality test can use substantial data. For a custom configuration URL, use a trusted measurement service. The core can follow redirects and contact endpoints specified by the configuration. A custom STUN address requires UDP access from the selected outbound. If pinned sing-box 1.14.0 fails a direct STUN test against an IP literal, try the server's hostname through the core's DNS path. [Diagnostic semantics](api-compatibility.md#native-diagnostic-semantics)

Open **Configuration health** from Overview for deprecations the API reported. Stock CLI deployments can report an empty list even when the core logs a deprecation. Check the logs and run `sing-box check` for validation. Reports, clipboard writes and browser downloads require a user action. STUN reports include the external address.

The underlying core has an official WebSocket transport alongside HTTP gRPC-Web. If exposing WebSocket routes on a reverse proxy, verify its Origin policy separately. The core's HTTP CORS allowlist does not enforce WebSocket Origins. SingDeck currently uses binary gRPC-Web over HTTP fetch. [Pinned WebSocket bridge](https://github.com/SagerNet/sing-box/blob/v1.14.0/service/api/web_bridge_websocket.go)

## Source and licenses

Distribute the corresponding SingDeck source and retain `LICENSE`, `proto/LICENSE.sing-box`, `THIRD_PARTY_NOTICES.md` and bundled license notices when redistributing the dashboard. Public hosting does not remove applicable source obligations. The footer links to the upstream source repository; downstream deployments must offer their actual corresponding modified source and update that link. The static build also includes AGPL and upstream GPL license texts. Build artifacts contain no access credentials.

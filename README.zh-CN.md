# SingDeck

[English](README.md)

面向 **sing-box 1.14.0+ / 原生 Service API 4** 的 Web 面板，可直连你的实例。

**[在线体验](https://knowsky404.github.io/SingDeck/)** · 点击「体验演示」即可试用，无需配置。

![SingDeck 演示概览，显示实时流量、活跃连接和服务状态](docs/screenshots/overview-zh-CN.png)

- 实时流量、运行历史、支持导出和批量断开的连接检查器，以及 ANSI 彩色日志。
- 流量分析按连接属性汇总观测字节，可按时间窗口导出并查看数据覆盖情况。
- 实时出站清单、原生网络质量及 STUN 测试，以及核心上报的配置弃用警告。
- 「设置」提供原生 Clash 模式，以及已配置的 USB/IP、OpenConnect 和 OpenVPN 服务的只读状态。工作区提供通知中心。
- Tailscale 端点状态显示 Taildrop 未读数，可确认将收件箱标为已读。在 Taildrop 收件箱可查看接收进度、下载已完成文件，并在确认后取消单个传输或删除已完成文件。
- 支持中英文及浅色、深色和系统主题。在信任的设备上勾选「记住此设备」，用同一浏览器重新打开面板时可自动重连。
- 在「实例」中管理已保存的端点，每次最多手动采样两个已保存凭据的非活动实例。在信任的设备上，可以启用按实例保存凭据。面板同时只打开一个工作区。

## 本地使用

在已有 `services` → `type: api` 对象中，将 `dashboard` 设为：

```json
{
  "enabled": true,
  "path": "./singdeck-dashboard",
  "download_url": "https://github.com/KnowSky404/SingDeck/releases/latest/download/singdeck.zip",
  "update_interval": "24h"
}
```

使用新的可写目录，重启 sing-box。下载完成后打开 `http://127.0.0.1:<API端口>/dashboard/`，输入 API 密钥。相对路径基于核心工作目录。

[下载 ZIP 与校验文件](https://github.com/KnowSky404/SingDeck/releases/latest) · [完整配置示例](examples/sing-box-dashboard-download.json) · [快速开始](https://github.com/KnowSky404/SingDeck/wiki/Getting-Started-zh-CN)

**仍显示旧面板？** 先按 **Ctrl + Shift + R** 强制刷新，详见[缓存排查](https://github.com/KnowSky404/SingDeck/wiki/Troubleshooting-zh-CN#切换或更新后仍显示旧面板)。

## 文档

[原生 API 能力矩阵](docs/native-api-capabilities.md) · [路线图](docs/roadmap.md) · [更新日志](docs/changelog.md) · [验证记录](docs/verification.md) · [中文 Wiki](https://github.com/KnowSky404/SingDeck/wiki/Home-zh-CN) · [English Wiki](https://github.com/KnowSky404/SingDeck/wiki) · [开发文档](docs/development.md) · [贡献指南](CONTRIBUTING.md)

[AGPL-3.0-or-later](LICENSE)。分发时保留[第三方声明](THIRD_PARTY_NOTICES.md)和对应源码。

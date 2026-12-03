# 部署指南

[English](./deployment.md)

## 推荐拓扑

```text
浏览器
  │ HTTPS / WSS
  ▼
TLS 负载均衡或反向代理
  │
  ▼
Nginx 前端 :8080 ── /ws ──▶ Node.js 后端 :4174
  │
  └── Vue 静态资源

浏览器 ── STUN / TURN ─────▶ coturn :3478
浏览器 ── HTTPS 视频请求 ─▶ OSS / CDN
浏览器 ◀──── WebRTC 语音 ─▶ 浏览器
```

Nginx 托管构建后的 Vue 应用，并将 `/api/` 和 `/ws` 转发到 Node.js。后端为语音提供短期 ICE 凭证，浏览器可使用自建 coturn 或 Cloudflare TURN。视频由浏览器从 OSS/CDN 拉取。

## Docker Compose

有 Docker Compose 的服务器上，运行以下命令生成 `.env`、构建前后端并启动服务。已有 `.env` 时直接使用现有配置。

```bash
npm run deploy
```

首次无人值守部署可以传入站点和 TURN 域名。服务器未安装 npm 时，可用 `sh scripts/deploy.sh` 传入相同选项，首次生成密钥需要 OpenSSL 或 Node.js。

```bash
npm run deploy -- --domain watch.example.com --turn-domain turn.example.com --public-ip 203.0.113.10
```

脚本会为首次部署生成数据库密码、管理令牌和 TURN 共享密钥。发布更新时先拉取新代码，再运行 `npm run deploy`。需要调整已有配置时，直接编辑 `.env` 后重新运行同一命令。

启动后可通过以下命令检查前端及后端代理。

```bash
curl --fail http://localhost:8088/healthz
curl --fail http://localhost:8088/api/readyz
```

TLS 应部署在平台入口、负载均衡、Caddy、Traefik 或其他边缘代理。除 localhost 外，麦克风权限与安全 WebSocket 都需要 HTTPS/WSS。

线上使用生产静态构建。`npm run dev` 下，Vite 的热更新连接恢复时可能重载页面。同步协议升级时一起更新前后端，再让已打开房间的客户端刷新页面。

## 环境变量

### 前端构建变量

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `VITE_WS_URL` | 空 | 信令服务使用独立域名时填写完整 WebSocket 地址；留空使用同域 `/ws` |
| `VITE_ICE_SERVERS` | 默认 Google STUN | 可选的构建期兜底，仅在后端未下发 ICE 服务时使用 |

Vite 变量会在镜像构建时写入前端资源。正常部署由后端动态下发短期 ICE 凭证，因此 TURN 密钥不会进入前端产物。

### 后端运行变量

原生启动会自动读取项目根目录 `.env`，进程环境变量优先生效。Compose 将同一文件中的配置传给后端，并固定使用 `/app/data` 持久卷。

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | 监听地址 |
| `PORT` | `4173` | 监听端口；Compose 使用 `4174` |
| `WS_PATH` | `/ws` | WebSocket 路径 |
| `SERVE_STATIC` | `true` | 是否由 Node.js 托管 `dist/`；Compose 中关闭 |
| `ALLOWED_ORIGINS` | 空 | 逗号分隔的 WebSocket 浏览器来源；空值允许所有来源 |
| `ADMIN_TOKEN` | 空 | 后台令牌；空值禁用后台接口；部署脚本自动生成 |
| `DATA_DIR` | 项目 `data/` | 旧 JSON 首次迁移路径；Compose 挂载 `/app/data` |
| `DATABASE_URL` | 必填 | PostgreSQL 连接地址；Compose 后端使用内部 `postgres:5432` |
| `POSTGRES_PASSWORD` | 必填 | 本地数据库密码，部署脚本自动生成并保留已有值 |
| `POSTGRES_PORT` | `55432` | 本地数据库端口，仅绑定 `127.0.0.1` |
| `SESSION_COOKIE_SECURE` | 生产环境 `true` | HTTPS 登录 Cookie；开发命令覆盖为 `false` |
| `MACCMS_SOURCES` | 空 | 初始来源：`名称|HTTPS 苹果 CMS V10 视频接口`，多个用逗号分隔；后台设置保存在 `sources.json` |
| `OSS_REGION`、`OSS_BUCKET`、`OSS_ACCESS_KEY_ID`、`OSS_ACCESS_KEY_SECRET`、`OSS_PUBLIC_URL` | 空 | 阿里云 OSS 启动默认值，后台保存的配置优先生效 |
| `HEARTBEAT_INTERVAL_MS` | `5000` | 无效 WebSocket 检测周期 |
| `RECONNECT_GRACE_MS` | `12000` | WebSocket 断开后保留房间成员会话、允许续接的时间 |
| `WS_MAX_PAYLOAD_BYTES` | `65536` | 单条 WebSocket 消息大小上限 |
| `SHUTDOWN_TIMEOUT_MS` | `10000` | 优雅退出最长等待时间 |
| `DIST_DIR` | 项目 `dist/` | 前后端合并部署时的静态目录 |
| `TURN_PROVIDER` | `coturn` | 后台未配置时使用的提供方，同时决定部署命令是否启动本机 coturn |
| `STUN_URLS` | Google STUN | coturn 的默认 STUN 地址，多个地址使用逗号分隔 |
| `TURN_URLS` | 空 | coturn 的默认 TURN 地址，多个地址使用逗号分隔 |
| `TURN_SHARED_SECRET` | 空 | 仅由 Node.js 与 coturn 共享，用于签发临时凭证 |
| `TURN_CREDENTIAL_TTL_SECONDS` | `3600` | TURN 临时凭证有效期 |
| `CLOUDFLARE_TURN_KEY_ID` | 空 | Cloudflare Realtime TURN 密钥 ID |
| `CLOUDFLARE_TURN_API_TOKEN` | 空 | Cloudflare Realtime TURN 密钥的 `secret`，仅供后端生成临时凭证 |

生产环境应配置 `ALLOWED_ORIGINS`，例如 `https://watch.example.com`。Origin 校验不等于身份认证，私有房间仍需单独实现权限控制。

## 阿里云 OSS

在“管理后台 → 应用设置 → 阿里云 OSS 设置”填写 Bucket、地域、公开 HTTPS 地址和 AccessKey，并启用上传。保存后，新生成的上传地址和 OSS 文件列表使用后台配置。编辑时可将 AccessKey 输入框留空，继续使用已配置的值。

后台首次保存 AccessKey 后，备份 PostgreSQL 时应同时备份应用数据卷中的 `/app/data/oss-settings.key`。恢复加密的 OSS 凭证需要同一份密钥文件，并保留 `0600` 权限及后端用户的读取权限。

## 使用 Cloudflare TURN

在 Cloudflare 控制台的 **Realtime → TURN Server** 创建 TURN 密钥，保存密钥 ID 和 `secret`。在本站 **管理后台 → 应用设置 → 语音中继设置** 选择 Cloudflare，填入这两项并保存。新通话会读取后台配置。有两人或更多人正在语音的房间会沿用通话开始时的配置，直到语音人数少于两人。 [Cloudflare 凭证说明](https://developers.cloudflare.com/realtime/turn/generate-credentials/)

首次部署且准备使用 Cloudflare 中继时，可以直接启动应用服务，随后在后台配置密钥。

```bash
npm run deploy -- --domain watch.example.com --turn-provider cloudflare
```

如需预先提供后台配置之前使用的默认值，可在 `.env` 设置下列变量。`CLOUDFLARE_TURN_API_TOKEN` 填 TURN 密钥的 `secret`。

```dotenv
TURN_PROVIDER=cloudflare
CLOUDFLARE_TURN_KEY_ID=<TURN 密钥 ID>
CLOUDFLARE_TURN_API_TOKEN=<TURN 密钥 secret>
```

`TURN_PROVIDER=cloudflare` 时部署命令只启动 PostgreSQL、后端和前端，已有 coturn 的生命周期独立处理。后端需要能够向 `rtc.live.cloudflare.com` 发出 HTTPS 请求。部署自检核对容器和应用状态，跨网双向语音需要在实际客户端验证。

手动执行 Compose 时，可用 `docker compose up -d --build --wait postgres backend frontend` 仅启动这些服务。

备份 PostgreSQL 时，也备份数据卷中的 `/app/data/turn-settings.key`。恢复加密的 TURN 凭证需要同一份密钥文件。恢复后保留密钥的 `0600` 权限，并确保后端用户可以读取。

## 自建 coturn 网络要求

管理后台保存的 coturn 地址和共享密钥用于后端签发凭证。共享密钥必须与运行中的 coturn 配置相同。轮换密钥时，同步更新 coturn 的 `TURN_SHARED_SECRET` 并重启该服务。

Compose 默认暴露 TCP/UDP `3478` 和 UDP `49160-49200`，云安全组与主机防火墙都要放行同样的端口。外网部署时，将 `STUN_URLS` 和 `TURN_URLS` 里的 `localhost` 换成直接解析到 TURN 公网地址的域名。

ICE 诊断里 `host` 和 `srflx` 候选的高位 UDP 端口来自客户端或其 NAT。服务器按 coturn 的监听端口和 `TURN_MIN_PORT`–`TURN_MAX_PORT` 中继端口配置放行规则。

默认中继端口段适合低并发，提高并发前需要扩大端口段并监控服务器入站和出站流量。使用 Docker 网桥或云主机 NAT 时，将 `TURN_EXTERNAL_IP` 设为公网 IPv4，并将 UDP 中继端口一对一映射。如果容器可以自动探测公网 IPv4，也可用 `TURN_DETECT_EXTERNAL_IP=true`。仅在需要覆盖容器私有中继地址时设置 `TURN_RELAY_IP`。`TURN_MAX_BPS` 用于限制每个中继会话的每秒字节数，默认 1 MiB/s。

### 在 TCP 443 上启用 TURN/TLS

1. 将 TURN 域名的可信证书链和私钥存为主机目录里的 `fullchain.pem` 和 `privkey.pem`，为容器用户（`65534:65533`）授予目录和文件的访问权限。若使用符号链接（如 Let's Encrypt 的 `live/` 指向 `../../archive/`），目标文件也须在挂载目录内可见，建议在续期钩子中将实体文件复制到独立证书目录。
2. 初次部署可传入 `--turn-tls-cert-dir /path/to/turn-certs`。脚本也会在 `/etc/letsencrypt/live/<TURN 域名>` 找到 PEM 实体文件时自动启用 TLS，跳过该目录中的证书符号链接。已有部署可在 `.env` 设置 `TURN_TLS_CERT_DIR=/path/to/turn-certs`，在 `TURN_URLS` 中追加 `turns:turn.example.com:443?transport=tcp`，保留 `3478` 的 UDP 和 TCP 地址。
3. 放行 TCP `443`。`npm run deploy` 会检查配置并根据证书目录加载 `compose.turn-tls.yaml`，启动后检查 `/healthz`、`/api/readyz`、容器内 STUN 与 TURN/TLS 握手。`npm run deploy -- --verify-only` 可单独检查配置。

这个配置直接发布 coturn 的 TLS 监听。如果站点 HTTPS 代理已占用 TCP `443`，可将 TURN 放在单独的公网地址，并通过 `TURN_TLS_BIND` 绑定对应的主机地址。也可以用 `TURN_TLS_PORT` 发布到其他端口，同时调整 `TURN_URLS` 中的端口。普通 HTTP 反向代理路由无法转发 TURN/TLS。更换证书文件后，重启 `turn` 服务。

用两台位于不同网络的设备将 `iceTransportPolicy` 设为 `"relay"`，确认选中的候选路径确实经过中继，并验证双向语音。可以用 [Trickle ICE](https://webrtc.github.io/samples/src/content/peerconnection/trickle-ice/) 按地址检查候选收集。

## 单进程部署

小规模单机环境可以由 Node.js 同时托管前端和 WebSocket：

```bash
npm ci
npm run check
NODE_ENV=production HOST=127.0.0.1 PORT=4173 SERVE_STATIC=true npm start
```

在 `4173` 端口前配置 TLS 反向代理，并正确转发 `/ws` 的 WebSocket Upgrade。使用 systemd、Docker 或其他进程管理器托管 Node.js，并确保其发送 `SIGTERM` 且等待优雅退出。

## 健康检查与日志

- `GET /healthz` 用于存活检查。
- `GET /readyz` 用于就绪检查；由 Node.js 托管前端时，还会检查 `dist/index.html` 是否存在。
- 生产日志以单行 JSON 输出到 stdout。应由容器平台采集 stdout/stderr，不在容器内写日志文件。

## 扩容边界

资源、来源、用户、登录会话、观看历史以及房间检查点保存在 PostgreSQL。运行中的成员连接和房主选举由一个 Node.js 进程维护，因此后端保持一个副本；横向扩容前需实现跨实例事件投递和房间路由。旧 `data/*.json` 仅在数据库没有对应记录时用于首次迁移，后续写入不会更新旧文件。

# MeshCinema · 分布式 P2P 同步观影直播平台

一个结合 **分布式 P2P 媒体后端（Go + FFmpeg）**、**Cloudflare Workers + Durable Objects（信令与节点注册中心）**、以及 **Cloudflare Pages 浏览器端 WebRTC DataChannel P2P 互传** 的同步观影直播项目。

## 架构概览

```
                     ┌─────────────────────────────────────────┐
                     │          Cloudflare Edge                │
                     │  ┌───────────────┐   ┌───────────────┐  │
                     │  │ CF Pages Web  │   │ CF Workers +  │  │
                     │  │ - 观影大厅/弹幕│   │ Durable Obj   │  │
                     │  │ - P2P 监控面板│   │ - RoomDO 信令  │  │
                     │  │ - 管理员播控台│   │ - RegistryDO  │  │
                     │  └───────┬───────┘   └───────┬───────┘  │
                     └──────────┼───────────────────┼──────────┘
                                │ WebSocket + HTTP  │ Heartbeat
                    ┌───────────▼───────────────────▼───────────┐
                    │   浏览器观众 WebRTC DataChannel P2P Mesh   │
                    │  [观众 A] ◄── .ts 分片直传 ──► [观众 B]    │
                    └───────────┬───────────────────┬───────────┘
                                │ HTTP 边缘回源 (未命中 P2P 时)
     ┌──────────────────────────▼───────────────────▼──────────────────────────┐
     │                    分布式 Go 媒体后端 P2P Mesh                           │
     │   ┌──────────────────────┐    Gossip + P2P    ┌──────────────────────┐  │
     │   │ Origin / Hybrid 节点  │◄═════════════════►│ Edge / Relay 节点群   │  │
     │   │ - 预上传影片实时直播  │  分片广播 & 按需拉取 │ - 传递式节点发现      │  │
     │   │ - RTMP / SRT 推流接入│  LRU 缓存 & 单飞去重 │ - 自动预取 / 按需回源 │  │
     │   │ - HTTP HLS PUT 推流  │                    │ - 向浏览器提供 HLS 边 │  │
     │   └──────────────────────┘                    └──────────────────────┘  │
     └─────────────────────────────────────────────────────────────────────────┘
```

## 目录结构

- `services/node` — **分布式媒体后端节点（Go，零第三方 Go 依赖）**
  - `internal/p2p`: 节点握手、传递式 Peer 发现、Gossip 分片广播（带 MsgID 去重与跳数 TTL）、Singleflight 防击穿 P2P 分片拉取。
  - `internal/ingest`: FFmpeg 预上传影片实时直播（VOD-to-Live，支持循环/转码）、RTMP 监听推流、SRT 监听推流、以及无需服务端 FFmpeg 的 HTTP HLS PUT 直接推流。
  - `internal/media`: 线程安全 LRU 分片内存缓存、动态 HLS m3u8 合成、片库持久化。
  - `internal/signaling`: 定期向 Cloudflare Workers `RegistryDO` 上报心跳与频道状态。
- `apps/signaling` — **Cloudflare Workers + Durable Objects**
  - `RoomDO`: WebRTC Offer/Answer/ICE 信令中继、部分网状（Partial Mesh）邻居推荐、分片 `HAVE` 索引、观影聊天室与弹幕广播、全房 P2P 流量统计。
  - `RegistryDO`: 分布式 Go 后端节点注册与健康存活维护，聚合频道与边缘节点列表。
- `apps/web` — **Cloudflare Pages 前端（React + Vite + Tailwind + hls.js）**
  - `src/p2p/p2pEngine.ts`: 浏览器 WebRTC DataChannel 16KB 分块二进制协议、背压控制、本地 LRU 缓存、Seeding 广播。
  - `src/p2p/hlsP2pLoader.ts`: 自定义 `hls.js` 分片加载器（优先浏览器 P2P 互传，超时/未命中自动切换并回源分布式后端边缘节点）。
  - `src/pages/WatchPage.tsx`: 同步直播播放器 + 实时弹幕 + 聊天室 + 浏览器 P2P 流量监控面板。
  - `src/pages/AdminPage.tsx`: 管理员后台（频道管理、视频大文件流式上传、VOD 开播/停播、OBS RTMP/SRT/HTTP 推流指引、分布式后端节点互联）。

## 本地快速启动

### 1. 安装依赖

```bash
pnpm install
```

### 2. 启动 Cloudflare Workers 信令与注册中心（端口 8787）

```bash
pnpm dev:signaling
```

### 3. 启动分布式 Go 媒体后端集群（支持多节点 P2P 互联）

**方式 A：直接运行两个本地 Go 节点组成 P2P 网络**

终端 1（源节点 Origin，监听 8080）：
```bash
cd services/node
go run ./cmd/node \
  -node-id origin-1 \
  -role origin \
  -listen :8080 \
  -public-url http://localhost:8080 \
  -signaling-url http://localhost:8787 \
  -admin-token dev-admin-token \
  -data-dir ./data-origin-1
```

终端 2（边缘节点 Edge，监听 8081，通过 P2P 连接 origin-1）：
```bash
cd services/node
go run ./cmd/node \
  -node-id edge-1 \
  -role edge \
  -listen :8081 \
  -public-url http://localhost:8081 \
  -bootstrap-peers http://localhost:8080 \
  -signaling-url http://localhost:8787 \
  -admin-token dev-admin-token \
  -data-dir ./data-edge-1
```

**方式 B：Docker Compose 一键启动 3 节点（自带 FFmpeg）**
```bash
docker compose up --build
```

### 4. 启动前端网页（端口 5173）

```bash
pnpm dev:web
```

打开浏览器访问：
- 放映大厅：`http://localhost:5173/`
- 管理后台：`http://localhost:5173/admin`（默认 Token：`dev-admin-token`）
- 打开 **两个浏览器标签页** 进入同一个放映厅即可观察浏览器间 WebRTC DataChannel P2P 互传！

## 部署到 Cloudflare 线上环境

1. **部署信令 Worker（Workers + Durable Objects）**
   ```bash
   cd apps/signaling
   npx wrangler secret put ADMIN_TOKEN
   npx wrangler deploy
   ```
   记录部署后的 Worker 域名，例如 `https://p2p-media-signaling.<account>.workers.dev`。

2. **部署前端网页到 Cloudflare Pages**
   ```bash
   cd apps/web
   VITE_SIGNALING_URL=https://p2p-media-signaling.<account>.workers.dev \
   VITE_BACKEND_URL=https://edge1.your-domain.com \
   pnpm build
   npx wrangler pages deploy dist --project-name p2p-media-web
   ```
   也可以直接绑定 GitHub 仓库到 Cloudflare Pages，构建命令设为 `pnpm --filter @p2p-media/web build`，输出目录为 `apps/web/dist`。

3. **部署多台分布式 Go 媒体节点**
   在任意 Linux 服务器 / VPS 上部署 `services/node`（配置 HTTPS 域名，推荐配合 Caddy/Nginx 或 Cloudflare Tunnel 暴露 `PUBLIC_URL`），所有节点设置相同的 `SIGNALING_URL`、`ADMIN_TOKEN` 与 `P2P_SHARED_SECRET`，边缘节点通过 `BOOTSTRAP_PEERS` 指向任意已有节点即可自动发现全网并组成 P2P 媒体分发网络。

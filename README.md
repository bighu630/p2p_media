# MeshCinema · 分布式 P2P 同步观影直播平台

一个结合 **分布式 P2P 媒体后端（Go + FFmpeg）**、**Cloudflare Workers + Durable Objects（信令与节点注册中心）**、以及 **Cloudflare Pages 浏览器端 WebRTC DataChannel P2P 互传** 的同步观影直播项目。

## 架构概览

### 系统拓扑图

```mermaid
flowchart TB
    subgraph Ingest["媒体源与管理员推流"]
        Admin["管理员后台<br/>上传 MP4/MKV 影片"]
        OBS["OBS / FFmpeg<br/>RTMP · SRT · HTTP HLS PUT"]
    end

    subgraph CF["Cloudflare Edge (Serverless)"]
        Pages["Cloudflare Pages<br/>Web 观影端 & 管理后台<br/>React + Vite + hls.js"]
        subgraph Workers["Cloudflare Workers + Durable Objects"]
            RoomDO["RoomDO (按放映厅隔离)<br/>WebRTC 信令 · Partial Mesh 邻居<br/>分片 HAVE 索引 · 聊天与弹幕"]
            RegistryDO["RegistryDO (全局)<br/>后端节点心跳注册 · 频道聚合"]
        end
    end

    subgraph Viewers["前端浏览器 P2P Swarm (WebRTC DataChannel)"]
        V1["观众浏览器 A<br/>LRU 缓存 + P2P Seeder"]
        V2["观众浏览器 B<br/>LRU 缓存 + P2P Seeder"]
        V3["观众浏览器 C<br/>LRU 缓存 + P2P Seeder"]
        V1 <-->|"WebRTC DataChannel<br/>.ts 分片直传"| V2
        V2 <-->|"WebRTC DataChannel<br/>.ts 分片直传"| V3
        V1 <-->|"WebRTC DataChannel<br/>.ts 分片直传"| V3
    end

    subgraph Backend["分布式 Go 媒体后端 P2P Mesh"]
        Origin["Origin / Hybrid 节点<br/>FFmpeg VOD-to-Live / RTMP / SRT<br/>HLS 实时切片 & LRU 缓存"]
        Edge1["Edge 节点 1<br/>Gossip 自动预取 / 按需回源"]
        Edge2["Edge 节点 2<br/>传递式发现 / Singleflight 防击穿"]
        Origin <==>|"后端 P2P Mesh<br/>Gossip 广播 & 分片拉取"| Edge1
        Edge1 <==>|"后端 P2P Mesh<br/>Gossip 广播 & 分片拉取"| Edge2
        Origin <==>|"后端 P2P Mesh"| Edge2
    end

    Admin -->|"流式上传 & 开播控制"| Origin
    OBS -->|"RTMP / SRT / HTTP PUT"| Origin

    Pages -.->|"加载前端应用"| V1
    Pages -.->|"加载前端应用"| V2
    Pages -.->|"管理 API 控制台"| Admin

    V1 <-->|"WebSocket 信令 / 弹幕"| RoomDO
    V2 <-->|"WebSocket 信令 / 弹幕"| RoomDO
    V3 <-->|"WebSocket 信令 / 弹幕"| RoomDO

    Origin -->|"定时心跳 & 频道上报"| RegistryDO
    Edge1 -->|"定时心跳 & 频道上报"| RegistryDO
    Edge2 -->|"定时心跳 & 频道上报"| RegistryDO

    V1 -.->|"m3u8 & P2P 未命中回源"| Edge1
    V2 -.->|"m3u8 & P2P 未命中回源"| Edge1
    V3 -.->|"m3u8 & P2P 未命中回源"| Edge2
```

### 直播分片 P2P 分发时序

```mermaid
sequenceDiagram
    autonumber
    participant Source as 推流端 / 预上传视频
    participant Origin as Go Origin 节点
    participant Edge as Go Edge 节点群
    participant Room as CF Worker RoomDO
    participant VA as 观众 A (浏览器)
    participant VB as 观众 B (浏览器)

    Source->>Origin: RTMP / SRT / VOD-to-Live 产出 seg_00010.ts
    Origin->>Edge: Gossip 广播 SEGMENT_ANNOUNCE (含 m3u8)
    Edge->>Origin: 后端 P2P 拉取 seg_00010.ts 并写入 LRU 缓存
    VA->>Edge: HTTP GET /hls/cinema-1/index.m3u8 & seg_00010.ts
    Edge-->>VA: 返回分片 (X-P2P-Fetched: true)
    VA->>Room: 上报 HAVE(seg_00010.ts)
    VA->>VB: DataChannel 直推 HAVE(seg_00010.ts)
    VB->>VA: WebRTC DataChannel REQ(seg_00010.ts)
    VA-->>VB: 16KB 分块二进制流传输 seg_00010.ts
    Note over VB: 命中 P2P，零源站带宽消耗；<br/>若超时或未命中则自动回源 Edge 节点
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

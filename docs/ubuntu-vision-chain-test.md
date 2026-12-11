# Ubuntu 视频链路测试指南（无手机 GPS 版）

本指南对应专用测试分支 `test/ubuntu-vision-chain`，用于在 Ubuntu 主机上验证真实摄像头采集、MJPEG 实时推流、`WS /ws/vision/events` 与前端分屏 HUD 全链路，同时用合成 WGS-84 心跳替代真机 iPhone GPS。

> [!IMPORTANT]
> 请在测试分支 `test/ubuntu-vision-chain` 上拉取和联调，不要直接修改或推送 `main`。本地环境文件、高德凭证和临时数据库均已被 `.gitignore` 忽略，禁止强制提交入库。

---

## 1. 在 Ubuntu 上切到测试分支

```bash
git fetch origin
git checkout -b test/ubuntu-vision-chain origin/test/ubuntu-vision-chain
```

如果本地已存在同名分支，执行：

```bash
git fetch origin
git checkout test/ubuntu-vision-chain
git pull --ff-only origin test/ubuntu-vision-chain
```

---

## 2. Ubuntu 宿主机前置检查

> [!NOTE]
> 默认 [docker-compose.yml](../docker-compose.yml) 未挂载 `/dev/video*` 设备也未透传 `VISION_SOURCE`，测试真实 USB/V4L2 摄像头时请直接在 Ubuntu 宿主机运行，不要使用默认容器配置。

1. **后端虚拟环境与视觉依赖**（Python 3.11+）：
   ```bash
   cd backend
   python3 -m venv .venv
   .venv/bin/python -m pip install -e '.[dev,vision]'
   cd ..
   ```
   若仓库根目录已存在 `backend/.venv`，只需在 `backend/` 内确认已安装 `.venv/bin/python -m pip install '.[vision]'`。
2. **前端依赖**：
   ```bash
   npm --prefix frontend ci
   ```
3. **摄像头设备与权限**：
   ```bash
   ls -l /dev/video* /dev/v4l/by-id/ 2>/dev/null
   groups
   ```
   若当前用户不在 `video` 组导致无权打开 `/dev/video0`，执行 `sudo usermod -aG video "$USER"` 后重新登录会话。USB 设备重启后编号可能变化，优先使用 `/dev/v4l/by-id/` 下的稳定路径。

---

## 3. 创建本地未跟踪配置 `.env.ubuntu.local`

在仓库根目录新建 `.env.ubuntu.local`（不要提交 Git，以下令牌仅为示例占位）：

```dotenv
GPS_DEVICE_TOKENS_JSON={"ubuntu-sim":"replace-with-random-token"}
VISION_SOURCE=/dev/video0
VISION_ROTATE=auto
VISION_TARGET_FPS=15
VISION_JPEG_QUALITY=80
# 如需从局域网另一台 Mac 或 iPad 访问 Ubuntu 前端，请加入实际访问 Origin
VISION_ALLOWED_ORIGINS=http://<ubuntu-ip>:5173,http://127.0.0.1:5173,http://localhost:5173
```

参数说明：
- `VISION_SOURCE`：支持 `/dev/video0`、`/dev/v4l/by-id/...`、`rtsp://...`，也可先填本地 `.mp4` 路径做基准对照。
- `VISION_ROTATE`：`auto` | `0` | `90` | `180` | `270`。若发现画面倒置或旋转 90°，改成对应角度后重启后端即可（`NormalizedBBox` 与视频帧使用同一旋正后坐标系）。
- `VISION_ACCESS_TOKEN`：**测试时请保持未设置/留空**，因为当前前端 `VisionGatewayClient` 不会主动携带该 Bearer/Query 令牌。

---

## 4. 第一阶段：纯视频链路隔离测试（不依赖 GPS 与高德）

先验证摄像头采集 → `VisionStreamManager` → `/video/live.mjpeg` 本身是否实时、流畅、方向正确：

1. 启动单 worker 后端：
   ```bash
   backend/.venv/bin/uvicorn app.main:app --app-dir backend --env-file .env.ubuntu.local --host 0.0.0.0 --port 8000
   ```
2. 触发预热并查看状态（建议加 `--noproxy '*'` 避免本机代理干扰）：
   ```bash
   curl --noproxy '*' -X POST http://127.0.0.1:8000/api/vision/prewarm
   curl --noproxy '*' http://127.0.0.1:8000/api/vision/status
   ```
   正常情况下 `camera_state` 会进入 `prewarming` 或 `streaming`，且能看到非零的 `frame_width` / `frame_height`。
3. 直接用浏览器打开视频流：
   - Ubuntu 本机：`http://127.0.0.1:8000/video/live.mjpeg`
   - 局域网 Mac / iPad：`http://<ubuntu-ip>:8000/video/live.mjpeg`
4. 测完第一阶段后主动释放摄像头，避免后续端口或设备占用：
   ```bash
   curl --noproxy '*' -X POST http://127.0.0.1:8000/api/vision/release
   ```

---

## 5. 第二阶段：无手机 GPS 的前端全链路分屏测试

### 5.1 启动前端 Vite 服务

在另一个终端运行（Vite 会将 `/api`、`/video`、`/ws` 代理到本机 `:8000`）：

```bash
npm --prefix frontend run dev -- --host 0.0.0.0 --port 5173
```

### 5.2 启动合成 GPS 心跳（替代手机 `GpsSender`）

前端实车模式解锁「开始导航」只需收到新鲜（`< 10s`）且 `accuracy_m <= 50` 的 WGS-84 定位。在第三个终端运行仓库自带的 [simulate_gps_sender.py](../scripts/simulate_gps_sender.py)：

- **方式 A：静止定位心跳**（仅测试视频分屏、HUD 与手动 OCR `ON`）：
  ```bash
  python3 scripts/simulate_gps_sender.py --env-file .env.ubuntu.local --device-id ubuntu-sim
  ```
- **方式 B：直线逼近合成轨迹**（测试行程推进及 OCR `AUTO` 在剩余 `< 150m` 自动激活）：
  ```bash
  python3 scripts/simulate_gps_sender.py \
    --env-file .env.ubuntu.local \
    --device-id ubuntu-sim \
    --lat 22.3734 --lon 113.5786 \
    --dest-lat 22.3752 --dest-lon 113.5786 \
    --speed-mps 8.0
  ```
- 若只想先检查生成的 JSON 载荷而不发请求，可运行：
  ```bash
  python3 scripts/simulate_gps_sender.py --dry-run --count 2
  ```

### 5.3 浏览器联调流程

1. 打开 `http://<ubuntu-ip>:5173/amap.html?mode=live`（本机可用 `127.0.0.1`）。
2. 若未配置 `frontend/.env.local`，先点击右上角「Key 配置」填入高德 Key 与安全密钥。
3. 确认状态栏显示实车 GPS 在线（`normal`）。
4. 搜索并选中一个目标 POI → 单图自动预览路线，同时后端自动调用 `/api/vision/prewarm` 预热摄像头（此时暂不显示视频）。
5. 点击 **开始导航** → 左侧抽屉自动收起，进入 40/60 分屏：
   - 左侧高德地图进入跟车视角；
   - 右侧显示真实摄像头 MJPEG 视频流，左上角/左下角展示固定导航 HUD；
   - 测试拖拽分割条、全屏视频切换（退出全屏不应重启摄像头）、右上角 OCR `ON` 对准写有目标店名的测试牌确认绿框锁定、OCR `OFF` 立即清框；
   - 点击结束导航并二次确认 → 回到单图搜索态，调用 `curl --noproxy '*' http://127.0.0.1:8000/api/vision/status` 验证 `camera_state` 回到 `off`。

---

## 6. 验收记录与常见问题排查

### 建议记录的实测数据

| 检查项 | 关注内容 |
| --- | --- |
| 摄像头硬件与源 | 型号、接口（USB / RTSP）、实际分辨率与 `VISION_TARGET_FPS` |
| 视频传输延迟 | 摄像头前挥手到浏览器画面显示的主观延迟、局域网 Wi-Fi 下是否卡顿 |
| 协议是否需要升级 | 若 MJPEG 在 Wi-Fi 带宽或帧同步上不达标，作为升级 WebRTC/MediaMTX 阶段的依据 |
| 画面方向与对齐 | `VISION_ROTATE` 取值、`object-fit: contain` 下绿框是否贴合招牌 |
| 启停与容错 | 拔插/遮挡摄像头是否仅右侧报错而不中断导航；结束导航后 `/dev/video*` 是否正常释放 |

### 常见问题

- **访问 `/video/live.mjpeg` 或 `/ws/vision/events` 返回 `403` / WebSocket `1008`**：检查浏览器地址栏的 `http://host:port` 是否已加入 `.env.ubuntu.local` 的 `VISION_ALLOWED_ORIGINS`（若通过 Nginx 容器暴露非 80 端口，已在本分支修复 `/video/` 与 `/ws/` 的 `$http_host` 转发）。
- **摄像头提示 `unavailable` 或打不开**：确认没有同时运行 `stream_runner.py` 或其他占用 `/dev/video0` 的程序（V4L2 为独占打开）；确认用户在 `video` 组。
- **本机命令走系统代理导致连不上 `127.0.0.1`**：`simulate_gps_sender.py` 默认对 `127.0.0.1`/`localhost` 绕过 `HTTP_PROXY`（可用 `--use-proxy` 覆盖）；`curl` 请加 `--noproxy '*'`。
- **局域网设备打不开页面**：确认 Ubuntu 防火墙已放行 TCP `5173`（Vite）与 `8000`（FastAPI）。

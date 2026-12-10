# 智能车载导航系统

使用高德 JS API v2.0 的实时导航与手动演示系统，配套设备无关的 WGS-84 GPS 总线和 iPhone `GpsSender`。旧 MapLibre/OSRM 离线地图、路线规划、回放与本地 OSM POI 检索已移除。

## 本地启动

已有依赖环境可直接使用；首次准备环境需自行安装 `backend/pyproject.toml` 和 `frontend/package-lock.json` 声明的依赖。

1. 复制 `frontend/.env.example` 为 `frontend/.env.local`，填写 `VITE_AMAP_KEY` 与 `VITE_AMAP_SECURITY_KEY`；也可在页面「Key 配置」中填写。不要提交真实凭证。
2. 在仓库根目录创建未跟踪的 `.env.gps.local`，内容如下。将占位文本替换为随机设备令牌，并在手机上使用相同设备 ID/令牌：

```dotenv
GPS_DEVICE_TOKENS_JSON={"iphone":"replace-with-random-token"}
```

3. 从仓库根目录启动后端：

```bash
backend/.venv/bin/uvicorn app.main:app --app-dir backend --env-file .env.gps.local --host 0.0.0.0 --port 8000
```

4. 在另一个终端启动前端：

```bash
npm --prefix frontend run dev -- --host 127.0.0.1 --port 5173
```

打开 [实时导航](http://127.0.0.1:5173/amap.html?mode=live) 或 [手动演示](http://127.0.0.1:5173/amap.html)。根地址 `/` 会跳转到高德页并保留查询参数。实时模式使用手机/GNSS 定位；演示模式可填充测试点和模拟巡航。地图、搜索和算路需要联网及有效高德凭证。

iPhone USB 热点连接时，手机主机地址填 Mac 的 USB 网卡 IP（以实际配置为准，例如 `172.20.10.10`），端口 `8000`。允许定位、本地网络与精确位置，并保持 App 在前台。精度大于 100 米时暂停位置显示；10 秒无更新判离线。0.2 秒为发送间隔下限，实际采样频率取决于 CoreLocation。

## 容器运行

```bash
docker compose --env-file .env.gps.local up --build
```

只启动 API 与前端，默认绑定回环地址。USB/局域网手机接入需将 `GPS_LAN_BIND_ADDRESS` 设为 Mac 对应网卡的 IP 后再启动容器。Docker 构建上下文不包含本地环境文件；容器前端通过页面「Key 配置」设置高德凭证。

## 导航会话恢复（第四阶段）

后端使用 Python 标准库 SQLite 保存当前导航，浏览器刷新和后端进程重启后都会查询并恢复未过期会话。实车恢复分屏并等待有效新 GPS；Demo 恢复到最后同步的位置，保持暂停，由用户点击继续。进度每 5 秒同步，播放/OCR 操作会立即请求同步；尚未成功同步的几秒进度可能丢失。

默认数据库为启动工作目录下的 `data/navigation/sessions.sqlite3`，可在未跟踪的 `.env.gps.local` 中设置 `NAVIGATION_DB_PATH` 为固定绝对路径，避免换工作目录后读到另一份数据库。`NAVIGATION_SESSION_TTL_S` 默认 `3600`（至少 60 秒），连续无浏览器心跳达到该时间后会话过期。保留的是目的地、规划路线和最新进度，不记录原始 GPS 轨迹。数据库与日志文件已被 Git 忽略。

Docker 使用 `navigation-state` 命名卷，重建容器保留会话；删除该卷会丢失会话。多个标签页可查看同一会话，写入冲突时自动重新获取后端状态。后端不可用时显示恢复提示并自动退避重试，也可手动重试；地图故障有独立重试入口。

导航接口与 GPS 接收层独立，拒绝不受信任的跨站 Origin，沿用当前本地/受信任局域网部署边界；`VISION_ACCESS_TOKEN` 只限制摄像头接口，不会阻断 Demo 导航会话。

## 检查与测试

```bash
cd backend
.venv/bin/python -m pytest -q
```

从仓库根目录执行：

```bash
npm --prefix frontend test
npm --prefix frontend run build
bash scripts/smoke_test.sh
```

冒烟检查需先启动本地服务，仅检查页面与本地 API，不调用高德或收费语音服务。

## 保留功能与安全边界

- `frontend/src/amap-*`：高德导航、GCJ-02 路线匹配、静止平滑、偏航节流；`coord-transform.ts` 负责 WGS-84/GCJ-02 边界转换。
- `backend/app/gps/`：GPS 鉴权接收、去重/时效校验、在线快照与 WebSocket 广播；`/api/health` 用于健康检查。
- `ios/GpsSender/`：前台定位发送、Keychain 令牌保存、离线轨迹录制与导出；[iOS 指南](ios/README.md)。
- `scripts/analyze_gps_recording.py`：分析用户自行导出的录制文件；真实坐标和轨迹不可入库。
- `/api/voice/transcribe`：保留可选腾讯云转写适配，需独立配置凭证和可选依赖；当前高德页使用浏览器语音识别，不会自动调用该接口。

`.gitignore` 防止环境文件、轨迹、私钥与生成文件被误提交；`.dockerignore` 阻止这些文件进入构建上下文。高德浏览器 Key 在运行页面中可见，环境变量并不把它变为浏览器端秘密，应在控制台配置适用的域名等使用限制。当前源码扫描不等于历史清理：旧提交中出现过的凭证必须轮换，不能继续使用。

详见 [架构](ARCHITECTURE.md)、[开发说明](DEVELOPMENT.md) 与 [隐私规范](DATA_POLICY.md)。历史方案位于 `docs/superpowers/`，不代表当前运行架构。

## Ubuntu 车载摄像头识别

视觉进程直接在能访问摄像头的 Ubuntu 主机上运行。使用 Python 3.11 或更新版本，在 `backend` 目录的虚拟环境中安装 `python -m pip install '.[vision]'`。

USB 摄像头使用 V4L2 设备路径。设备重启后编号可能变化，有稳定设备链接时可使用 `/dev/v4l/by-id/` 下的路径。

```bash
cd backend
python -m app.vision.stream_runner --source /dev/video0 --target-name '芙蓉餐馆' --events
```

RTSP 摄像头可通过环境变量传入 URL。先向当前进程环境注入 `VISION_SOURCE`，再运行：

```bash
python -m app.vision.stream_runner --target-name '芙蓉餐馆' --events
```

`--events` 将每帧识别结果以 JSON Lines 写到标准输出，将运行摘要写到标准错误。联调时可加 `--max-frames 120`，检查输出中是否出现 `ocr_ran: true`，以及目标出现在画面并满足连续命中门限时是否出现 `state: "locked"`。网络流默认打开和读取超时各为 5 秒。已运行的实时流断开后默认最多重新打开 3 次，重连后重新确认识别目标。无法恢复时进程以非零状态退出。

实时流达到连续读取失败阈值时，进程会在等待重连前输出 `state: "lost"`、`bbox: null` 和 `frame_available: false`。消费者收到后应立即清除识别框。该通知的 `frame_index` 指向下一帧，通知本身不计入处理帧数。恢复后的第一帧使用同一索引，且 `frame_available: true`。恢复后的识别重新累计连续命中次数。

重连成功后重新读取源 FPS 和自动旋转元数据，`effective_fps` 报告最近成功打开的源的 FPS（无效值回退至 30）。显式 `--rotate` 设置继续生效。标注 MP4 的帧率与尺寸在写入首帧时确定，之后保持固定，后续帧按该尺寸缩放。

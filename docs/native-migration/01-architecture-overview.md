# 01 — 系统目标架构总览

> **基线**：`origin/main` @ `d422fac83c6ca093a784e084ac26d3255e6c894f`  
> **适用范围**：Ubuntu 平台原生 Qt 6 / QML 车载导航与 AR 视觉实验系统

---

## 1. 设计目标与架构不变量

目标架构将原高德 Web 前端承担的「展示 + 导航状态机 + 语音交互」迁移至原生 Qt 6 / QML / PySide6 应用，同时保持后端 GPS 总线、iOS 采集端与 Vision 视觉管道的独立性与可复用性。

### 六项强制架构不变量

1. **视频采集单一所有者（Single-Owner Capture）**：同一 V4L2 设备（如 `/dev/video0`）或 RTSP 流在任一时刻只能由唯一一个采集所有者打开与解码，再向 UI 预览与 OCR 消费端分发帧，杜绝设备抢占与重复解码。
2. **OCR 严禁阻塞 QML 主线程**：RapidOCR 推理、图像缩放与文本匹配必须运行在独立工作线程或独立进程中；QML 主线程/渲染线程仅接收轻量化 `VisionFrameEvent`（含归一化 `bbox`）并在 GPU 上绘制原生覆盖层。
3. **原生地图与导航服务严格解耦**：地图渲染器（Map Renderer）仅负责底图显示、相机控制（中心/缩放/航向/倾角）与矢量覆盖层（路线、车标、POI 标记）；POI 搜索、算路、路线匹配与偏航重算由独立的 `Provider` 与 `Controller` 承担。
4. **内部标准坐标系恒为 WGS-84**：后端 GPS 总线、应用内部状态存储、导航–视觉协调器统一使用 WGS-84 显式 `lat`/`lon` 字段；GCJ-02 等外部坐标系转换严格限制在外部地图/算路适配层边界。
5. **Vision 保持独立可执行与可测试**：`backend/app/vision/` 的纯算法模块与 `stream_runner.py` CLI 必须继续支持脱离 Qt UI 独立运行离线 MP4 与实机摄像头测试。
6. **进程故障隔离**：Qt 原生 UI 应用异常退出或重启时，不得导致 FastAPI GPS 总线崩溃、丢失已注册设备令牌配置，或使独立运行的摄像头/视觉服务陷入僵尸设备占用状态。

---

## 2. 五层目标架构

```mermaid
flowchart TB
    subgraph L1["Layer 1 — Native UI (Qt 6 / Qt Quick / QML)"]
        UI_NAV["Navigation View<br/>(Native Map + Route + Vehicle)"]
        UI_AR["Camera / AR View<br/>(VideoOutput + Native BBox Overlay)"]
        UI_SEARCH["Destination Search Panel"]
        UI_VOICE["Voice Interaction HUD"]
        UI_STATUS["System Status Bar<br/>(GPS / Vision / Net / Mode)"]
        UI_WIN["Window & Fullscreen Shell<br/>(Touch / Kiosk / Windowed)"]
    end

    subgraph L2["Layer 2 — Native Application Core (Python + PySide6)"]
        STORE["Application State Store<br/>(Live / Demo Mode Isolation)"]
        NAV_CTRL["Navigation Controller<br/>(Route Matcher + Rerouting Throttle)"]
        GPS_CTRL["GPS Controller<br/>(Online Heartbeat + Jitter Filter)"]
        VIS_CTRL["Vision Controller<br/>(Target Sync + Event State)"]
        AR_COORD["Navigation-Vision Coordinator<br/>(Distance Trigger + Target Generation)"]
        VOICE_CTRL["Voice Controller<br/>(Capture State + Intent Parser)"]
        LIFE["Lifecycle Manager<br/>(Startup / Graceful Shutdown / Recovery)"]
    end

    subgraph L3["Layer 3 — Adapters & Boundaries"]
        MAP_ADP["Native Map Adapter<br/>(Qt Location OSM / MapLibre Qt)<br/>[Coord Boundary]"]
        POI_ADP["POI Search Provider<br/>(Pluggable HTTP/Local Adapter)"]
        ROUTE_ADP["Routing Provider<br/>(Pluggable HTTP Adapter)<br/>[Coord Boundary]"]
        GPS_CLI["GPS Client<br/>(WS /ws/gps/live + HTTP Fallback)"]
        VIS_CLI["Vision Event Client<br/>(IPC / In-Proc Bridge)"]
        CAM_ADP["Camera Frame Adapter<br/>(Single-Owner Capture -> QVideoSink + OCR Queue)"]
    end

    subgraph L4["Layer 4 — Existing & Retained Services"]
        GPS_BUS["FastAPI GPS Bus<br/>(/api/gps/*, /ws/gps/live)"]
        IOS_GPS["iOS GpsSender<br/>(USB / LAN + Offline Recording)"]
        VIS_PIPE["Vision Pipeline<br/>(TargetPoiVisionPipeline + Matcher + Tracker)"]
        OCR["RapidOCR Runtime<br/>(ONNXRuntime Worker)"]
        CAM_RUN["Camera Stream Runner<br/>(V4L2 / RTSP Standalone CLI)"]
        VOICE_SVC["Optional Voice Service<br/>(/api/voice/transcribe - Tencent ASR)"]
    end

    subgraph L5["Layer 5 — Hardware & External Providers"]
        UBUNTU["Ubuntu Host<br/>(GPU / Wayland or X11 / Touch Display)"]
        CAM_HW["USB (V4L2) / RTSP Camera"]
        GNSS_HW["iPhone / iPad / USB-Serial GNSS"]
        EXT_MAP["Online Map Tiles / Styles &<br/>Routing / POI Providers"]
    end

    L1 <-->|"Qt Signals/Slots & Q_PROPERTY"| L2
    STORE --- NAV_CTRL
    STORE --- GPS_CTRL
    STORE --- VIS_CTRL
    STORE --- AR_COORD
    STORE --- VOICE_CTRL
    LIFE --- STORE

    NAV_CTRL --> MAP_ADP
    NAV_CTRL --> POI_ADP
    NAV_CTRL --> ROUTE_ADP
    GPS_CTRL --> GPS_CLI
    VIS_CTRL --> VIS_CLI
    VIS_CTRL --> CAM_ADP
    AR_COORD --> NAV_CTRL
    AR_COORD --> GPS_CTRL
    AR_COORD --> VIS_CTRL
    VOICE_CTRL --> VOICE_SVC

    GPS_CLI <-->|"WS / HTTP (WGS-84)"| GPS_BUS
    IOS_GPS -->|"POST /api/gps/fixes"| GPS_BUS
    CAM_ADP -->|"Raw Frame (Read-Only)"| VIS_PIPE
    VIS_PIPE --> OCR
    VIS_CLI <-->|"VisionFrameEvent"| VIS_PIPE
    CAM_RUN -.->|"Standalone Mode"| VIS_PIPE

    MAP_ADP --> EXT_MAP
    POI_ADP --> EXT_MAP
    ROUTE_ADP --> EXT_MAP
    CAM_ADP --> CAM_HW
    CAM_RUN -.-> CAM_HW
    GNSS_HW --> IOS_GPS
    GNSS_HW -.->|"Future Serial/USB Adapter"| GPS_BUS
    L1 --> UBUNTU
```

---

## 3. 模块依赖图

模块依赖严格遵循**单向向下依赖 + 契约驱动（Protocol / Pydantic Model）**原则，防止循环依赖与高德/图商私有类型渗透到核心层：

```mermaid
flowchart LR
    QML["native_app/qml/<br/>(QML Views & Components)"] --> CORE["native_app/core/<br/>(State Store, Controllers, Coordinator)"]
    CORE --> CONTRACTS["shared_contracts/<br/>(WGS-84 GPS, Route, POI, Vision Models)"]
    CORE --> ADAPTERS["native_app/adapters/<br/>(Map, Routing, POI, GPS, Vision, Camera, Voice)"]
    ADAPTERS --> CONTRACTS
    ADAPTERS -->|"HTTP/WS Only"| GPS_PKG["backend/app/gps/ & api/gps.py"]
    ADAPTERS -->|"Python API or IPC"| VIS_PKG["backend/app/vision/"]
    ADAPTERS -->|"HTTP (Optional)"| VOICE_PKG["backend/app/api/voice.py"]
    VIS_PKG --> CONTRACTS
```

### 关键依赖规则

- `backend/app/gps/` **禁止**依赖 `native_app/`、任何 Qt 库或任何图商坐标/业务模型。
- `backend/app/vision/` **禁止**依赖 `PySide6` / Qt，确保无头服务器与 CLI 回归测试零 GUI 依赖。
- `native_app/core/` 仅处理标准 WGS-84 坐标与抽象 `Route` / `Destination` / `VisionFrameEvent` 模型，不得直接解析高德或 OSM 原始 JSON。
- 所有坐标转换（`WGS-84 ↔ GCJ-02`）与坐标顺序映射（`{lat, lon} ↔ [lon, lat]`）集中在 `native_app/adapters/coord_transform.py`（移植自现有 `frontend/src/coord-transform.ts` 并保持确定性单测一致）。

---

## 4. 进程边界与故障隔离模型

为保证实车环境下「UI 崩溃不丢定位、OCR 算力抖动不卡界面、摄像头资源可安全回收」，系统采用**多进程隔离 + 有界异步队列**模型：

```mermaid
flowchart LR
    subgraph P1["Process 1: FastAPI Backend Service (systemd: nav-gps-bus)"]
        FASTAPI["uvicorn (1 worker)<br/>/api/gps/*, /ws/gps/live<br/>/api/voice/transcribe (optional)"]
    end

    subgraph P2["Process 2: Native Qt Application (systemd: nav-qt-ui)"]
        QT_MAIN["Qt Main / QML Render Thread<br/>(60 FPS UI, MapView, VideoOutput, BBox)"]
        QT_IO["Async I/O & Controllers<br/>(GPS WS Client, Routing HTTP, Coordinator)"]
        CAP_THREAD["Single-Owner Camera Capture Thread<br/>(V4L2 / RTSP Decode -> QVideoSink)"]
        QT_MAIN <-->|"QueuedConnection Signals"| QT_IO
        CAP_THREAD -->|"QVideoFrame -> QVideoSink"| QT_MAIN
    end

    subgraph P3["Process 3: Vision OCR Worker (Subprocess / Optional Daemon)"]
        OCR_PROC["TargetPoiVisionPipeline + RapidOCR<br/>(Bounded Latest-Frame Queue / IPC)"]
    end

    DEV["iPhone GpsSender / USB GNSS"] -->|"HTTP POST (LAN/USB)"| FASTAPI
    FASTAPI <-->|"WebSocket /ws/gps/live"| QT_IO
    CAM["USB /dev/video* or RTSP"] -->|"Exclusive Owner"| CAP_THREAD
    CAP_THREAD -->|"Latest Frame (Drop-Oldest / Shared Mem or Pipe)"| OCR_PROC
    OCR_PROC -->|"VisionFrameEvent (JSONL / Local Socket)"| QT_IO
```

### 进程边界职责与隔离保证

| 进程 | 职责 | 崩溃影响与恢复策略 |
| --- | --- | --- |
| **Process 1: FastAPI Backend** | 承载硬件无关 GPS 总线与可选语音转写；单 worker 保持内存快照一致 | 独立于 Qt 进程生命周期。若 Backend 重启，Qt `GPS Client` 在 10 秒心跳超时内标记离线并指数退避重连 `GET /api/gps/latest` + `/ws/gps/live`。 |
| **Process 2: Native Qt App** | 渲染原生地图、视频预览、AR 框、搜索与状态栏；运行导航与协调状态机 | 若 Qt 进程异常退出：`systemd` 自动拉起；由于摄像头句柄由该进程或独立守护进程释放，重启后按 `open_capture` 重试策略恢复采集；GPS 总线不受任何影响。 |
| **Process 3: Vision OCR Worker** | 执行 RapidOCR、模糊匹配与单目标跟踪 | 若 OCR 进程因 ONNXRuntime/内存异常退出：Qt UI 立即收到断流/失联通知并清空 AR 框（`VisionState.LOST`），地图导航继续正常运行，由 `Lifecycle Manager` 限频重启 OCR Worker。 |

> **OPEN 设计项（Phase 4 冻结）**：Process 2 与 Process 3 之间的视频帧传递机制（方案 1：Qt 进程持有摄像头并通过 POSIX Shared Memory 将最新帧零拷贝/低拷贝送入 OCR 子进程；方案 2：独立 Camera+Vision Daemon 持有摄像头并同时向 Qt 推送预览帧与事件）将在 Phase 4 结合实机帧率与内存带宽基准测试后冻结。无论采用哪种方案，均严格满足「单一采集所有者」与「OCR 脱离 QML 主线程」两条红线。

---

## 5. 双模式隔离继承（Live vs. Demo）

继承现有高德 Web 前端的关键工程原则（`AGENTS.md`）：

- **📡 实车实时导航（`live`）**：由 `GPS Client` 驱动，执行 10 秒离线心跳检测、精度门限（`> 100m` 暂缓位置更新，`> 50m` 禁止触发偏航重算）、巡航态静止防抖平滑、导航态路线投影吸附与 3 次连续偏航 + 10 秒冷却节流重算。
- **🧪 手动演示 Demo（`demo`）**：由确定性模拟轨迹驱动，与实车实时状态、异步算路回调通过单调递增 `epoch` 严格隔离，切换模式立即作废在途异步回调，杜绝状态串台。

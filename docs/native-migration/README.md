# Navigation_system 原生 Qt 架构研究与迁移规划

> **分支**：`docs/native-qt-architecture-plan`  
> **研究基线**：`origin/main` @ `d422fac83c6ca093a784e084ac26d3255e6c894f`（含 PR #5：`Connect Ubuntu camera sources to live vision recognition`）  
> **文档状态**：规划与技术论证（Planning）— **本分支不修改任何业务代码，不创建 Qt 原型，不删除现有 Web 前端**  
> **核验日期**：2026-12-01

---

## 1. 迁移目标与边界

项目的长期目标是将 `Navigation_system` 从当前的高德 Web 导航系统，渐进式重构为运行在 **Ubuntu 平台上的完全原生 Qt 6 / QML 车载导航与 AR 视觉实验系统**。

### 硬性目标边界

- **无浏览器内核**：最终原生形态不使用浏览器、不使用 `Qt WebEngine`、不嵌入 Chromium 或 HTML 地图页面。
- **联网服务允许，渲染原生**：允许继续使用合法的联网地图瓦片/样式、POI 搜索与路线规划服务，但 UI、地图渲染、视频预览与 AR 框绘制必须采用原生 Qt 技术。
- **保留核心后端与视觉资产**：
  - 设备无关的 FastAPI WGS-84 GPS 总线（`/api/gps/*`、`/ws/gps/live`）与 iOS `GpsSender`。
  - 独立可运行、可测试的 Vision POI Recognition Pipeline（`backend/app/vision/`，含 RapidOCR、目标匹配、bbox 跟踪与 Ubuntu V4L2/RTSP 适配）。
  - 可选的后端语音转写服务（`/api/voice/transcribe`，腾讯云 ASR 适配）。
- **零破坏渐进迁移**：在原生系统通过最终 **Legacy Cutover Gate** 之前，现有 `frontend/`（高德 JS API v2.0 实时/Demo 双模式）保持完整可用，不被删除或破坏。

### 关于 `AGENTS.md` 现有约束的治理说明

当前主干 `AGENTS.md` 规定「当前仅维护高德导航栈」且「未获明确需求不得重新引入旧离线地图/MapLibre/OSRM」。本规划分支**不修改** `AGENTS.md`：

1. 本分支仅产出面向未来的原生 Qt 迁移架构与实施计划，不改变当前运行架构。
2. 规划中评估的 **MapLibre Native for Qt** 属于原生 C++/Qt 矢量渲染引擎，**绝不**重新引入已退役的 Web MapLibre GL JS 或本地 OSRM 离线路由栈。
3. **正式更新 `AGENTS.md` 的时机**：待用户审阅本规划、通过 **Map Feasibility Gate**，并在启动 `feature/native-qt-foundation`（Phase 1）获准合并前，通过专门的治理变更 PR 更新 `AGENTS.md` 中的导航栈范围说明；在 Phase 8（`refactor/native-ui-cutover`）完成后，再移除旧高德 Web 前端相关约束。

---

## 2. 当前项目状态（基线 `d422fac`）

| 能力域 | 现状（CURRENT） | 位置 | 迁移策略 |
| --- | --- | --- | --- |
| 地图与导航 UI | 高德 JS API v2.0（实时 + 手动 Demo） | `frontend/amap.html`, `frontend/src/amap-*.ts` | 保留至 Phase 8 Cutover；核心匹配/防抖/偏航算法移植至原生层 |
| GPS 总线 | FastAPI 单进程内存态 + WS 广播（WGS-84） | `backend/app/api/gps.py`, `backend/app/gps/` | **原样保留**，原生 Qt 客户端接入同一接口 |
| iOS 定位采集 | iPhone `GpsSender`（Keychain、录制、导出） | `ios/GpsSender/` | **原样保留** |
| Vision 视觉管道 | 独立 CLI/模块，V4L2/RTSP、RapidOCR、跟踪、JSONL | `backend/app/vision/` | **保留核心算法与独立运行能力**，通过单所有者采集与桥接接入原生 UI |
| 语音转写 | 浏览器语音识别 + 可选后端腾讯云 ASR | `frontend/src/amap-main.ts`, `backend/app/api/voice.py` | 浏览器语音在原生端失效，需新增原生录音 + ASR 适配 |

---

## 3. 文档导航

| 文档 | 核心内容 |
| --- | --- |
| [01-architecture-overview.md](01-architecture-overview.md) | 5 层目标架构、进程边界、模块职责、Mermaid 架构/依赖/进程图、核心不变量 |
| [02-technology-evaluation.md](02-technology-evaluation.md) | Qt 6/PySide6、原生地图双方案对比、Map Feasibility Gate、导航服务拆解与高德合规红线、视频/GPU/IPC/许可 |
| [03-interface-contracts.md](03-interface-contracts.md) | GPS、Destination、Route、Vision Target/Event、Video Frame、Coordinator 契约（显式标注 `CURRENT`/`PROPOSED`/`OPEN`） |
| [04-implementation-roadmap.md](04-implementation-roadmap.md) | Phase 0–8 可执行开发计划（阶段状态、目录边界、测试、PR 交付、回滚条件） |
| [05-branch-and-worktree-strategy.md](05-branch-and-worktree-strategy.md) | 分支矩阵、Mermaid 依赖 DAG、Linked Worktree 与 Stacked PR 策略、多人 QML/Qt 冲突规避 |
| [06-risk-register.md](06-risk-register.md) | 授权合规、GPU/Wayland、V4L2 独占、坐标混用、视频延迟、长稳与回滚风险登记册 |
| [07-acceptance-and-cutover.md](07-acceptance-and-cutover.md) | 分阶段验收协议、Map Feasibility Gate、Ubuntu 实机验证清单、Web Cutover 标准 |

### 架构决策记录（ADR）

| ADR | 标题 | 当前状态 |
| --- | --- | --- |
| [ADR-001](adr/ADR-001-native-qt-qml-application.md) | Native Qt 6 / QML / PySide6 Application | Proposed (Target Baseline) |
| [ADR-002](adr/ADR-002-map-renderer-selection.md) | Native Map Renderer Selection | **Open — Blocked by Map Feasibility Gate** |
| [ADR-003](adr/ADR-003-routing-provider-boundary.md) | Routing & POI Provider Boundary | Proposed (Licensing Alignment Open) |
| [ADR-004](adr/ADR-004-single-owner-camera-capture.md) | Single-Owner Camera Capture & Off-Main-Thread OCR | Proposed |
| [ADR-005](adr/ADR-005-native-migration-branch-strategy.md) | Phased Branch & Linked Worktree Migration Strategy | Proposed |

---

## 4. 待决策事项（Open Decisions）

> **重要提示**：本规划分支合并仅代表「研究与开发计划已冻结为基线」，**不代表**地图技术选型、图商授权与 Ubuntu 目标硬件渲染环境已通过实机验证。

1. **地图渲染与数据源授权组合（`ADR-002` + `ADR-003`）**：
   - 必须在 `Map Feasibility Gate` 中确认：目标区域（中国境内/境外）的合法合规底图源 + 路线/POI 数据源组合，禁止未经授权将高德 Web 服务路线叠加在第三方底图上。
   - 必须在目标 Ubuntu 环境中实测 `Qt Location + OSM Plugin`（配自定义合规瓦片源）与 `MapLibre Native for Qt`（C++ 编译 + PySide6 ABI 匹配 + OpenGL RHI）的可行性。
2. **Ubuntu 目标主机硬件与显示栈（`OPEN`）**：
   - 目标 Ubuntu 版本（22.04 LTS / 24.04 LTS）、CPU/GPU 型号、驱动（Mesa / NVIDIA / Intel VA-API）、显示服务器（Wayland / X11）与触屏分辨率尚未实机采集，待在 Ubuntu 目标机上通过硬件探针记录。
3. **Vision 进程部署模式（`OPEN`）**：
   - Phase 4 需确认视频帧共享机制：同进程独立采集线程 + OCR 子进程/工作线程，或独立 Camera/Vision Daemon + 共享内存（POSIX shm / DMA-BUF），以平衡延迟与崩溃隔离。
4. **原生语音 ASR 选型（`OPEN`）**：
   - 确认 Phase 5 复用现有腾讯云 `/api/voice/transcribe`（需移除或适配仅面向浏览器的 `Origin` 校验）还是引入本地离线 ASR（如 whisper.cpp / sherpa-onnx）。

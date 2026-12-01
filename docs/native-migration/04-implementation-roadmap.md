# 04 — 可执行分阶段实施路线图

> **执行说明**：本文档面向后续 Codex / 工程开发直接执行。每个阶段均定义了严格的输入文档、目录边界、前置条件、关键测试、完成定义与回滚条件。  
> **状态枚举**：`NOT_STARTED` / `RESEARCHING` / `BLOCKED` / `READY` / `IN_PROGRESS` / `MERGED`  
> **重要声明**：Planning 分支合并仅代表「架构研究与开发计划已建立」，**不代表**地图技术选型或 Ubuntu 运行环境已通过实机验证。

---

## 阶段总览与当前状态

| 阶段 | 分支名 | 当前状态 | 阻塞/前置门禁 |
| --- | --- | --- | --- |
| **Phase 0 — Planning** | `docs/native-qt-architecture-plan` | `IN_PROGRESS` | 无（本分支完成本地提交待审） |
| **Phase 1 — Native Foundation** | `feature/native-qt-foundation` | `NOT_STARTED` | Phase 0 合并 + 用户确认启动原生迁移（同步规划 `AGENTS.md` 更新） |
| **Phase 2 — Native Map & Navigation** | `feature/native-map-navigation` | `BLOCKED` | **Map Feasibility Gate**（`ADR-002` + `ADR-003` 授权与渲染验证）+ Phase 1 合并 |
| **Phase 3 — Native GPS** | `feature/native-gps-integration` | `NOT_STARTED` | Phase 1 合并（契约与 State Store 冻结） |
| **Phase 4 — Native Vision Preview** | `feature/native-vision-preview` | `NOT_STARTED` | Phase 1 合并（契约与 QML 布局壳体冻结） |
| **Phase 5 — Native Voice** | `feature/native-voice-interaction` | `NOT_STARTED` | Phase 1 合并 + Destination 契约稳定 |
| **Phase 6 — Navigation / Vision Coordination** | `feature/native-ar-coordinator` | `NOT_STARTED` | Phase 2 + Phase 3 + Phase 4 合并 |
| **Phase 7 — Ubuntu Deployment** | `feature/native-ubuntu-delivery` | `NOT_STARTED` | 环境预研可提前；完整验收依赖 Phase 5 + Phase 6 合并 |
| **Phase 8 — Legacy Cutover** | `refactor/native-ui-cutover` | `BLOCKED` | **Phase 7 Ubuntu 实机验收 + Cutover Gate 全部通过** |

---

## Phase 1 — Native Foundation（`feature/native-qt-foundation`）

- **状态**：`NOT_STARTED`
- **输入文档**：`01-architecture-overview.md`、`03-interface-contracts.md`、`ADR-001`、`ADR-005`
- **允许修改的目录**：`native_app/`（新增）、`shared_contracts/`（新增或 `native_app/contracts/`）、`pyproject.toml`（独立原生依赖声明或 `native_app/pyproject.toml`）、`docs/native-migration/`（状态更新）
- **禁止修改的目录**：`frontend/`、`backend/app/gps/`、`backend/app/api/gps.py`、`backend/app/vision/`、`ios/`、`AGENTS.md`（除非另有独立治理 PR 获批）
- **前置条件**：Phase 0 合并；用户确认 PySide6 版本基线。
- **工作包**：
  1. 建立 PySide6 + `QQmlApplicationEngine` 启动入口、命令行参数（窗口/全屏模式、`live`/`demo` 初始模式）。
  2. 实现 QML 车载主壳体（Navigation 占位区、Camera/AR 占位区、Search 抽屉、状态栏、全屏切换）。
  3. 实现 `ApplicationStateStore`（`live`/`demo` 严格隔离 + `epoch`）、`LifecycleManager` 与 `03-interface-contracts.md` 中的 Pydantic/dataclass 核心契约模型。
  4. 建立 `pytest` + `pytest-qt`（或无头 `QT_QPA_PLATFORM=offscreen`）自动化测试基础。
- **关键测试**：模式切换状态隔离单测、契约校验单测（禁止无类型坐标数组）、无头 QML 加载无报错测试。
- **完成定义（DoD）**：不接入真实地图/摄像头/GPS 的前提下，原生壳体可在 Ubuntu/开发机启动并切换全屏与双模式，所有新增测试通过，且现有 `backend/` 与 `frontend/` 全量测试零回归。
- **PR 交付内容**：原生壳体代码、冻结的核心契约模块、无头 UI/单测、启动说明。
- **审查方式**：代码审查 + CI/本地无头测试日志 + `AGENTS.md` 目录禁区核查。
- **回滚条件**：若 PySide6 在目标 Python 环境引入不可解依赖冲突，直接 revert 该 PR（因不触碰 `backend/` 与 `frontend/`，零业务影响）。

---

## Phase 2 — Native Map & Navigation（`feature/native-map-navigation`）

- **状态**：`BLOCKED`（等待 **Map Feasibility Gate** 通过）
- **输入文档**：`02-technology-evaluation.md`、`03-interface-contracts.md`、`ADR-002`（需先转为 `Accepted`）、`ADR-003`
- **允许修改的目录**：`native_app/adapters/map/`、`native_app/adapters/routing/`、`native_app/adapters/poi/`、`native_app/adapters/coord_transform.py`、`native_app/core/navigation/`、`native_app/qml/map/`、`native_app/tests/`
- **禁止修改的目录**：`frontend/`、`backend/app/gps/`、`backend/app/vision/`、`ios/`
- **前置条件**：Phase 1 合并；**Map Feasibility Gate** 通过（确认主地图引擎、合规底图瓦片源、合法 POI/算路提供方及坐标系边界）。
- **工作包**：
  1. 实现 `NativeMapAdapter`（路线折线、车标位置/航向、相机跟随、缩放/倾斜/旋转）。
  2. 实现 `CoordTransform`（WGS-84 ↔ GCJ-02，与 `frontend/src/coord-transform.ts` 保持同等精度单测）。
  3. 实现可插拔 `PoiSearchProvider` 与 `RoutingProvider`（通过未跟踪环境变量注入密钥，严禁硬编码）。
  4. 移植确定性 `RouteMatcher`、`NavigationController` 与 `ReroutingController`（3 次偏航 + 10 秒冷却节流 + `epoch` 防异步串台）。
  5. 实现 Demo 模拟轨迹回放驱动（确定可重复）。
- **关键测试（强制覆盖 `AGENTS.md` 四类场景）**：
  1. **正常路线推进**（逐步推进、转向切换、剩余距离/ETA、到达判定）。
  2. **无可达路线**（错误提示、状态不损坏）。
  3. **定位点在路网外 / 低精度噪点**（精度 > 100m 暂缓、> 50m 不触发重算、静止防抖）。
  4. **偏航触发节流重算**（连续 3 次 > 50m 触发、10 秒冷却生效、切模式作废在途重算）。
  5. 坐标往返转换误差测试（`< 2m`）。
- **完成定义（DoD）**：离线模拟测试全部覆盖四类场景；联网实测可完成搜索→算路→路线渲染→Demo 沿线推进。
- **PR 交付内容**：拆分为契约/算法 PR（纯 Python，可完全确定性单测）+ 地图/Provider 接入 PR。
- **审查方式**：单测 + 合规/密钥扫描（无硬编码 Key）+ 实机渲染录屏或帧率日志。
- **回滚条件**：若主选地图引擎在目标机出现不可恢复的 OpenGL/ABI 崩溃，回退 `NativeMapAdapter` 至备选实现（不回退 `RouteMatcher`/`NavigationController`）。

---

## Phase 3 — Native GPS（`feature/native-gps-integration`）

- **状态**：`NOT_STARTED`
- **输入文档**：`01-architecture-overview.md`、`03-interface-contracts.md`、`backend/app/api/gps.py`
- **允许修改的目录**：`native_app/adapters/gps/`、`native_app/core/gps/`、`native_app/qml/status/`、`native_app/tests/`
- **禁止修改的目录**：`frontend/`、`backend/app/vision/`、`ios/`；`backend/app/gps/` 原则上只读（如需新增可选字段须先走独立后端兼容 PR）
- **前置条件**：Phase 1 合并。
- **工作包**：
  1. 实现原生 `GpsClient`：启动先拉取 `GET /api/gps/latest`，再维护 `/ws/gps/live` 长连接与指数退避断线重连。
  2. 实现 `GpsController`：10 秒心跳离线检测、`stream_id`/`sequence` 去重、精度门限与未算路巡航态静止防抖平滑。
  3. 将有效 WGS-84 定位流接入 `ApplicationStateStore`（仅在 `live` 模式生效）及 `NavigationController`（若 Phase 2 已合并，否则对接抽象回调接口）。
- **关键测试**：合成 GPS 流测试（正常在线、10 秒离线超时、弱信号 >100m 过滤、乱序/重复 `sequence` 丢弃、WS 断线重连、Live/Demo 模式切换隔离）。
- **完成定义（DoD）**：连接本地 FastAPI GPS 总线与 iPhone `GpsSender`（或合成推流脚本）时，原生状态栏与车标实时响应，且后端零修改或 100% 向后兼容。
- **PR 交付内容**：`GpsClient`、`GpsController`、状态栏绑定及合成测试套件。
- **审查方式**：自动化测试 + 与现有 `backend/tests/test_gps_api.py` 联调验证。
- **回滚条件**：关闭/移除 `GpsClient` 绑定，不影响后端 GPS 总线和 Web 前端。

---

## Phase 4 — Native Vision Preview（`feature/native-vision-preview`）

- **状态**：`NOT_STARTED`
- **输入文档**：`01-architecture-overview.md`、`03-interface-contracts.md`、`ADR-004`、`backend/app/vision/stream_runner.py`
- **允许修改的目录**：`native_app/adapters/camera/`、`native_app/adapters/vision/`、`native_app/core/vision/`、`native_app/qml/camera/`、`native_app/tests/`；仅在确需向后兼容扩展 `stream_session_id`/`event_seq`/`target_generation` 时，才允许对 `backend/app/vision/models.py` 做独立可选字段 PR。
- **禁止修改的目录**：`frontend/`、`backend/app/gps/`、`backend/app/vision/matcher.py`、`backend/app/vision/tracker.py`、`backend/app/vision/ocr_adapter.py`（不得重写核心 OCR 与匹配算法）
- **前置条件**：Phase 1 合并。
- **工作包**：
  1. 实现 Single-Owner `CameraFrameAdapter`（支持离线 MP4、USB `/dev/video*` V4L2 与 RTSP，向 `QVideoSink` 推送预览帧，并通过有界丢旧队列向 OCR Worker 分发帧）。
  2. 实现 `VisionEventClient` 与独立 OCR Worker 封装（复用 `TargetPoiVisionPipeline` + `RapidOcrTextDetector`，禁止在 QML 主线程运行）。
  3. 在 QML `Camera / AR View` 中实现原生 `VideoOutput` + 归一化坐标 `bbox` 覆盖层与状态 HUD，正确处理 `frame_available=False` 断流清框。
- **关键测试**：合成帧源 + Stub `TextDetector` 确定性测试（锁定、外推、丢失、断流 `frame_available=False` 立即清框、主线程零阻塞验证、OCR Worker 崩溃重启恢复）。
- **完成定义（DoD）**：离线视频与 Ubuntu V4L2/RTSP 实机均可流畅预览并绘制原生 AR 框；原有 `backend/tests/test_vision_*.py` 与独立 CLI `stream_runner.py` 100% 通过。
- **PR 交付内容**：单所有者采集适配器、Vision Worker 桥接、QML AR 视图及回归测试。
- **审查方式**：自动化测试 + 实机延迟/CPU 观测 + 确认无 V4L2 双开竞争。
- **回滚条件**：回退 `native_app/adapters/camera/` 与 `vision/`，独立 Vision CLI 保持完好。

---

## Phase 5 — Native Voice（`feature/native-voice-interaction`）

- **状态**：`NOT_STARTED`
- **输入文档**：`01-architecture-overview.md`、`03-interface-contracts.md`、`backend/app/api/voice.py`、`frontend/src/intent-parser.ts`
- **允许修改的目录**：`native_app/adapters/voice/`、`native_app/core/voice/`、`native_app/qml/voice/`、`native_app/tests/`；若复用后端腾讯云 ASR，需单独评估 `backend/app/api/voice.py` 对非浏览器本地客户端（无 `Origin` 头）的安全鉴权适配。
- **禁止修改的目录**：`frontend/`、`backend/app/gps/`、`backend/app/vision/`
- **前置条件**：Phase 1 合并；Destination 契约稳定。
- **工作包**：
  1. **明确区分语音路径**：现有高德 Web 页依赖浏览器 `SpeechRecognition`（原生端不可用），而后端 `/api/voice/transcribe` 为可选腾讯云 ASR（当前强制校验浏览器 `Origin` 白名单）。
  2. 实现 Qt 原生麦克风采集（`QAudioSource` / `QMediaCaptureSession`）与语音交互状态机（空闲/录音/转写中/候选确认/错误）。
  3. 移植 `intent-parser.ts` 的确定性目的地意图解析逻辑至 Python，对接 `PoiSearchProvider` 发起目的地搜索。
- **关键测试**：静音/超长/超时音频处理、ASR 不可用降级、意图解析单测（覆盖中文导航指令与非导航句式）。
- **完成定义（DoD）**：点击/按键触发原生录音、转写并填充目的地搜索候选；无云端密钥或断网时优雅降级不崩溃。
- **PR 交付内容**：录音适配器、ASR 客户端、意图解析器、Voice HUD 与测试。
- **审查方式**：离线模拟音频测试（CI 不调用收费云 API）+ 人工真麦验证。
- **回滚条件**：禁用 Voice 模块入口，搜索仍可通过触控/键盘正常使用。

---

## Phase 6 — Navigation / Vision Coordination（`feature/native-ar-coordinator`）

- **状态**：`NOT_STARTED`
- **输入文档**：`03-interface-contracts.md`（第 8 节）、`01-architecture-overview.md`
- **允许修改的目录**：`native_app/core/coordinator/`、`native_app/qml/`（地图与 AR 联动视图/分屏切换）、`native_app/tests/`
- **禁止修改的目录**：`frontend/`、`backend/app/gps/`、`ios/`
- **前置条件**：Phase 2、Phase 3、Phase 4 全部合并。
- **工作包**：
  1. 实现 `NavigationVisionCoordinator`：监听目的地确认、导航启停、剩余距离推进与 GPS 在线状态。
  2. 实现带迟滞的距离触发（如 `<= 150m` 激活、`>= 220m` 暂停）与 `target_generation` 代际隔离。
  3. 实现目标切换即时清框、取消导航停识别、GPS 离线策略与断流清框联动。
- **关键测试**：完整确定性状态机测试（到达前自动激活、偏航驶离自动暂停、快速切换目的地丢弃旧代际事件、断流清框、Live/Demo 模式切换隔离）。
- **完成定义（DoD）**：用合成 GPS 轨迹 + 离线视频可稳定复现「导航接近目标 → 自动开启视觉识别 → 锁定目标店铺绘制 AR 框 → 取消/切换目标瞬间清框」全链路。
- **PR 交付内容**：Coordinator 核心、联动 UI、端到端确定性集成测试。
- **审查方式**：状态机全覆盖测试 + 录屏回放审查。
- **回滚条件**：关闭 Coordinator 自动联动开关，地图导航与手动视觉预览仍可各自独立运行。

---

## Phase 7 — Ubuntu Deployment（`feature/native-ubuntu-delivery`）

- **状态**：`NOT_STARTED`（基础环境探针与文档预研可在 Phase 1–6 期间提前进行）
- **输入文档**：`02-technology-evaluation.md`、`06-risk-register.md`、`07-acceptance-and-cutover.md`
- **允许修改的目录**：`deploy/ubuntu/`（新增：`systemd` units、启动脚本、环境示例）、`scripts/`（硬件/渲染自检脚本）、`docs/native-migration/`
- **禁止修改的目录**：`frontend/`（尚未进入 Cutover）、禁止提交任何真实 `.env*`、凭证或真实轨迹
- **前置条件**：Phase 5 + Phase 6 合并（完整验收阶段）。
- **工作包**：
  1. 编写 `nav-gps-bus.service` 与 `nav-qt-ui.service` 的 `systemd` 服务单元与崩溃自动重启策略。
  2. 提供非侵入式硬件探针脚本（检测 Ubuntu 版本、GPU/VA-API、Wayland/X11、V4L2 节点、OpenGL/RHI 能力）。
  3. 执行长稳运行（>= 2 小时）、GPU/CPU/内存监控、断网/断流/重启恢复与实车/模拟实机验收。
- **关键测试**：`systemd` 启停与 kill -9 故障注入恢复测试、2 小时内存泄漏趋势检查、启动耗时与帧率达标检查。
- **完成定义（DoD）**：完整通过 `07-acceptance-and-cutover.md` 中的 Ubuntu 实机验收协议并归档验收报告。
- **PR 交付内容**：部署配置、健康检查脚本、实机验收报告（脱敏，无真实定位轨迹）。
- **审查方式**：实机验收清单逐项签字确认。
- **回滚条件**：停止原生 `systemd` 服务，切回原 `docker compose` / Vite Web 栈启动脚本。

---

## Phase 8 — Legacy Cutover（`refactor/native-ui-cutover`）

- **状态**：`BLOCKED`（必须等待 Phase 7 与 **Cutover Gate** 全部通过）
- **输入文档**：`07-acceptance-and-cutover.md`
- **允许修改的目录**：`frontend/`（移除）、`docker-compose.yml`、`scripts/smoke_test.sh`、`README.md`、`ARCHITECTURE.md`、`DEVELOPMENT.md`、`AGENTS.md`
- **禁止修改的目录**：`backend/app/gps/`、`backend/app/vision/`、`ios/`、`native_app/`（除清理旧过渡开关外）
- **前置条件**：**Cutover Gate** 全部指标达标并获项目负责人明确批准。
- **工作包**：
  1. 移除不再使用的 `frontend/`（Vite/TypeScript/高德 HTML）及相关 Nginx/Docker 前端配置。
  2. 更新 `README.md`、`ARCHITECTURE.md`、`DEVELOPMENT.md`、`AGENTS.md` 为纯原生 Qt 架构文档与协作约束。
  3. 更新 `scripts/smoke_test.sh` 与仓库卫生测试（`backend/tests/test_repository_hygiene.py`）。
- **关键测试**：全量后端测试 + 全量原生 Qt 测试 + 仓库卫生/隐私忽略规则测试 + 清理后全新环境冒烟启动。
- **完成定义（DoD）**：仓库无残留死代码与断链文档，所有测试全绿。
- **PR 交付内容**：清理 PR + 文档同步更新 + Cutover 验收记录。
- **审查方式**：严格人工审批 + 全量回归测试。
- **回滚条件**：Cutover 前对 `main` 打稳定标签（如 `v1-amap-web-final`），若发现阻塞性问题可直接基于标签回滚或恢复分支。

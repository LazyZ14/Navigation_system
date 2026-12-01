# 02 — 技术选型与可行性论证

> **核验日期**：2026-12-01  
> **研究原则**：仅引用官方文档与可复现事实；对未实机验证的 Ubuntu 硬件配置与图商商务授权条款保持 `OPEN`，不编造结论。

---

## 1. Qt 主框架论证（Qt 6 + Qt Quick / QML + PySide6）

### 1.1 技术证据卡片

- **Decision Status**：`PROPOSED`（目标主框架，待 Ubuntu 目标机 GPU/显示环境实测确认）
- **Evidence**：
  - PySide6（Qt for Python 6）官方支持 Python 3.10+ 与 64-bit Linux（`amd64`, `aarch64`），可通过 `pip install PySide6` 在虚拟环境中部署，并官方包含 `PySide6.QtLocation`、`PySide6.QtPositioning`、`PySide6.QtMultimedia`、`PySide6.QtQuick` 模块。
  - 当前仓库 `backend/pyproject.toml` 已要求 `requires-python = ">=3.11"`，与 PySide6 的 Python 版本要求完全兼容。
  - Qt 6 引入 **RHI（Rendering Hardware Interface）** 图形抽象层，不再硬编码 OpenGL，在 Linux 上可按驱动能力选择 OpenGL 或 Vulkan 后端，并原生支持 Wayland（`wayland` QPA）与 X11（`xcb` QPA）。
- **Version**：Qt 6.5+ LTS / 6.8+ LTS；PySide6 6.x（须与目标 Qt 6 次版本严格一致）；Python >= 3.11。
- **Source URL**：
  - <https://doc.qt.io/qtforpython-6/index.html>
  - <https://doc.qt.io/qtforpython-6/PySide6/QtLocation/index.html>
  - <https://doc.qt.io/qtforpython-6/licenses.html>
  - <https://doc.qt.io/qt-6/qtquick-visualcanvas-scenegraph-renderer.html>
- **Verification Date**：2026-12-01

### 1.2 关键维度分析

| 维度 | 评估结论 | 工程约束与注意事项 |
| --- | --- | --- |
| **Ubuntu Python 兼容** | 兼容（Python 3.11+，Ubuntu 22.04 可用独立 venv/uv，Ubuntu 24.04 系统自带 Python 3.12） | 需锁定 `PySide6` 与 Qt C++ 插件（若选用 MapLibre）的精确主次版本，禁止混用系统 `apt` Qt6 与 PyPI 自带 Qt6 动态库导致 ABI 冲突。 |
| **显示服务器与 GPU** | 支持 Wayland 与 X11；GPU 通过 RHI（OpenGL / Vulkan）加速 | 若后续采用 `QMapLibreLocation`，需显式固定 OpenGL RHI；若无独立 GPU 或驱动缺失，软件渲染（llvmpipe）会导致地图+视频帧率骤降，必须实机验证。 |
| **QML ↔ Python 通信** | `QObject` 子类暴露 `@Property` / `Signal` / `@Slot`，通过 `qmlRegisterSingletonInstance` 或 `engine.rootContext()` 注入；高频列表用 `QAbstractListModel` | 严禁在 QML 主线程执行同步网络请求或 OCR；后台线程仅通过 `QueuedConnection` 发射信号更新状态。高频 GPS（5Hz）和 Vision 事件（15–30Hz）应合并节流后再触发 QML 重绘。 |
| **车载交互需求** | Qt Quick 原生支持全屏/无边框（`Window.FullScreen`）、多点触控（`TapHandler`/`PinchHandler`/`DragHandler`）、`VideoOutput` 视频渲染与 `systemd` 用户/系统级自启动 | 车机常亮与触控防误触需在 Ubuntu 桌面/Compositor 层配合配置（如禁用屏保/休眠、指定 `QT_QPA_PLATFORM`）。 |
| **性能与部署权衡** | PySide6 显著降低与现有 Python GPS/Vision 生态的集成成本，但存在 GIL、PyPI wheel 体积大（~150–250MB）以及与第三方 C++ Qt 插件 ABI 对齐的隐性成本 | 计算密集型路径匹配/OCR 不在 Python 主线程执行；部署优先采用固定版本的本地 venv/uv 或 AppImage/Debian 包（后续 Phase 7 细化）。 |
| **开源许可（LGPLv3）** | PySide6 与 Qt 6 核心/Quick/Location/Multimedia 采用 **LGPLv3** / GPLv3 / Commercial 三重许可 | 使用 LGPLv3 开源分发或内部部署时，须保持 Qt/PySide6 动态链接（pip wheel 默认动态链接），保留许可证与版权声明，不得静态链接闭源发布。 |

- **Trade-offs**：相比纯 C++ Qt 6，PySide6 牺牲了部分原生 C++ 插件编译便利性（尤其接入 `maplibre-native-qt` 时需严格对齐 Qt ABI），但换取了与现有 Python 技术栈（FastAPI、Pydantic、RapidOCR、OpenCV）共享数据契约和测试工具链的高研发效率。
- **Open Questions**：
  - `OPEN`：目标 Ubuntu 实机的版本、GPU 型号、Mesa/NVIDIA 驱动版本及 Wayland/X11 实测帧率。

---

## 2. 原生地图引擎对比（方案 A vs. 方案 B）

> **红线**：严禁使用 `Qt WebEngine`、Chromium 或 HTML/JS 地图（含高德 JS API / MapLibre GL JS）作为最终方案。

### 2.1 候选方案证据卡片

#### 方案 A：Qt Location + OSM Plugin（`osm`）

- **Evidence**：
  - `PySide6.QtLocation` 官方内置，支持 QML `Map` / `MapView`、`MapPolyline`、`MapQuickItem`、`bearing`（旋转）与手势处理（`PinchHandler`/`WheelHandler`）。
  - **关键事实澄清**：Qt Location 的 `osm` 插件**并非无需地图数据服务**。默认指向 OpenStreetMap Foundation（OSMF）公共栅格瓦片服务器（`https://tile.openstreetmap.org/{z}/{x}/{y}.png`），受 [OSMF Tile Usage Policy](https://operations.osmfoundation.org/policies/tiles/) 严格约束：必须使用 HTTPS、提供唯一 `User-Agent`、本地缓存 >=7 天、**严禁批量预取/抓取、不得用于生产或高并发商业流量**。生产或持续实车测试必须通过 `osm.mapping.host` 指向商业瓦片商（如 MapTiler / Stadia Maps）或自托管合规瓦片服务。
- **Version**：Qt 6.5+ `QtLocation` / `PySide6.QtLocation`
- **Source URL**：
  - <https://doc.qt.io/qt-6/location-plugin-osm.html>
  - <https://operations.osmfoundation.org/policies/tiles/>
  - <https://doc.qt.io/qt-6/qml-qtlocation-map.html>
- **Verification Date**：2026-12-01

#### 方案 B：MapLibre Native for Qt（`maplibre-native-qt` / `QMapLibreLocation`）

- **Evidence**：
  - 官方仓库 `maplibre/maplibre-native-qt`（v3.0+ 支持 Qt 6.5+ LTS），提供 `QMapLibre::Core`（BSD-2-Clause）和 Qt Location 插件 `QMapLibreLocation`（LGPLv3 / GPLv2 / GPLv3）。
  - 原生 GPU 矢量瓦片渲染，支持平滑缩放、无级旋转（bearing）、3D 倾角（pitch/tilt）、自定义 MapLibre Style JSON、3D 建筑拉伸、客户端动态样式与离线缓存数据库。
  - **关键集成风险**：
    1. **无官方预编译 PySide6 wheel**：必须在 Ubuntu 上通过 CMake + Ninja 从源码编译，并确保编译所用 Qt 6 版本与 PySide6 内部绑定的 Qt 6 动态库 ABI **精确一致**，否则加载 `libdeclarative_locationplugin_maplibre.so` 时可能出现符号缺失或段错误。
    2. **强依赖 OpenGL RHI**：`QMapLibreLocation` 当前依赖 OpenGL 上下文，需在应用启动前显式调用 `QQuickWindow.setGraphicsApi(QSGRendererInterface.GraphicsApi.OpenGL)`，须实测其与 Qt Multimedia 硬件视频渲染共存的稳定性。
- **Version**：`maplibre-native-qt` v3.x（Qt 6.5+）
- **Source URL**：
  - <https://github.com/maplibre/maplibre-native-qt>
  - <https://maplibre.org/maplibre-native/qt/>
- **Verification Date**：2026-12-01

### 2.2 全维度对比矩阵（11 项）

| 评估维度 | 方案 A：Qt Location + OSM Plugin | 方案 B：MapLibre Native for Qt |
| --- | --- | --- |
| **1. Qt 6 & PySide6 兼容** | 开箱即用，PySide6 wheel 原生自带，零 C++ 编译 | 需源码编译 C++ 插件，并通过 `addPluginPath`/`addImportPath` 加载，存在严格的 Qt 6 ABI 匹配要求 |
| **2. Ubuntu 构建与部署** | 极简（仅 `pip install PySide6`） | 中高复杂度（CMake/Ninja/Qt6 dev 头文件编译，且需打包 `.so` 或统一使用系统 Qt6 + 对应 PySide6） |
| **3. 平移/缩放/旋转/倾斜** | 平移、缩放、旋转（`bearing`）可用；**栅格瓦片深度倾斜（3D pitch）效果差且易模糊畸变** | 原生矢量相机，**平滑支持平移、缩放、无级旋转与 3D 车载导航视角倾斜** |
| **4. 自定义路线与车标** | 支持 `MapPolyline`、`MapQuickItem`，大规模折线高频重绘性能一般 | 支持原生 GeoJSON/矢量图层叠加路线、方向箭头与 GPU 车标，渲染帧率高 |
| **5. 性能与 GPU 支持** | 依赖 Qt Scene Graph，栅格瓦片纹理开销较低但缩放时文字模糊 | GPU 矢量渲染，60 FPS 体验极佳，但强制要求 OpenGL RHI 与可用 GPU 驱动 |
| **6. 地图样式与 POI 显示** | 固定栅格瓦片，无法客户端切换日夜模式或按需隐藏干扰 POI | 支持 MapLibre Style JSON，可原生定制车载日夜主题、路网高亮与 POI 过滤 |
| **7. 网络地图数据来源** | 仍需外部栅格瓦片源（OSMF 默认源仅限开发低频，生产需替换 `osm.mapping.host`） | 需矢量瓦片/样式源（如 OpenFreeMap、MapTiler、Protomaps 或自托管瓦片源） |
| **8. 缓存与离线能力** | 内置有限磁盘瓦片缓存，受瓦片商服务条款限制，不可用于大规模离线抓取 | 原生支持 SQLite 离线瓦片缓存与自定义离线瓦片包（需合规数据源授权） |
| **9. 地图瓦片授权与境内合规** | OSM 遵循 ODbL；**中国境内公开道路展示存在测绘审图号与坐标偏移（WGS-84 vs GCJ-02）合规风险** | 同左：引擎本身开源（BSD-2/LGPLv3），但**底图数据仍需合法授权与境内审图合规** |
| **10. 原生插件维护情况** | The Qt Company 官方维护，稳定但功能演进保守（以栅格为主） | MapLibre 社区持续活跃维护 Qt 6 分支，但 PySide6 生态非官方一等公民 |
| **11. 长期可维护性** | 作为 Phase 1–2 快速验证兜底风险低，但不满足高标准 3D 车载导航体验 | 长期车载体验最优，但需要团队维护 C++ 构建流水线与 Qt 版本锁定 |

### 2.3 Map Feasibility Gate（强制选型门禁）

由于两种方案均存在尚未在目标 Ubuntu 环境与合规维度上闭环的风险，**现阶段不宣称地图选型已验证成功**，正式设立 **Map Feasibility Gate**（必须在 Phase 2 编码前通过）：

1. **渲染与 ABI 验证**：在目标 Ubuntu 环境实测 PySide6 加载地图组件，验证 OpenGL RHI 与 `VideoOutput` 同屏 30+ FPS 渲染无崩溃、无黑屏、无内存泄漏。
2. **数据源与合规确认**：明确目标运行区域（实验室内网/校园/中国境内公开道路）对应的合法底图瓦片源、坐标系（WGS-84 或 GCJ-02）以及路线数据叠加授权，禁止违规套图。
3. **选型决议输出**：根据门禁实测结果，更新 `ADR-002` 状态为 `Accepted`，选定主渲染方案（优先评估方案 B；若 Ubuntu C++/ABI 构建成本过高或驱动不兼容，则先以方案 A + 合规自定义瓦片源作为过渡实现，并保持 `Native Map Adapter` 接口不变）。

---

## 3. 导航服务技术拆解与合规论证

当前 `frontend/amap.html` 通过高德 JS API v2.0 将「底图 + POI + 算路 + 渲染」打包在浏览器中。迁移至原生 Qt 后，必须将其拆解为六个职责清晰、可独立替换的组件：

| 拆解组件 | 原高德 JS 对应物 | 原生架构归属 | 说明 |
| --- | --- | --- | --- |
| **Map Renderer** | `AMap.Map` / `Polyline` / `Marker` | Layer 3 `Native Map Adapter` | 纯渲染与相机控制，不持有导航业务状态 |
| **POI Search Provider** | `AMap.PlaceSearch` / `AutoComplete` | Layer 3 `POI Search Provider` | 关键词/周边搜索，输出统一 `Destination`（WGS-84） |
| **Routing Provider** | `AMap.Driving` | Layer 3 `Routing Provider` | HTTP 算路请求，输出统一 `Route`（geometry + steps + 距离/时长） |
| **Navigation State Controller** | `amap-live-controller.ts` | Layer 2 `Navigation Controller` | 巡航/导航/到达状态机、Live/Demo 模式隔离、epoch 并发保护 |
| **Route Matcher** | `amap-route-matcher.ts` | Layer 2 `Route Matcher` | 路线投影吸附、航向连续性校验、静止防抖、剩余距离/转向步进 |
| **Rerouting Controller** | `amap-live-controller.ts` 偏航逻辑 | Layer 2 `Navigation Controller` | 偏航距离 > 50m 连续 3 次 + 10 秒冷却节流 + 精度 <= 50m 门限 |

> **关键认知**：**不能把「有 HTTP 算路 API」直接等同于「已经有完整原生导航 SDK」**。HTTP 算路接口只返回静态路线 JSON，真正的车载逐路段导航还必须由本项目的原生 `Navigation Controller` + `Route Matcher` + `Rerouting Controller` 完成实时定位吸附、路口推进、偏航判定与播报触发。

### 3.1 高德 Web 服务 API（路径规划 2.0 / 搜索 2.0）专项评估

- **Evidence**：
  - 高德路径规划 2.0 驾车接口 `https://restapi.amap.com/v5/direction/driving`（支持 GET/POST），返回 `route.paths[].steps[]`，包含 `instruction`（转向文字指引）、`orientation`、`road_name`、`step_distance`、`cost.duration` 以及按需返回的 `polyline`（`经度,纬度;...`，GCJ-02）。
  - **合规与授权红线**：依据高德开放平台服务协议与国内图商通用条款，通过高德 Web 服务 API 获取的路线与 POI 数据**原则上须结合高德地图底图展示，不得未经授权渲染在第三方非高德底图上**；且高德 Web 服务面向中国大陆开发者，商业/车载运营需走商业授权与审图合规流程。
- **Version**：Amap Web Service API v5（Direction 2.0 / Place Search 2.0）
- **Source URL**：
  - <https://lbs.amap.com/api/webservice/guide/api-advanced/newroute>
  - <https://lbs.amap.com/pages/terms/>
- **Verification Date**：2026-12-01

### 3.2 六项必答问题结论

| 核查问题 | 评估结论 | 状态 |
| --- | --- | --- |
| **1. 是否允许在第三方地图上显示高德路线？** | **默认不允许**。高德开放平台服务条款对数据脱离高德底图展示存在严格限制，未经书面商务授权不得直接将高德 Web API 路线叠加到 OSM/MapLibre 等第三方底图上。 | `BLOCKED / OPEN`（需在 Map Feasibility Gate 确认授权或切换同源合法路线方案） |
| **2. 路线响应能否满足逐路段导航？** | 技术上满足：`v5/direction/driving`（配合 `show_fields=polyline,cost,navi`）提供逐 step 折线、距离与耗时，足以驱动自研 `Route Matcher`。 | `VERIFIED (Technical)` |
| **3. 是否提供合适的转向语义？** | 提供中文 `instruction`、`road_name`、`orientation` 及导航动作语义，但缺少前装 SDK 级的车道引导/路口放大图。 | `VERIFIED (Basic TBT)` |
| **4. GCJ-02 / WGS-84 坐标转换** | 高德全程使用 GCJ-02，项目内部全程使用 WGS-84。必须在适配层边界显式单向转换，且**底图坐标系与路线坐标系必须严格一致**，否则叠加会出现 50–500 m 偏移。 | `DESIGNED`（复用现有转换算法 + 单元测试） |
| **5. 路线更新与偏航重规划** | 通过原生 `Rerouting Controller` 实现 3 次偏航 + 10 秒冷却节流重算，避免频繁请求打爆 QPS/日配额。 | `DESIGNED` |
| **6. 配额、费用、联网与许可风险** | 个人免费配额仅限开发测试，实车高频调用存在限流与商用授权风险；无网/隧道场景下无法算路，需缓存当前路线并在断网时降级提示。 | `OPEN`（需商务/配额核查） |

### 3.3 备选合法路线与底图同源组合（供 Gate 评估）

为避免「第三方底图 + 高德路线」的条款冲突，Map Feasibility Gate 需在以下合法路线方案中择一确认（**不重新引入已退役的本地 OSRM**）：

1. **同源开源/商业矢量生态（如 OpenRouteService / Valhalla 托管 API / Mapbox / HERE / TomTom + 同源或 OSM 矢量底图）**：天然 WGS-84，无坐标偏移，底图与路线授权可清晰对齐；**注意**：若用于中国境内公网实车部署，仍须核查审图号与数据出境合规（见 `docs/cloud-nav-service-survey.md`）。
2. **获得正式授权的国内图商原生/SDK 方案（如高德 AutoSDK / 商务授权方案或天地图合规组合）**：需线下商务对接确认 Linux/Ubuntu 平台可用性与费用，当前记为 `OPEN`。

---

## 4. 视频、GPU、IPC 与许可补充评估

| 领域 | 方案与证据 | 权衡与未决项 |
| --- | --- | --- |
| **视频预览与硬件加速** | Qt 6 `QtMultimedia`（FFmpeg 后端）+ `VideoOutput` + `QVideoSink`，利用 RHI 上传 GPU 纹理；Ubuntu 需匹配 VA-API 驱动（Intel `intel-media-va-driver` / AMD `mesa-va-drivers` / NVIDIA 专有驱动）。（来源：<https://doc.qt.io/qt-6/qtmultimedia-index.html>） | 现有 `stream_runner.py` 使用 OpenCV (`cv2.VideoCapture` V4L2/FFmpeg)。由单所有者采集线程读帧后，一路转 `QVideoFrame` 送 `QVideoSink` 显示，一路按 `ocr_every_n_frames` 采样送 OCR，避免 OpenCV 与 QtMultimedia 争抢 `/dev/video0`。 |
| **进程间通信（IPC）** | GPS 总线沿用 HTTP/WebSocket（`127.0.0.1:8000`）；Vision 事件优先采用本地 Unix Domain Socket / stdout JSONL 流；视频帧若跨进程则评估 POSIX Shared Memory（`multiprocessing.shared_memory`）。 | Phase 4 需通过 1080p@30fps 实机基准测试确认内存拷贝开销与端到端叠加延迟（目标 < 150ms）。 |
| **综合许可证矩阵** | PySide6 / Qt 6（LGPLv3）、MapLibre Core（BSD-2-Clause）、QMapLibreLocation（LGPLv3）、FastAPI/Pydantic（MIT）、OpenCV（Apache-2.0）、RapidOCR（Apache-2.0）。 | 整体开源许可兼容动态链接分发；商业/地图数据许可独立于代码许可，必须在上线前逐项核查。 |

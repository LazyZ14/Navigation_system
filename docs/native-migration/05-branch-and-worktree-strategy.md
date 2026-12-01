# 05 — 分支矩阵、依赖 DAG 与 Git Worktree 协作策略

> **原则**：不按编号盲目串行；以接口冻结与 Feasibility Gate 为枢纽最大化并行开发，同时严格控制文件所有权以降低 QML/Qt 合并冲突。

---

## 1. 分支依赖关系 DAG

```mermaid
flowchart TD
    P0["Phase 0: Planning<br/>docs/native-qt-architecture-plan"]
    GATE_MAP{"Map Feasibility Gate<br/>(Ubuntu GPU/ABI + Licensing)"}
    P1["Phase 1: Native Foundation<br/>feature/native-qt-foundation"]
    P2["Phase 2: Native Map & Nav<br/>feature/native-map-navigation"]
    P3["Phase 3: Native GPS<br/>feature/native-gps-integration"]
    P4["Phase 4: Native Vision Preview<br/>feature/native-vision-preview"]
    P5["Phase 5: Native Voice<br/>feature/native-voice-interaction"]
    P6["Phase 6: AR Coordinator<br/>feature/native-ar-coordinator"]
    P7_PREP["Phase 7a: Ubuntu Env Probe<br/>(Early Research Only)"]
    P7["Phase 7: Ubuntu Delivery<br/>feature/native-ubuntu-delivery"]
    GATE_CUT{"Legacy Cutover Gate<br/>(Full Native Parity & Stability)"}
    P8["Phase 8: Legacy Cutover<br/>refactor/native-ui-cutover"]

    P0 --> P1
    P0 --> GATE_MAP
    P0 -.-> P7_PREP

    P1 --> P2
    GATE_MAP --> P2

    P1 --> P3
    P1 --> P4
    P1 --> P5

    P2 --> P6
    P3 --> P6
    P4 --> P6

    P5 --> P7
    P6 --> P7
    P7_PREP -.-> P7

    P7 --> GATE_CUT
    GATE_CUT --> P8
```

### 可并行开发窗口说明

1. **窗口 A（规划合并后立即可并行）**：
   - `feature/native-qt-foundation`（Phase 1）
   - **Map Feasibility Gate**（独立实验验证，不提交至主干业务代码）
   - Ubuntu 目标机硬件/GPU/Wayland 环境探针调研（Phase 7a）
2. **窗口 B（Phase 1 合并后高度并行 — 最多 4 路并行）**：
   - `feature/native-map-navigation`（Phase 2，前提：Map Feasibility Gate 通过）
   - `feature/native-gps-integration`（Phase 3，依赖 Phase 1 的 GPS 契约与 State Store）
   - `feature/native-vision-preview`（Phase 4，依赖 Phase 1 的 Vision 契约与 Camera 槽位）
   - `feature/native-voice-interaction`（Phase 5，依赖 Phase 1 的 Destination 契约与 Voice 槽位）
3. **窗口 C（集成与交付）**：
   - `feature/native-ar-coordinator`（Phase 6）等待 Phase 2/3/4 合并后启动；期间 Phase 5 可继续并行收尾。
   - `feature/native-ubuntu-delivery`（Phase 7）完成完整打包与实机验收。
   - `refactor/native-ui-cutover`（Phase 8）**必须最后执行**。

---

## 2. 完整分支矩阵

### 2.1 `docs/native-qt-architecture-plan`（Planning）

- **Scope**：架构研究、技术选型对比、接口契约草案、ADR、分阶段实施计划与验收门禁。
- **Out of Scope**：任何业务代码、Qt 原型、依赖安装、地图下载、修改 `AGENTS.md` 或删除 `frontend/`。
- **Dependencies**：`origin/main`（`d422fac`）。
- **Deliverables**：`docs/native-migration/` 全套文档与 `adr/ADR-001`–`ADR-005`。
- **Acceptance Criteria**：通过 10 项文档一致性自查，所有技术决策具备官方证据或明确 `OPEN` 标记。
- **Test Strategy**：Markdown 链接/结构审查、Mermaid 语法校验、工作区零业务文件改动核验。
- **Merge Gate**：人工架构评审通过。
- **Estimated Complexity**：Medium。
- **Potential File Ownership**：`docs/native-migration/**`。
- **Potential Merge Conflicts**：极低（独立新增目录）。

### 2.2 `feature/native-qt-foundation`（Phase 1）

- **Scope**：PySide6 启动入口、QML 主壳体布局（含插件槽位）、`ApplicationStateStore`、核心契约模型、无头测试框架。
- **Out of Scope**：真实地图渲染、联网算路、GPS WS 客户端、摄像头采集、语音录音。
- **Dependencies**：Planning 合并。
- **Deliverables**：`native_app/` 骨架、`shared_contracts/`、`pytest` 无头基线。
- **Acceptance Criteria**：应用可无头/桌面启动，全屏/窗口与 Live/Demo 切换正常，契约单测全绿。
- **Test Strategy**：`pytest` + `QT_QPA_PLATFORM=offscreen` QML 加载测试。
- **Merge Gate**：核心契约 API 冻结 + 现有 `backend`/`frontend` 回归全绿。
- **Estimated Complexity**：Medium。
- **Potential File Ownership**：`native_app/app.py`, `native_app/core/state_store.py`, `native_app/qml/MainWindow.qml`, `shared_contracts/**`。
- **Potential Merge Conflicts**：中（后续所有并行分支依赖此基线，因此必须小而稳，尽快合并）。

### 2.3 `feature/native-map-navigation`（Phase 2）

- **Scope**：`NativeMapAdapter`、`PoiSearchProvider`、`RoutingProvider`、`CoordTransform`、`RouteMatcher`、`NavigationController`、`ReroutingController` 与 Demo 模拟。
- **Out of Scope**：真实 GPS 总线订阅、摄像头/OCR、语音录音、删除 Web 前端。
- **Dependencies**：Phase 1 合并 + **Map Feasibility Gate** 通过。
- **Deliverables**：地图渲染 QML 组件、导航核心算法与 Provider 适配层。
- **Acceptance Criteria**：通过导航四类必测场景；实测路线绘制与车标推进流畅。
- **Test Strategy**：确定性路由匹配与偏航单测（离线）+ 人工联网算路验收。
- **Merge Gate**：`ADR-002`/`ADR-003` 均处于 `Accepted` + 四类测试全绿 + 无硬编码密钥。
- **Estimated Complexity**：High。
- **Potential File Ownership**：`native_app/adapters/map/**`, `native_app/adapters/routing/**`, `native_app/adapters/poi/**`, `native_app/core/navigation/**`, `native_app/qml/map/**`。
- **Potential Merge Conflicts**：中（`native_app/app.py` 依赖注入注册点、`MainWindow.qml` 地图槽位）。

### 2.4 `feature/native-gps-integration`（Phase 3）

- **Scope**：Qt `GpsClient`（HTTP 快照 + WS 实时流 + 重连）、`GpsController`（心跳、去重、精度门限、巡航防抖）、状态栏 GPS 绑定。
- **Out of Scope**：修改 FastAPI GPS 总线核心协议、iOS App 改动、地图算路。
- **Dependencies**：Phase 1 合并。
- **Deliverables**：GPS 客户端与控制器模块、状态栏组件。
- **Acceptance Criteria**：10 秒离线、>100m 弱信号、乱序丢弃与断线重连全部验证通过。
- **Test Strategy**：本地 mock WS 服务端与合成 WGS-84 轨迹测试。
- **Merge Gate**：后端 GPS 零破坏性变更 + 合成与实机联调通过。
- **Estimated Complexity**：Medium。
- **Potential File Ownership**：`native_app/adapters/gps/**`, `native_app/core/gps/**`, `native_app/qml/status/GpsStatusBadge.qml`。
- **Potential Merge Conflicts**：低（仅在应用装配入口有少量注册行）。

### 2.5 `feature/native-vision-preview`（Phase 4）

- **Scope**：Single-Owner `CameraFrameAdapter`、独立 OCR Worker 桥接、`VisionEventClient`、QML `VideoOutput` + 原生 bbox 绘制。
- **Out of Scope**：重写 RapidOCR/matcher/tracker 算法、修改导航距离触发逻辑。
- **Dependencies**：Phase 1 合并。
- **Deliverables**：相机采集适配、Vision 桥接、AR 视图组件。
- **Acceptance Criteria**：离线 MP4 与 Ubuntu V4L2/RTSP 预览流畅，OCR 不阻塞主线程，断流立即清框。
- **Test Strategy**：假帧源 + Stub OCR 确定性测试 + 现有 `backend/tests/test_vision_*.py` 回归。
- **Merge Gate**：单所有者采集验证 + 无主线程阻塞 + CLI 独立运行不回归。
- **Estimated Complexity**：High。
- **Potential File Ownership**：`native_app/adapters/camera/**`, `native_app/adapters/vision/**`, `native_app/core/vision/**`, `native_app/qml/camera/**`。
- **Potential Merge Conflicts**：低（可选扩展 `backend/app/vision/models.py` 时拆为独立前置小 PR）。

### 2.6 `feature/native-voice-interaction`（Phase 5）

- **Scope**：原生麦克风录音、语音交互状态机、ASR 适配（腾讯云或备选本地 ASR）、目的地意图解析与 Voice HUD。
- **Out of Scope**：复杂多轮对话 LLM、修改浏览器端 `SpeechRecognition`。
- **Dependencies**：Phase 1 合并 + Destination 契约稳定。
- **Deliverables**：Voice 适配器、控制器、意图解析器与 QML HUD。
- **Acceptance Criteria**：录音/转写/错误降级闭环可用，无密钥/断网不崩溃。
- **Test Strategy**：离线音频/Mock ASR 单测 + 意图解析回归测试。
- **Merge Gate**：不依赖收费云 API 即可通过 CI 测试 + 无凭证泄露。
- **Estimated Complexity**：Medium。
- **Potential File Ownership**：`native_app/adapters/voice/**`, `native_app/core/voice/**`, `native_app/qml/voice/**`。
- **Potential Merge Conflicts**：低。

### 2.7 `feature/native-ar-coordinator`（Phase 6）

- **Scope**：`NavigationVisionCoordinator`（距离触发迟滞、`target_generation` 代际隔离、启停与清框联动）、导航/AR 联合视图体验。
- **Out of Scope**：修改底层地图渲染或 OCR 推理算法。
- **Dependencies**：Phase 2 + Phase 3 + Phase 4 合并。
- **Deliverables**：Coordinator 模块、联动视图逻辑、端到端集成测试。
- **Acceptance Criteria**：目标切换不串台、接近自动激活、驶离自动暂停、断流/取消瞬间清框。
- **Test Strategy**：全链路确定性仿真（合成 GPS + 合成视频/事件流）。
- **Merge Gate**：所有状态转换与竞态用例 100% 通过。
- **Estimated Complexity**：Medium。
- **Potential File Ownership**：`native_app/core/coordinator/**`, `native_app/qml/overlays/**`。
- **Potential Merge Conflicts**：中（串联多个控制器，需在 Phase 2/3/4 合并后再开分支以最小化冲突）。

### 2.8 `feature/native-ubuntu-delivery`（Phase 7）

- **Scope**：Ubuntu `systemd` 单元、环境自检脚本、异常重启恢复、GPU/视频性能基准与实机验收报告。
- **Out of Scope**：删除 `frontend/`、引入新业务功能。
- **Dependencies**：Phase 5 + Phase 6 合并（环境调研子项可提前）。
- **Deliverables**：`deploy/ubuntu/**`、探针脚本、实机验收报告。
- **Acceptance Criteria**：通过 `07-acceptance-and-cutover.md` 全部实机稳定性与性能指标。
- **Test Strategy**：实机故障注入（kill 进程、拔插 USB 摄像头、断网、长稳 2 小时）。
- **Merge Gate**：实机验收清单全部签核。
- **Estimated Complexity**：Medium。
- **Potential File Ownership**：`deploy/ubuntu/**`, `scripts/check_ubuntu_native_env.sh`。
- **Potential Merge Conflicts**：极低。

### 2.9 `refactor/native-ui-cutover`（Phase 8）

- **Scope**：移除 `frontend/` 与旧 Web 容器/Nginx 配置，全面更新 `AGENTS.md` / `README.md` / `ARCHITECTURE.md` / `DEVELOPMENT.md`。
- **Out of Scope**：修改已验收的原生业务功能。
- **Dependencies**：Phase 7 合并 + **Legacy Cutover Gate** 通过。
- **Deliverables**：精简后的原生仓库、更新后的顶层文档与冒烟脚本。
- **Acceptance Criteria**：无残留旧 Web 死链，全量测试与全新环境冒烟通过。
- **Test Strategy**：全量 `pytest` + 仓库卫生测试 + 新冒烟脚本。
- **Merge Gate**：已打 `v1-amap-web-final` 回滚标签 + 负责人最终批准。
- **Estimated Complexity**：Low。
- **Potential File Ownership**：`frontend/`（删除）, `docker-compose.yml`, `AGENTS.md`, `README.md`, `ARCHITECTURE.md`, `DEVELOPMENT.md`。
- **Potential Merge Conflicts**：低（作为收尾串行分支执行）。

---

## 3. Git Worktree 与 PR 协作规范

1. **独立 Linked Worktree 隔离**：
   - 每个开发分支在 `.worktrees/<branch-short-name>` 下创建独立 Linked Worktree（`.worktrees/` 已在 `.gitignore` 中排除），例如：
     ```bash
     git worktree add -b feature/native-qt-foundation .worktrees/native-qt-foundation origin/main
     ```
   - **严禁在主工作区直接试验新地图引擎、编译 C++ 插件或切分支干扰未提交实验文件**。
2. **分支基线与 Stacked PR 规则**：
   - 每个分支均从最新已合并的 `origin/main` 创建。
   - 若某分支确需依赖尚未合并的前置 PR，必须使用**显式声明依赖的小型 Stacked PR**（目标分支指向前置分支，合并后再改指向 `main`），禁止隐式复制他人未合并代码。
   - **禁止无依据的循环 Cherry-pick**，禁止对已合并分支执行强制 rebase 或 force push 来消除 ahead/behind 提示。
3. **单一职责与契约优先拆 PR**：
   - 每个 PR 只承担一个明确职责；**公共契约模型（`shared_contracts/`）与具体外部适配器实现尽量拆分为独立提交或独立 PR**，以便并行分支尽早基于契约开工。
4. **多人并行修改 Qt / QML 防冲突规则**：
   - **按域分目录，禁止巨型单文件**：`MainWindow.qml` 仅保留顶级布局框架和 `Loader` 槽位（`mapPaneSource`、`cameraPaneSource`、`voiceHudSource`、`statusBarModel`）；各阶段业务分别在 `qml/map/`、`qml/camera/`、`qml/voice/`、`qml/status/` 内独立开发。
   - **集中式注册表薄化**：`native_app/app.py` 采用模块化 `register_*_module(engine, container)` 函数，各并行分支仅新增独立模块文件并在装配清单追加一行，避免在中心文件内大段修改同一区域。
   - **共享样式令牌只增不改**：`qml/theme/Theme.qml`（颜色、字体、间距）在 Phase 1 冻结基础键名，后续分支只允许追加新语义键，避免同时改写已有常量引发合并冲突。

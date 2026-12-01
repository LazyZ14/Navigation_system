# 07 — 分阶段验收协议、Ubuntu 实机验证与 Web Cutover 标准

> **原则**：证据先于结论（Evidence before assertions）。任何阶段未通过对应 Gate 前，不得宣称完成或进入下一阻塞阶段。

---

## 1. Map Feasibility Gate（Phase 2 强制前置门禁）

在编写 Phase 2 正式导航业务代码前，必须以独立 Spike / 验证记录完成以下 4 项门禁，结果回填至 `ADR-002` 与 `ADR-003`：

| 门禁项 | 验证内容 | 通过标准 |
| --- | --- | --- |
| **G-MAP-1：渲染与 ABI** | 在目标 Ubuntu 环境中，使用项目锁定版本的 Python + PySide6 加载候选原生地图组件（优先验证 MapLibre Native Qt，备选 Qt Location + 自定义合规瓦片）。 | 应用稳定启动，平移/缩放/旋转/倾斜（如支持）无崩溃、无黑屏、无 ABI 符号错误。 |
| **G-MAP-2：同屏共存** | 地图视图与 `VideoOutput`（模拟 1080p@30fps 视频）同屏运行 15 分钟。 | UI 保持 >= 30 FPS，无 OpenGL/RHI 上下文抢占崩溃，内存无持续单调泄漏。 |
| **G-MAP-3：数据与授权合规** | 核实所选底图瓦片源、POI 搜索与算路服务商的条款与坐标体系。 | 明确书面/官方条款依据：**不违规将高德路线套用于第三方底图**，不长期滥用 OSMF 公共测试瓦片，底图与路线坐标系对齐（或边界单向转换误差 `< 2m`）。 |
| **G-MAP-4：无 WebEngine 核验** | 检查进程依赖树与导入模块。 | 零 `QtWebEngine` / Chromium / HTML 地图组件依赖。 |

---

## 2. 分阶段验收协议（Phase 1 – Phase 6）

| 阶段 | 核心验收项 | 验证方式 |
| --- | --- | --- |
| **Phase 1 — Foundation** | 1. PySide6 壳体可无头及桌面启动，支持全屏/窗口切换；<br>2. Live/Demo 双模式严格隔离；<br>3. 核心契约模型显式类型化（无裸坐标数组）；<br>4. 现有 `backend/` 与 `frontend/` 全量测试零回归。 | `pytest`（含 `QT_QPA_PLATFORM=offscreen`）+ 现有后端/前端全量测试命令。 |
| **Phase 2 — Map & Nav** | 1. 覆盖四类必测导航场景（正常推进、无可达路线、路外/低精度噪点、偏航节流重算）；<br>2. 坐标往返转换误差 `< 2m`；<br>3. 路线折线、车标、转向提示在原生地图上正常渲染；<br>4. 密钥全通过未跟踪环境变量注入。 | 确定性单测 + 凭证/忽略规则检查 + 联网人工算路验证。 |
| **Phase 3 — GPS** | 1. 兼容现有 FastAPI `/api/gps/latest` 与 `/ws/gps/live`；<br>2. 10 秒离线超时、>100m 弱信号暂缓、乱序/重复 `sequence` 丢弃、WS 断线自动重连；<br>3. 实测 iPhone `GpsSender` 或合成推流接入正常。 | 合成 GPS 回归测试 + 真机/局域网联调检查。 |
| **Phase 4 — Vision** | 1. Single-Owner 采集打开 V4L2/RTSP/MP4 无设备抢占；<br>2. OCR 运行在独立线程/进程，QML 主线程零阻塞；<br>3. 断流（`frame_available=False`）在 1 帧周期内清空 AR 框；<br>4. `backend/app/vision/stream_runner.py` 独立 CLI 与原单测 100% 通过。 | Stub OCR 确定性测试 + 离线视频/实机摄像头实测 + 现有 vision 回归测试。 |
| **Phase 5 — Voice** | 1. 原生录音、状态切换、目的地意图解析可用；<br>2. 断网/无密钥/静音/超长音频优雅降级不崩溃；<br>3. CI 测试不调用收费云 API。 | 离线 Mock ASR 测试 + 人工真麦验证。 |
| **Phase 6 — Coordinator** | 1. 距离触发含迟滞防抖（进激活区启动、偏航驶离暂停）；<br>2. 快速切换目的地通过 `target_generation` 彻底丢弃旧事件；<br>3. 取消导航/切换 Demo 模式/断流立即清空 AR 框。 | 全链路确定性仿真测试（合成 GPS + 合成视频事件）。 |

---

## 3. Ubuntu 目标机实机验证清单（Phase 7）

> **注意**：以下硬件规格目前均为 `OPEN`（未实机采集），必须在 Phase 7a/7 实机运行探针后如实填写，严禁编造型号或驱动版本。

### 3.1 目标环境基线记录表（待实机填报）

| 环境项 | 记录值 | 状态 |
| --- | --- | --- |
| Ubuntu 发行版与内核版本 | `待采集 (lsb_release -a / uname -r)` | `OPEN` |
| CPU / 内存规格 | `待采集` | `OPEN` |
| GPU 型号与驱动（Mesa / NVIDIA / VA-API） | `待采集 (glxinfo / vainfo / vulkaninfo)` | `OPEN` |
| 显示服务器与分辨率/触屏 | `待采集 (Wayland / X11)` | `OPEN` |
| Python / PySide6 / Qt 6 精确版本 | `待采集` | `OPEN` |
| 实测摄像头型号与接口（V4L2 / RTSP） | `待采集` | `OPEN` |

### 3.2 实机性能与稳定性验收标准

1. **冷启动时间**：`systemd` 拉起 `nav-gps-bus` 与 `nav-qt-ui` 至主界面可交互 `< 8 秒`（不含外部网络首次算路）。
2. **渲染帧率**：地图跟随 + 1080p 视频预览 + AR 框同屏运行时，UI 渲染帧率稳定 `>= 30 FPS`，触控响应无明显卡顿。
3. **AR 叠加端到端延迟**：从摄像头帧采集到 QML 预览与 bbox 更新的延迟稳定 `< 200 ms`（OCR 跳帧期间由跟踪器平滑外推）。
4. **长稳测试**：连续运行 `>= 2 小时`（合成/实车循环），无进程崩溃、无显存/内存持续泄漏（RSS 增长收敛）、无 V4L2 掉帧死锁。
5. **故障隔离与恢复**：
   - `kill -9` 杀掉 Qt 进程：FastAPI GPS 总线在线状态与连接不受影响，`systemd` 自动拉起 Qt 进程并在 10 秒内恢复 GPS 订阅与摄像头预览。
   - `kill -9` 杀掉 OCR Worker：Qt UI 立即清空 AR 框，地图导航不中断，Worker 自动限频拉起恢复识别。
   - 断网/弱网切换：不崩溃，保留已缓存路线并提示网络状态；恢复联网后重算与搜索自动恢复。
   - 拔插 USB 摄像头 / 中断 RTSP：立即触发 `frame_available=False` 清框，重连恢复后无残留旧框。

---

## 4. Legacy Web Cutover Gate（Phase 8 唯一准入标准）

只有在以下**全部 7 项条件**同时满足并由项目负责人签字确认后，才允许创建并合并 `refactor/native-ui-cutover` 移除 `frontend/`：

1. **功能对等达标**：原生 Qt 应用已完整覆盖当前 Web 端全部核心能力（实时/Demo 双模式、POI 搜索、路线规划、逐路段导航、偏航节流重算、GPS 在线监控、语音目的地输入），并完成 AR 视觉联动。
2. **无浏览器内核核验**：最终运行包与运行进程中零浏览器、零 `QtWebEngine`、零 HTML 地图依赖。
3. **合规与凭证审计通过**：底图、路线、POI、语音与开源组件（LGPLv3/BSD）合规核查完毕；仓库无硬编码密钥、无真实用户定位轨迹。
4. **Phase 7 实机验收全绿**：Ubuntu 目标机完成长稳（>= 2 小时）与全部故障注入恢复测试。
5. **资产完整性保留**：FastAPI GPS 总线（`backend/app/gps/`）、iOS `GpsSender`（`ios/`）与独立 Vision CLI（`backend/app/vision/`）全部回归测试通过。
6. **回滚基线已固化**：在 `main` 上为旧 Web 版本创建不可变 Git 标签（例如 `v1-amap-web-final`），并记录回滚操作步骤。
7. **治理文档同步就绪**：同步更新 `AGENTS.md`、`README.md`、`ARCHITECTURE.md`、`DEVELOPMENT.md` 与 `scripts/smoke_test.sh` 的变更方案已通过评审。

# 06 — 迁移风险登记册（Risk Register）

> **说明**：覆盖法律授权、图形与硬件栈、采集与视频延迟、坐标与定位安全、长期运行稳定性及迁移回滚等高优先级风险。

| 风险 ID | 风险类别 | 风险描述 | 严重度 | 发生概率 | 缓解与控制措施 | 触发/检查节点 |
| --- | --- | --- | --- | --- | --- | --- |
| **R-01** | **地图与路线授权合规** | 未经许可将高德 Web 服务 API 路线/POI 叠加到 OSM/MapLibre 等第三方底图，违反高德服务条款；或在中国境内公开道路使用无审图号境外底图，触发合规风险。 | **Critical** | High | 设立 **Map Feasibility Gate**，在 Phase 2 编码前明确合法的「底图 + 路线」同源授权方案；禁止默认假设高德路线可自由套用第三方底图；不编造商务授权结论。 | Phase 2 前（Gate） |
| **R-02** | **OSMF 公共瓦片限流/封禁** | 误将 Qt Location `osm` 插件当作「无需外部数据服务」，持续直连 `tile.openstreetmap.org` 导致 IP/应用被封禁。 | High | High | 明确 `osm` 插件仅用默认源做极低频开发验证，必须配置自定义 `User-Agent`、>=7 天本地缓存，并在持续测试/生产前切换至合规商业或自托管瓦片源。 | Phase 2 |
| **R-03** | **MapLibre Qt 与 PySide6 ABI / OpenGL 冲突** | `maplibre-native-qt` 无官方 PySide6 wheel，源码编译若与 PySide6 内置 Qt 6 次版本不一致会导致段错误；强制 OpenGL RHI 可能与 Ubuntu Wayland/VA-API 视频解码冲突。 | **Critical** | Medium | 在目标 Ubuntu 机器上于 Map Feasibility Gate 阶段做最小可复现编译与同屏渲染验证（Map + VideoOutput）；锁定 Qt 6 与 PySide6 精确版本；保留 `NativeMapAdapter` 抽象以便必要时切回 Qt Location 备选方案。 | Map Feasibility Gate / Phase 2 |
| **R-04** | **Ubuntu GPU 驱动与显示服务器不确定性** | 目标机 Ubuntu 版本、GPU 型号、Mesa/NVIDIA 驱动及 Wayland/X11 尚未实机核验，若退化为 CPU 软件渲染（llvmpipe），地图+视频将严重掉帧。 | High | Medium | 保持硬件参数为 `OPEN`，禁止凭猜测假设硬件能力；在 Phase 7a 尽早运行无侵入环境探针记录真实 GPU/RHI/VA-API 指标。 | Phase 2 / Phase 7a |
| **R-05** | **V4L2 摄像头设备独占冲突** | Qt UI 预览与 Vision OCR 进程同时直接打开 `/dev/video0` 会导致 `EBUSY` 打开失败或帧流损坏；RTSP 双开则翻倍消耗解码算力。 | High | High | 通过 `ADR-004` 强制实行 **Single-Owner Camera Capture**；由唯一所有者采集并向 `QVideoSink` 与有界 OCR 队列分发帧。 | Phase 4 |
| **R-06** | **视频预览与 AR 框叠加延迟 / 主线程卡顿** | RapidOCR 在 QML 主线程运行或采用无界队列，导致 UI 冻结、内存暴涨或 AR 绿框明显滞后于画面物体。 | High | Medium | OCR 必须脱离 QML 主线程；采用 `drop_oldest` 有界队列（容量 1）；在 `VideoFrame` 中记录 `captured_at_ms` 监控端到端延迟（目标 < 150ms），结合 `SingleTargetTracker` 帧间外推平滑。 | Phase 4 / Phase 7 |
| **R-07** | **PR #5 `frame_index` 复用导致事件去重误杀** | 现有 `stream_runner.py` 在断流发送 `frame_available=False` 时复用下一帧 `frame_index`，若原生客户端按 `frame_index` 严格去重，可能误丢恢复后的第一帧。 | Medium | High | 在 `03-interface-contracts.md` 显式记录该现状；客户端不得仅以 `frame_index` 去重，并在 Phase 4 提出向后兼容的 `stream_session_id` 与严格递增 `event_seq`。 | Phase 4 / Phase 6 |
| **R-08** | **坐标系混用（WGS-84 vs. GCJ-02）** | 原生地图底图与外部算路/GPS 坐标系不一致导致 50–500 m 偏移，引起车标飘移或误判偏航重算。 | **Critical** | Medium | 内部状态恒为 WGS-84 且字段显式为 `lat`/`lon`；所有转换集中在边界适配器 `coord_transform.py` 并附带往返误差 `< 2m` 的强制单元测试。 | Phase 2 / Phase 3 |
| **R-09** | **GPS 弱信号/断联引发错误偏航或视觉误触发** | 隧道/地库定位精度恶化或超过 10 秒断联，若不加过滤会触发高频重算耗尽配额，或错误激活视觉搜索。 | Medium | High | 沿用成熟门限：`> 100m` 暂缓更新、`> 50m` 禁止重算、连续 3 次偏航 + 10 秒冷却；Coordinator 仅在 `gps_online == True` 且满足迟滞距离门限时激活视觉。 | Phase 2 / Phase 3 / Phase 6 |
| **R-10** | **语音后端 `Origin` 校验不兼容原生客户端** | 现有 `/api/voice/transcribe` 强制校验浏览器 `Origin` 白名单，原生 Python/Qt HTTP 客户端默认不带 `Origin` 头会返回 `403`。 | Medium | High | Phase 5 明确区分浏览器语音与原生录音路径，评估为本地原生客户端增加安全鉴权（如本地回环 Token）或切换本地离线 ASR，禁止简单放开任意公网访问。 | Phase 5 |
| **R-11** | **车载长时间运行内存泄漏与僵尸进程** | Qt 纹理/QVideoFrame 未释放、OpenCV 缓冲堆积或 OCR 子进程异常退出导致数小时运行后 OOM 或摄像头句柄未释放。 | High | Medium | 采用显式帧生命周期管理与 `LifecycleManager` 优雅退出钩子；Phase 7 强制执行 >= 2 小时连续压测与 `kill -9` 故障注入验收。 | Phase 7 |
| **R-12** | **迁移中断或实机不达标回滚风险** | 过早删除 `frontend/` 导致原生端未成熟时项目失去可用演示与实车导航基线。 | High | Low | 坚持渐进迁移：Phase 1–7 全程保留 `frontend/`；Phase 8 Cutover 前必须通过全部 Gate 并打稳定 Git 标签（`v1-amap-web-final`），确保一键可回滚。 | Phase 8 |

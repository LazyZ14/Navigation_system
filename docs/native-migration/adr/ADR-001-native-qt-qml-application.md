# ADR-001 — Native Qt 6 / QML / PySide6 Application Stack

- **Decision Status**：`PROPOSED`（目标架构基线，待 Ubuntu 目标硬件实测确认）
- **Date / Verification Date**：2026-12-01
- **Baseline**：`origin/main` @ `d422fac83c6ca093a784e084ac26d3255e6c894f`

---

## Context

项目确定将车载导航与 AR 视觉实验系统从高德 Web 前端迁移至 Ubuntu 平台上的完全原生桌面/车载应用，明确禁止使用浏览器、`Qt WebEngine` 或嵌入 HTML 地图。项目现有后端（FastAPI GPS 总线、Pydantic 数据模型）与视觉识别管道（OpenCV、RapidOCR）均基于 Python 3.11+。

## Decision

采用 **Qt 6 + Qt Quick / QML + PySide6（Python >= 3.11）** 作为原生客户端主技术栈：

1. **Layer 1（UI）**：使用 Qt Quick / QML 声明式构建全屏触控车载界面、原生视频预览与 AR 覆盖层。
2. **Layer 2（应用核心）**：使用 Python + PySide6 实现 `ApplicationStateStore`、导航/GPS/视觉/语音控制器与 `LifecycleManager`，通过 Signal/Slot 与 `Q_PROPERTY` 向 QML 暴露不可变快照。
3. **线程纪律**：QML 主线程/渲染线程严禁执行同步 HTTP 算路、磁盘 I/O 或 OCR 推理；计算与网络任务在后台线程/独立进程执行，仅通过 `QueuedConnection` 回传状态。
4. **合规分发**：遵守 PySide6 / Qt 6 的 **LGPLv3** 动态链接条款，保留许可证与版权声明，不采用静态链接闭源分发。

## Evidence

- **Version**：Qt 6.5+ LTS / 6.8+ LTS；PySide6 6.x；Python >= 3.11（与现有 `backend/pyproject.toml` 对齐）。
- **Source URL**：
  - <https://doc.qt.io/qtforpython-6/index.html>
  - <https://doc.qt.io/qtforpython-6/licenses.html>
  - <https://doc.qt.io/qt-6/qtquick-visualcanvas-scenegraph-renderer.html>
- **Verification Date**：2026-12-01

## Trade-offs

- **优势**：直接复用现有 Python 生态（Pydantic 契约、pytest、Vision 管道、异步客户端），开发迭代快；QML 原生 GPU 渲染支持触控、全屏与 `VideoOutput`。
- **代价**：若地图引擎选用 C++ 源码编译的 `maplibre-native-qt`，必须严格锁定 PySide6 与系统/编译用 Qt 6 的主次版本 ABI；Python GIL 要求将重计算任务隔离至 C 扩展（ONNXRuntime/OpenCV）或独立子进程。

## Open Questions

- `OPEN`：目标 Ubuntu 主机的发行版版本、GPU 型号、驱动（Mesa/NVIDIA/VA-API）与显示服务器（Wayland vs. X11）下 PySide6 + RHI 的实机渲染性能。

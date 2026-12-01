# ADR-004 — Single-Owner Camera Capture & Off-Main-Thread OCR

- **Decision Status**：`PROPOSED`
- **Date / Verification Date**：2026-12-01
- **Baseline**：`origin/main` @ `d422fac83c6ca093a784e084ac26d3255e6c894f`（含 PR #5）

---

## Context

PR #5 已在 `backend/app/vision/stream_runner.py` 中实现了 Ubuntu USB/V4L2 与 RTSP 摄像头接入、RapidOCR 跳帧识别、单目标跟踪及 JSONL 事件输出。迁移至原生 Qt 界面后，系统需要同时提供流畅的实时视频预览（>= 30 FPS）和目标 POI 的 AR 边界框叠加。在 Linux 上，V4L2 设备节点（`/dev/video0`）通常不允许两个独立消费者同时打开；同时 RapidOCR CPU/ONNXRuntime 推理耗时远超单帧 33ms 预算，若运行在 QML 主线程将导致界面卡死。

## Decision

1. **单一采集所有者（Single-Owner Capture）**：任一 V4L2 设备或 RTSP 流在运行时只能由唯一的 `CameraFrameAdapter` 打开与解码。
2. **一读二分发 + 非阻塞丢旧策略**：
   - 采集线程按原生帧率将帧推送至 Qt `QVideoSink` 供 QML `VideoOutput` 渲染。
   - 同时通过容量为 1、策略为 `drop_oldest` 的有界通道将最新帧投递给独立 OCR Worker（子进程或独立后台线程），**绝不允许 OCR 反压阻塞视频预览或 QML 主线程**。
3. **复用核心、保留独立 CLI**：OCR Worker 直接调用 `backend/app/vision/pipeline.py`（`TargetPoiVisionPipeline`）与 `RapidOcrTextDetector`，不重写核心匹配与跟踪逻辑，并确保 `stream_runner.py` 继续支持脱离 Qt 独立运行。
4. **断流清框与事件排序安全**：收到 `frame_available=False` 或 OCR Worker 失联时，Qt UI 在下一渲染周期内立即清空 AR 框；客户端不得仅凭 `frame_index` 做唯一去重（规避 PR #5 断流通知与恢复首帧共用 `frame_index` 的语义特性），并在后续向后兼容扩展 `stream_session_id`、`event_seq` 与 `target_generation`。

## Evidence

- **Version**：Qt 6 `QtMultimedia`（`QVideoSink` / `VideoOutput` / FFmpeg 后端）；`backend/app/vision/` @ `d422fac`。
- **Source URL**：
  - <https://doc.qt.io/qt-6/qtmultimedia-index.html>
  - <https://doc.qt.io/qt-6/qml-qtmultimedia-videooutput.html>
  - <https://doc.qt.io/qt-6/qvideosink.html>
- **Verification Date**：2026-12-01

## Trade-offs

- **优势**：彻底避免 V4L2 `EBUSY` 争抢与 RTSP 双解码开销；保障 UI 渲染与 OCR 算力解耦；OCR 崩溃不影响地图导航与预览恢复。
- **代价**：需要在采集侧处理 OpenCV 帧格式到 `QVideoFrame` 的高效转换以及跨进程/线程的帧生命周期管理。

## Open Questions

- `OPEN`：Phase 4 实机基准测试后决定跨进程帧传输具体实现（POSIX Shared Memory vs. 独立 Camera+Vision Daemon 推送），以及像素格式（`NV12` / `RGB24` / `BGR24`）。

# 阶段 1 设计文档：解耦式定向 POI 视觉识别模块

**日期**：2026-11-30  
**状态**：待确认（确认后进入实现计划）  
**范围**：本阶段仅实现完全解耦的**定向 POI 视觉识别核心模块**（离线视频与实时视频流通用引擎），暂不修改现有 GPS 总线、高德前端或接入 MediaMTX / iPad 客户端（预留标准事件输出契约供阶段 2/3 直接挂载）。

---

## 1. 背景与目标

### 核心诉求
- 车内采用 **Ubuntu 独显主机 + 车载摄像头 + iPad 薄显示终端** 架构，所有视觉算法跑在 Ubuntu 端。
- 业务链路为：`用户选点确认目标 POI → 切至实景画面 → 接近目标附近时激活定向识别 → 锁定并高亮绘制该目标的 bbox`。
- 基于实拍视频 Spike 验证结果：
  - 零样本 `YOLO-World` 对国内沿街商铺门头漏检严重（如“百津汤包”直接漏检）；
  - `PP-OCRv4`（RapidOCR）对中文招牌召回率高、框贴合好，但存在两类问题：非目标噪声多（租房广告、路牌）与全图逐帧推理耗时高；
  - 原始视频可能存在旋转元数据（竖屏横倒 90°），采集层必须显式旋正。

### 目标（Goals）
1. **定向单目标匹配**：输入明确的 `TargetPoi`（目标名称、别名/关键词、WGS-84 坐标），只锁定与该目标匹配的招牌，自动过滤租房广告、警示牌与其他无关店铺。
2. **跳帧 OCR + 帧间平滑跟踪**：每 `N` 帧执行一次全图 OCR 检测（如每 5~10 帧），中间帧通过线性速度外推 + 指数移动平均（EMA）平滑输出归一化 bbox（`[0, 1]`），保证 30 FPS 流畅跟车不抖动。
3. **纯算法层与 CV/OCR 引擎彻底解耦**：状态机、目标匹配器、跟踪外推器均为纯 Python/Pydantic 模块，不依赖 OpenCV 或 OCR 运行时，保证同一输入序列产生**完全确定可重复**的状态输出。
4. **同时支持离线视频与实时流输入**：同一个引擎既可离线跑 `.mp4` 回归测试并输出 H.264 标注视频，也可直接接 `RTSP` / `USB V4L2` 摄像头流输出结构化事件。

### 非目标（Non-Goals）
- 不在本阶段做全路段开放式商铺识别、OCR 建库或用户画像/推荐。
- 不在本阶段引入 MediaMTX 推流、FastAPI 路由或 iPad 客户端 UI（仅定义事件模型以保证无缝衔接）。
- 不强制安装重量级 GPU 框架到现有 `backend/.venv` 核心依赖中，视觉依赖放在 `pyproject.toml` 可选分组 `[vision]`。

---

## 2. 方案对比与选型

| 方案 | 原理 | 优缺点 | 结论 |
| :--- | :--- | :--- | :--- |
| **A. 跳帧 PP-OCRv4 + 帧间跟踪外推 + 目标白名单匹配** | 每 `N` 帧跑全图 PP-OCRv4（RapidOCR）获取文本与框；按目标 POI 名称/关键词模糊匹配过滤；中间帧用速度外推 + EMA 平滑跟踪 | 国内商铺召回高、零训练、单目标过滤后几乎无噪声、Ubuntu GPU 上轻松达 30 FPS；对纯无字建筑/入口较弱（后续可按需挂单次 VLM 兜底） | **采用（本阶段实现）** |
| B. YOLO-World + ByteTrack + 裁剪 OCR | 开放词表先框招牌再 OCR | 速度极快，但实测 Spike 中对国内城中村/沿街商铺门头漏检严重 | 放弃 |
| C. 逐帧 VLM（如 Qwen-VL） | 直接让多模态大模型输出 bbox | 单帧 0.5~2s，行车实时性不足且显存开销大 | 暂不作为主链路（预留兜底接口） |

---

## 3. 模块设计与目录结构

新建独立子包 `backend/app/vision/`，不侵入 `backend/app/gps/`：

```
backend/app/vision/
├── __init__.py
├── models.py          # 显式类型数据模型（TargetPoi, NormalizedBBox, OcrDetection, VisionFrameEvent 等）
├── matcher.py         # 目标 POI 模糊匹配器（支持主名称、别名/关键词、中文单字纠错与置信度打分）
├── tracker.py         # 单目标跟踪与帧间外推平滑器（IoU 关联、速度估计、EMA 滤波、防闪烁/丢失状态机）
├── pipeline.py        # 确定性视觉识别流水线（调度跳帧 OCR、匹配、跟踪与状态流转）
├── ocr_adapter.py     # RapidOCR 适配器（实现 TextDetector 协议，按需延迟导入）
└── stream_runner.py   # 视频文件 / USB / RTSP 流采集（含显式旋正）与可选 H.264 标注导出 CLI
```

### 3.1 核心数据契约（显式类型，禁止无类型数组表达坐标）

- `GeoPoint`: `lat: float`, `lon: float`（固定 WGS-84，保留供阶段 3 联动）。
- `TargetPoi`:
  - `poi_id: str`
  - `name: str`（例如 `"百津汤包"`）
  - `aliases: list[str]`（可选简称/品牌关键词，例如 `["汤包"]`）
  - `location: GeoPoint | None`
- `NormalizedBBox`:
  - `x1: float`, `y1: float`, `x2: float`, `y2: float`（归一化到 `[0.0, 1.0]`，且满足 `x1 < x2`, `y1 < y2`，分辨率无关，便于 iPad 直接渲染）。
- `VisionState`（枚举）：
  - `idle`（未设置目标）
  - `searching`（已设目标，尚未在画面中锁定）
  - `locked`（已锁定目标 POI，持续输出平滑 bbox）
  - `lost`（曾锁定但连续 `max_missed_ocr_cycles` 个 OCR 周期未再检出，停止画框等待重锁）
- `VisionFrameEvent`（每帧输出，直接复用为阶段 3 的 `WS /ws/vision/live` 消息载荷）：
  - `frame_index: int`
  - `timestamp_ms: int`
  - `state: VisionState`
  - `target_name: str | None`
  - `bbox: NormalizedBBox | None`
  - `matched_text: str | None`（实际 OCR 读出的文本，如 `"古津汤包"`）
  - `match_score: float`（`0.0 ~ 1.0`）
  - `is_extrapolated: bool`（是否为跳帧外推结果）
  - `ocr_ran: bool`（本帧是否执行了 OCR）

### 3.2 状态机与关键算法策略

1. **目标匹配（`matcher.py`）**：
   - 文本归一化：去空白与标点，保留中文与字母数字。
   - 组合打分：子串包含加权 + 字符集合重叠 + `SequenceMatcher` 编辑相似度；例如目标 `"百津汤包"` 遇到 OCR 误识 `"古津汤包"`（3/4 字匹配，相似度 0.75）可稳定命中，同时过滤 `"出租"`、`"禁止占用"`、`"宽带报装"`（得分 < 0.55）。
   - 避免短词误伤：目标名与 OCR 文本有效长度均 `< 2` 时不触发匹配。
2. **跳帧检测与平滑跟踪（`tracker.py` & `pipeline.py`）**：
   - 配置参数 `ocr_every_n_frames`（默认 `5`）、`min_match_score`（默认 `0.6`）、`ema_alpha`（默认 `0.45`）、`max_extrapolate_frames`（默认 `15`）、`confirm_hits`（默认 `2`，连续或近邻 2 次 OCR 命中才从 `searching` 进入 `locked`，防止单帧偶发误检闪烁）。
   - **OCR 帧**：若命中目标，用新框更新速度估计 `(vx, vy)` 并做 EMA 平滑；若未命中则递增丢失计数，超限时转入 `lost` 并清空 bbox。
   - **非 OCR 中间帧**：处于 `locked` 且在最大外推帧数内时，按上一帧速度外推中心点并裁剪到 `[0, 1]`，保持框平滑跟随车辆移动。
   - **中途切换/取消目标**：调用 `set_target(new_poi)` 或 `clear_target()` 立即清空旧跟踪状态，切换至 `searching` 或 `idle`，不残留旧框。
3. **视频/流输入与旋正（`stream_runner.py`）**：
   - 支持本地 `.mp4`、USB 摄像头索引（如 `0`）或 `rtsp://...`。
   - 支持 `--rotate auto|0|90|180|270`（`auto` 自动读取旋转元数据）。
   - 导出调试视频时优先通过 `ffmpeg`（若可用）或 `avc1` 转码为 H.264，确保 macOS/iPad 直接可播。

---

## 4. 验证计划（TDD 优先）

在 `backend/tests/test_vision_*.py` 中先写失败测试再实现，覆盖四类核心场景：
1. **正常接近与锁定**：模拟车辆逼近目标招牌（含跳帧中间帧外推），验证 `searching → locked` 稳定转换、bbox 平滑推进且完全确定可重复。
2. **无目标 / 噪声过滤**：画面中全是“出租/一房一厅/禁止占用/无关店铺”时，始终保持 `searching`，不输出任何 bbox。
3. **低精度 / 单字 OCR 误识纠错与防抖**：OCR 出现单字误识（如“百津汤包”→“古津汤包”）能命中并输出标准目标名；单帧偶发低置信度误检受 `confirm_hits` 保护不闪烁。
4. **目标丢失与中途切换/取消**：招牌移出画面后正确外推并在超时后转 `lost`；中途更换新目标或取消目标立即重置状态不串台。

最后用你的实拍商铺视频（目标设为 `"百津汤包"`）跑一次端到端 CLI 验证，确认**整段画面只高亮锁定“百津汤包”一个框，所有租房广告和路牌全部消失**。

---

## 5. 后续衔接（阶段 2 & 3 预留）
- 阶段 2（MediaMTX 推流）只需将同一路摄像头喂给 `MediaMTX` 与 `stream_runner.py`。
- 阶段 3（FastAPI 联动）只需在路由中持有 `TargetPoiVisionPipeline` 实例，将 `VisionFrameEvent.model_dump()` 直接通过 `/ws/vision/live` 广播给 iPad。

# 03 — 核心接口契约草案

> **基线**：`origin/main` @ `d422fac83c6ca093a784e084ac26d3255e6c894f`  
> **状态标签约定**：
> - `CURRENT`：已在当前主干代码实现并有测试覆盖的字段或行为。
> - `PROPOSED`：为原生 Qt 迁移拟新增的字段、模型或行为（**尚未实现**）。
> - `OPEN`：设计细节或协议尚未最终决定，须在对应阶段 Gate 冻结。
>
> **工程约束（依据 `AGENTS.md`）**：所有 API/内部契约模型必须使用显式类型与最小示例；坐标必须使用带 `lat`/`lon` 字段的结构化对象，禁止使用无类型数组表达。

---

## 1. 公共基础类型

### `GeoPoint`（WGS-84 坐标点）

| 字段 | 类型 | 约束 | 状态 | 说明 |
| --- | --- | --- | --- | --- |
| `lat` | `float` | `-90.0 <= lat <= 90.0`，禁止 NaN/Inf | `CURRENT` | WGS-84 纬度（见 `backend/app/vision/models.py`、`backend/app/gps/models.py`） |
| `lon` | `float` | `-180.0 <= lon <= 180.0`，禁止 NaN/Inf | `CURRENT` | WGS-84 经度 |

```json
{ "lat": 22.3734, "lon": 113.5786 }
```

---

## 2. GPS Fix Contract（定位数据契约）

保持 FastAPI GPS 总线（`/api/gps/fixes`、`/api/gps/latest`、`/ws/gps/live`）与硬件无关，原生 Qt `GPS Client` 直接消费现有契约。

### 2.1 实时定位帧 `LiveGpsFix`

来源：`backend/app/gps/models.py`

| 字段 | 类型 | 状态 | 说明 |
| --- | --- | --- | --- |
| `device_id` | `str` | `CURRENT` | 设备来源标识（如 `"iphone"`, `"usb-gnss-01"`） |
| `stream_id` | `UUID` | `CURRENT` | 单次定位会话流 ID，用于去重与乱序判定 |
| `sequence` | `int` (`>= 0`) | `CURRENT` | 流内单调递增序号 |
| `lat` | `float` | `CURRENT` | WGS-84 纬度 |
| `lon` | `float` | `CURRENT` | WGS-84 经度 |
| `accuracy_m` | `float` | `CURRENT` | 水平定位精度（米） |
| `speed_mps` | `float \| None` | `CURRENT` | 地面速度（米/秒） |
| `heading_deg` | `float \| None` | `CURRENT` | 真北航向角 `[0, 360)` |
| `timestamp` | `datetime` (UTC ISO-8601) | `CURRENT` | 终端采样时间戳 |
| `received_at` | `datetime` (UTC ISO-8601) | `CURRENT` | FastAPI 服务端接收时间戳 |
| `source_type` | `Literal["ios_http", "usb_serial", "sim"]` | `PROPOSED` | 区分物理定位源类型（可选扩展，不破坏旧上报端） |

### 2.2 在线快照 `LatestGpsStatusResponse`

| 字段 | 类型 | 状态 | 说明 |
| --- | --- | --- | --- |
| `active` | `bool` | `CURRENT` | 10 秒心跳窗内是否在线 |
| `age_ms` | `int \| None` | `CURRENT` | 距最近一次有效定位的毫秒数 |
| `fix` | `LiveGpsFix \| None` | `CURRENT` | 最近一条接受的 WGS-84 定位 |

---

## 3. Destination Contract（目的地契约）

当前高德页仅在前端内存保存临时 POI 对象；原生架构将其规范化为统一的 `Destination` 模型（内部坐标固定 WGS-84）。

| 字段 | 类型 | 状态 | 说明 |
| --- | --- | --- | --- |
| `destination_id` | `str` | `PROPOSED` | 服务商返回的稳定 ID 或规范化唯一标识 |
| `name` | `str` | `PROPOSED` | 目的地展示名称（如 `"百津汤包"`） |
| `location` | `GeoPoint` | `PROPOSED` | 目的地 WGS-84 坐标 |
| `provider` | `str` | `PROPOSED` | 来源服务商标识（如 `"amap_web"`, `"ors"`, `"manual"`） |
| `aliases` | `list[str]` | `PROPOSED` | 供 Vision 模糊匹配使用的别名/简称列表 |
| `address` | `str \| None` | `PROPOSED` | 结构化地址文本（用于搜索列表展示） |
| `category` | `str \| None` | `OPEN` | POI 分类标签（是否用于视觉过滤待定） |

```json
{
  "destination_id": "poi-baijin-001",
  "name": "百津汤包",
  "location": { "lat": 22.3741, "lon": 113.5792 },
  "provider": "manual",
  "aliases": ["百津"],
  "address": "示例路 18 号"
}
```

---

## 4. Route Contract（路线契约）

当前路线模型仅存在于前端 TypeScript（`frontend/src/amap-route-matcher.ts` 中的 `IndexedAmapRoute`，使用 GCJ-02）。原生层将其升级为坐标系显式声明的 `Route` 契约：

| 字段 | 类型 | 状态 | 说明 |
| --- | --- | --- | --- |
| `route_id` | `str` | `PROPOSED` | 算路生成的唯一 ID（用于关联日志与防串台） |
| `provider` | `str` | `PROPOSED` | 算路服务商标识 |
| `coord_system` | `Literal["WGS-84"]` | `PROPOSED` | 核心层统一为 `"WGS-84"`；外部 GCJ-02 必须在 `Routing Provider` 边界完成转换 |
| `geometry` | `list[GeoPoint]` | `PROPOSED` | 有序路线折线顶点列表（显式 `{lat, lon}` 对象，禁止裸数组） |
| `steps` | `list[RouteStep]` | `PROPOSED` | 逐路段转向步骤列表 |
| `total_distance_m` | `float` | `PROPOSED` | 总路线距离（米） |
| `total_duration_s` | `float` | `PROPOSED` | 预计总耗时（秒） |
| `created_at` | `datetime` (UTC) | `PROPOSED` | 路线生成时间（用于弱网缓存过期判定） |
| `traffic_segments` | `list[TrafficSegment] \| None` | `OPEN` | 实时路况分段着色（Phase 2 暂不强制） |

### `RouteStep` 子结构

| 字段 | 类型 | 状态 | 说明 |
| --- | --- | --- | --- |
| `index` | `int` | `PROPOSED` | 步骤序号（从 0 开始） |
| `instruction` | `str` | `PROPOSED` | 转向文字指引 |
| `road_name` | `str \| None` | `PROPOSED` | 路段名称 |
| `maneuver_type` | `str \| None` | `PROPOSED` | 标准化转向语义（`straight`/`left`/`right`/`uturn`/`arrive` 等） |
| `start_distance_m` | `float` | `PROPOSED` | 步骤起点距路线起点的累计距离（米） |
| `end_distance_m` | `float` | `PROPOSED` | 步骤终点距路线起点的累计距离（米） |
| `duration_s` | `float \| None` | `PROPOSED` | 本路段预计耗时（秒） |

---

## 5. Vision Target Contract（视觉目标契约）

基于 `backend/app/vision/models.py` 中的 `TargetPoi`，增加代际隔离字段以解决导航切换目的地时的异步事件竞态。

| 字段 | 类型 | 状态 | 说明 |
| --- | --- | --- | --- |
| `poi_id` | `str` | `CURRENT` | 目标 POI 唯一 ID |
| `name` | `str` | `CURRENT` | 确认的目标店铺/地标名称 |
| `aliases` | `list[str]` | `CURRENT` | 模糊匹配别名列表 |
| `location` | `GeoPoint \| None` | `CURRENT` | 可选目标 WGS-84 坐标 |
| `generation` | `int` (`>= 1`) | `PROPOSED` | 单调递增目标代际号；每次导航确认/切换目标 +1，UI 仅接受匹配当前 `generation` 的视觉事件 |

---

## 6. Vision Event Contract（视觉事件契约）

基于 `backend/app/vision/models.py` 中的 `VisionFrameEvent`（PR #5 基线）。

### 6.1 现有字段与 PR #5 语义说明

> **关键现状记录（PR #5）**：在当前 `backend/app/vision/stream_runner.py` 中，当实机视频流发生读帧失败并触发断流通知时，系统会发送一条 `state="lost"` 且 `frame_available=False` 的 `VisionFrameEvent`，其 `frame_index` **复用了下一个未消费帧的编号**。当重连恢复后，恢复后的第一帧正常事件也会使用相同的 `frame_index`。因此，下游消费端**不能**仅凭 `frame_index` 做唯一去重或严格单调排序！

| 字段 | 类型 | 状态 | 说明 |
| --- | --- | --- | --- |
| `frame_index` | `int` (`>= 0`) | `CURRENT` | 帧序号（注意：`frame_available=False` 时可能与恢复首帧共用） |
| `timestamp_ms` | `int` (`>= 0`) | `CURRENT` | 相对启动单调时钟的毫秒时间戳 |
| `state` | `Literal["idle", "searching", "locked", "lost"]` | `CURRENT` | 视觉跟踪状态机状态 |
| `target_poi_id` | `str \| None` | `CURRENT` | 当前锁定的目标 ID |
| `target_name` | `str \| None` | `CURRENT` | 当前锁定的目标名称 |
| `bbox` | `NormalizedBBox \| None` | `CURRENT` | 归一化边界框 `{x1, y1, x2, y2}`，`[0.0, 1.0]` |
| `matched_text` | `str \| None` | `CURRENT` | OCR 命中的原始文本 |
| `match_score` | `float` (`[0.0, 1.0]`) | `CURRENT` | 模糊匹配得分 |
| `is_extrapolated` | `bool` | `CURRENT` | 是否为非 OCR 帧外推结果 |
| `ocr_ran` | `bool` | `CURRENT` | 本帧是否实际执行了 OCR |
| `frame_available` | `bool` | `CURRENT` | `False` 表示实时流读帧中断通知（触发 UI 清框） |
| `stream_session_id` | `UUID` | `PROPOSED` | 标识单次采集/重连会话，重连成功后轮换新 ID（**当前尚未实现**） |
| `event_seq` | `int` (`>= 0`) | `PROPOSED` | 全局严格单调递增事件序号，彻底消除断流通知与恢复首帧的排序歧义（**当前尚未实现**） |
| `target_generation` | `int \| None` | `PROPOSED` | 回传对应的 `Vision Target.generation`，供 Coordinator 丢弃过期目标的迟到事件（**当前尚未实现**） |

---

## 7. Video Frame Contract（视频帧契约）

用于 Single-Owner Camera Capture 向 Qt `QVideoSink` 和 OCR Worker 分发帧的内部元数据契约（全部为 `PROPOSED` / `OPEN`）：

| 字段 | 类型 | 状态 | 说明 |
| --- | --- | --- | --- |
| `frame_id` | `int` (`>= 0`) | `PROPOSED` | 单次采集会话内单调递增帧 ID |
| `stream_session_id` | `UUID` | `PROPOSED` | 采集会话 ID（断流重连时更新） |
| `captured_at_ms` | `int` | `PROPOSED` | 采集完成时的单调时钟毫秒数（用于端到端延迟监控） |
| `width` | `int` | `PROPOSED` | 旋转校正后的帧宽（像素） |
| `height` | `int` | `PROPOSED` | 旋转校正后的帧高（像素） |
| `rotation_deg` | `Literal[0, 90, 180, 270]` | `PROPOSED` | 已应用的顺时针旋转角度 |
| `pixel_format` | `Literal["BGR24", "RGB24", "NV12", "YUV420P"]` | `OPEN` | 共享缓冲区像素格式（Phase 4 结合硬件解码器确定） |
| `lifecycle_policy` | `Literal["drop_oldest_bounded_1"]` | `PROPOSED` | OCR 消费队列满时丢弃最旧未处理帧，绝不反压阻塞预览线程 |

---

## 8. Navigation–Vision Coordinator Contract（导航–视觉协调契约）

定义 Phase 6 中导航状态机与视觉识别子系统的联动协议（全部为 `PROPOSED` / `OPEN`）：

### 8.1 输入事件（Coordinator 消费）

| 事件 | 负载关键字段 | 状态 | 触发条件与处理语义 |
| --- | --- | --- | --- |
| `DestinationConfirmed` | `destination: Destination` | `PROPOSED` | 用户确认目的地；分配新 `target_generation += 1`，尚未进入激活距离前 Vision 保持 `IDLE` |
| `NavigationStarted` | `route: Route`, `destination: Destination` | `PROPOSED` | 开始实时或 Demo 导航；Coordinator 开始监控剩余距离 |
| `NavigationProgressUpdated` | `remaining_distance_m: float`, `gps_online: bool`, `arrived: bool` | `PROPOSED` | 每次有效位置推进触发；用于评估距离触发门限（含迟滞防抖） |
| `NavigationCancelled` | `reason: str` | `PROPOSED` | 取消导航；递增 `target_generation`，下发 `ClearVisionTarget`，立即清空 AR 框 |
| `VisionEventReceived` | `event: VisionFrameEvent` | `PROPOSED` | 校验 `target_generation`（匹配则更新 AR 状态，不匹配则丢弃）；若 `frame_available=False` 强制清框 |

### 8.2 距离触发与防抖策略（`PROPOSED` / `OPEN`）

- **进入激活区（Enter Threshold）**：当 `gps_online == True` 且 `remaining_distance_m <= activation_enter_m`（拟默认 `150.0 m`，`OPEN` 可配置）时，Coordinator 向 `Vision Controller` 下发 `StartVisionTarget(target, generation)`。
- **退出激活区（Exit Hysteresis）**：当偏航重算或驶离导致 `remaining_distance_m >= activation_exit_m`（拟默认 `220.0 m`，`OPEN` 可配置）时，暂停视觉目标以节省算力并避免误锁。
- **目标切换隔离**：切换到新目的地时，先同步递增 `generation` 并立即清空当前 AR 覆盖层，再下发新目标；任何携带旧 `generation` 的异步 OCR 事件均被静默丢弃。
- **断流清框与丢失处理**：收到 `frame_available=False` 或 `state="lost"` 时，UI 在下一渲染周期内立即隐藏 bbox 框并显示「视频流中断/重新搜寻中」状态提示，绝不残留陈旧绿框。

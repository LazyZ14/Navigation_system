# ADR-002 — Native Map Renderer Selection

- **Decision Status**：`OPEN — BLOCKED BY MAP FEASIBILITY GATE`（待验证，尚未最终定型）
- **Date / Verification Date**：2026-12-01
- **Baseline**：`origin/main` @ `d422fac83c6ca093a784e084ac26d3255e6c894f`

---

## Context

原生应用必须实现无浏览器、无 `Qt WebEngine` 的原生地图渲染，支持平移、缩放、旋转、车载视角跟随、自定义路线折线与车标展示。候选方案为：
- **方案 A**：Qt Location + OSM Plugin（`osm`）
- **方案 B**：MapLibre Native for Qt（`maplibre-native-qt` / `QMapLibreLocation`）

同时注意：MapLibre Native for Qt 属于原生 C++/Qt 矢量渲染引擎，与本仓库已退役的 Web MapLibre GL JS + 本地 OSRM 离线栈本质不同，本决策**不重新引入**已退役的本地 OSRM 或 Web MapLibre。

## Decision（暂定策略与强制门禁）

**现阶段不提前冻结最终地图引擎**，而是：

1. 在 Layer 3 定义引擎无关的 `NativeMapAdapter` 接口（接收中心点、缩放、航向、倾角、路线折线与车标位姿）。
2. 在 Phase 2 启动前必须通过 **Map Feasibility Gate**（详见 `07-acceptance-and-cutover.md`）：
   - **优先验证方案 B（MapLibre Native for Qt）**：因其支持 60 FPS GPU 矢量瓦片、平滑 3D 车载倾角、日夜自定义样式与离线缓存；需实测 Ubuntu 源码编译与 PySide6 Qt 6 ABI 兼容性，以及强制 OpenGL RHI 与 `VideoOutput` 同屏运行的稳定性。
   - **以方案 A（Qt Location + OSM Plugin）作为低门槛兜底备选**：PySide6 开箱即用无需 C++ 编译，但栅格瓦片在 3D 倾角下畸变严重，且**并非无需地图数据服务**——必须配置合规商业/自托管瓦片源（`osm.mapping.host`），不得将 OSMF 公共测试瓦片服务器用于持续/生产流量。
3. Gate 通过后，本 ADR 状态更新为 `Accepted` 并锁定主引擎、Qt 精确版本与合规瓦片数据源。

## Evidence

- **Version**：Qt 6.5+ `QtLocation` / `PySide6.QtLocation`；`maplibre-native-qt` v3.x（Core: BSD-2-Clause，QMapLibreLocation: LGPLv3 / GPLv2 / GPLv3）。
- **Source URL**：
  - <https://doc.qt.io/qt-6/location-plugin-osm.html>
  - <https://operations.osmfoundation.org/policies/tiles/>
  - <https://github.com/maplibre/maplibre-native-qt>
  - <https://maplibre.org/maplibre-native/qt/>
- **Verification Date**：2026-12-01

## Trade-offs

- **方案 B**：车载视觉与性能上限高，但承担 C++ 编译、Qt ABI 严格锁定与 OpenGL RHI 限制的维护成本。
- **方案 A**：零 C++ 构建成本、快速落地，但栅格样式受限、无原生 3D 矢量倾斜体验。

## Open Questions

- `OPEN`：Ubuntu 目标机上 `maplibre-native-qt` 与 PySide6 的 ABI 实测结果及 OpenGL RHI 与硬件视频解码的兼容性。
- `OPEN`：目标运行区域（中国境内/境外）的合规底图瓦片提供商、审图号与坐标体系（WGS-84 vs. GCJ-02）对齐方案。

# ADR-003 — Routing & POI Provider Boundary

- **Decision Status**：`PROPOSED`（架构边界冻结；具体商业/合规图商组合 `OPEN`，由 Map Feasibility Gate 确认）
- **Date / Verification Date**：2026-12-01
- **Baseline**：`origin/main` @ `d422fac83c6ca093a784e084ac26d3255e6c894f`

---

## Context

原 Web 前端通过高德 JS API v2.0 耦合了地图渲染、POI 搜索与驾车算路。迁移至原生 Qt 后，不能将「存在 HTTP 算路 API」等同于「具备完整原生导航 SDK」，更不能假设高德 Web 服务 API 返回的路线可以无条件叠加到 OSM/MapLibre 等第三方底图上。

## Decision

1. **严格拆解导航职责**：将外部在线数据查询封装在 Layer 3 的 `PoiSearchProvider` 与 `RoutingProvider` 适配层中；逐路段导航状态机、路线投影吸附（`RouteMatcher`）、静止防抖与偏航节流重算（`ReroutingController`）全部收归 Layer 2 纯 Python 确定性核心模块。
2. **WGS-84 内部契约边界**：`PoiSearchProvider` 与 `RoutingProvider` 对外暴露的 `Destination` 和 `Route` 模型固定采用 **WGS-84** 显式 `lat`/`lon` 字段；若底层服务商使用 `GCJ-02`（如高德/腾讯），必须在适配器边界完成坐标转换，严禁将外部坐标系泄露到核心层或 FastAPI GPS 总线。
3. **合规红线**：
   - 禁止在未取得明确书面/商务授权的情况下，将高德 Web 服务 API（如 `v5/direction/driving`）返回的路线或 POI 渲染在第三方非高德底图上。
   - 所有服务商 Key/凭证仅通过未跟踪环境变量注入，严禁硬编码或提交 Git。
   - **不重新引入**已退役的本地 OSRM 离线算路服务。

## Evidence

- **Version**：Amap Web Service API v5（Direction 2.0 / Place Search 2.0）。
- **Source URL**：
  - <https://lbs.amap.com/api/webservice/guide/api-advanced/newroute>
  - <https://lbs.amap.com/pages/terms/>
- **Verification Date**：2026-12-01

## Trade-offs

- **优势**：通过 `Provider` 抽象隔离图商变更，核心导航与匹配算法可 100% 脱离网络和收费 API 进行确定性单元测试（覆盖正常推进、无可达路线、路外/低精度噪点、偏航节流重算四类场景）。
- **代价**：需要自行维护原生 `RouteMatcher` 与 `ReroutingController`，且缺乏前装商业导航 SDK 的车道级引导/路口放大图等高阶能力。

## Open Questions

- `OPEN`：Map Feasibility Gate 需最终敲定「合法底图 + 合法算路/POI」的同源授权组合（例如：高德商业/原生授权方案 vs. 境外/实验区同源矢量+托管算路方案），以及对应的 QPS 配额与费用预算。
- `OPEN`：何时正式提交独立治理 PR 更新 `AGENTS.md` 中的「当前仅维护高德导航栈」条款（建议在 Map Feasibility Gate 通过且 Phase 1 启动前确认，Cutover 后彻底清理）。

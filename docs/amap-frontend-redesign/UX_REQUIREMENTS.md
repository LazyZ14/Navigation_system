# Amap Frontend UX Requirements

Status: Approved conversation decisions UI-01–UI-59. The examples below are illustrative; they do not freeze CSS or backend APIs.

## 1. Product boundary and search entry (UI-01–UI-07)

- **UI-01** Retain Amap **Web/JS API v2**, not native Qt/QML or an offline OSM/OSRM renderer.
- **UI-02** Remove the "高德导航" brand label from the top of the left control card.
- **UI-03** The browser document title should not include "高德导航"; replacement wording is TBD.
- **UI-04** Retain real-time navigation and manual Demo as two top-level functions/tabs before navigation.
- **UI-05** Rename the primary real-navigation action to **开始导航** (not "调用高德导航").
- **UI-06** Text and voice destination entry are two **switchable input modes**, not two independent action buttons.
- **UI-07** Remove recommended-place/category shortcut buttons under both modes.

## 2. Real-time navigation shell and drawer (UI-08–UI-16, UI-37–UI-39, UI-55–UI-59)

- **UI-08** Only after successful route confirmation and Start does the real-time page switch to a side-by-side view.
- **UI-09** Left = interactive Amap map; right = actual camera video and Vision overlays.
- **UI-10** Left control card is collapsible and expandable.
- **UI-11** End navigation restores a single full-page map with expanded search card; close video and clear stale bbox.
- **UI-12** Card slides off the left edge, leaving a small re-open handle. Essential guidance must remain independently visible.
- **UI-13** Draggable split, initially map **40%** / video **60%**; precise bounds are not finalized (25–70% map was merely discussed).
- **UI-14** Starting real-time navigation automatically collapses the left card; ending expands it again.
- **UI-15** If video/camera is missing, keep split layout and show right-pane camera status; independent navigation continues. If OCR fails with camera online, video/HUD stay and bbox clears. Recover automatically where possible.
- **UI-16** Use `object-fit: contain`; no video cropping. Bbox mapping excludes letterbox/pillarbox margins.
- **UI-37** Save the user-adjusted split ratio persistently and offer a distinct **restore default 40/60** action; validate against available space.
- **UI-38** Map **route overview** and **recenter** controls remain visible; 2D/3D and zoom are in a More menu.
- **UI-39** Video can temporarily fill the application view; map hidden visually, navigation continues; upon exit restore saved split ratio. Do not restart capture/OCR just for expansion.
- **UI-55** Split handle visibly indicates drag and works with mouse and touch; default-reset is a separate function.
- **UI-56** Open left card as a fixed-width **overlay** on map; it must not resize, pan or otherwise re-anchor the underlying map.
- **UI-57** Collapse via card control or tapping/clicking blank map; drag and pinch must not inadvertently dismiss. Card controls and confirmation dialog must not trigger dismiss.
- **UI-58** Left card has a **fixed width** during normal supported layouts, regardless of split/window ratio. A suggested 320px value is **not approved**; handle too-narrow viewports without inaccessible controls.
- **UI-59** Card has fixed top header and bottom primary action area; middle section independently vertically scrolls.

## 3. Navigation map camera model (UI-23, UI-32–UI-36, UI-48)

- **UI-23** Default follow vehicle. User dragging/zooming leaves auto-follow; only explicit recenter restores. GPS/navigation keeps running while browsing.
- **UI-32** On follow: **heading up**, smooth map rotation. Filter low-speed/stopped heading noise. Freeze last credible orientation when GPS invalid.
- **UI-33** Auto-zoom considers speed plus next maneuver; zoom in approaching junction and ease back after passing it. User exploration disables auto-zoom. Maneuver readability takes priority over speed rule.
- **UI-34** In normal follow view, anchor the vehicle horizontally centered and vertically **65–70%** down the map viewport, independent of browser window size. Overlay drawer does not alter this anchor.
- **UI-35** Real navigation defaults to inclined **3D perspective** (Amap pitch), manually switchable to 2D; the current 2D/3D choice survives recenter, resets to default 3D on the next new navigation. This is map pitch, not a requirement for detailed 3D city models.
- **UI-36** Route Overview fits the entire remaining route and pauses camera follow/rotation/auto-zoom; recenter returns to the previously selected navigation perspective and auto-follow.
- **UI-48** Both real and Demo maps show a compact fixed top-turn instruction bar (direction, distance and road name if provided), independent of drawer. Real video retains its separate HUD; both read the same navigation data.

## 4. POI and route lifecycle (UI-19–UI-22, UI-30–UI-31, UI-47, UI-49)

- **UI-19** Expanded card before navigation = destination search; during navigation = **control card** with destination, remaining distance, ETA, Change destination, and End navigation. It normally auto-collapses on start.
- **UI-20** Change destination must be staged: keep old navigation/video/target active while new POI and route are searched/planned; cancel retains old route; **commit** only after new route confirmed; clear old bbox and update Vision target atomically on success.
- **UI-21** Selecting a destination automatically plans and previews route on **single map**. Enter split only after clicking **开始导航** and meeting preconditions. A planning failure cannot start navigation.
- **UI-22** Show recommended route by default. If other returned routes exist, offer expandable alternatives; selecting one highlights it on map. The final Start action uses the chosen route.
- **UI-30** Once the navigation engine confirms arrival near destination, display arrival notice but **retain navigation and video** until user decides to end. Vision lock is not a prerequisite to end.
- **UI-31** Explicit End requires a second confirmation. Cancel / Escape returns to navigation without stopping it; confirm stops navigation/OCR, clears bbox, closes video and returns to single-map search.
- **UI-47** Backend/navigation policy confirms deviation; automatically replan and show unobtrusive progress indicator. Success updates route and HUD; failure offers retry while making stale-route validity clear. Preserve camera and target if destination unchanged; prevent duplicate replans and retain existing throttling/cooldown.
- **UI-49** A **new real-time navigation session** requires a fresh acceptable GPS fix and valid planned route. Otherwise Start disabled with a reason. A GPS failure **after** starting follows UI-29 instead of ending navigation.

## 5. Camera, Vision and video HUD (UI-17–UI-18, UI-24–UI-28, UI-40)

- **UI-17** Real-time right video overlays target POI bbox/name and minimal nav HUD: maneuver/distance to next maneuver, destination remaining information. Navigation HUD persists even if OCR unavailable.
- **UI-18** HUD is **fixed** at video top-left (maneuver) and bottom-left (destination/remaining info); **do not implement intelligent bbox avoidance**. Position within video-pane overlay, not the black-bar-excluded bbox coordinate system.
- **UI-24** On *real* POI route preview, prewarm camera acquisition in background without showing video; on navigation start show video and enable OCR as needed. While staging a destination replacement, keep existing capture; on end release/stop capture. Demo never prewarms.
- **UI-25** OCR defaults to distance-triggered AUTO, with manual ON and OFF overrides. OFF prevents GPS from re-enabling; end resets OCR control to AUTO. On confirmed target change, clear old bbox and bind new target. GPS-invalid AUTO must not trigger from stale positions. Distance thresholds/hysteresis TBD.
- **UI-26** Compact OCR mode control in video top-right, modes AUTO / ON / OFF; OFF clears bbox immediately.
- **UI-27** Only `locked` Vision states show stable **green bbox** and name; searching/candidate/lost or frame unavailable show **no bbox**. Reject late/out-of-session locks.
- **UI-28** On first lock of a navigation target, show a **brief text-only** success notice, then retain only bbox/name; suppress duplicate notices for transient loss/relock on the same target. New confirmed target resets notice. No sound. Duration not frozen.
- **UI-40** Navigation always shows compact GPS, Camera and OCR status indicators; status must be communicated by icons/text as well as color. Position TBD, without blocking HUD, OCR control or map controls.

## 6. Failure, recovery, voice (UI-29, UI-41–UI-42, UI-50–UI-54)

- **UI-29** When GPS becomes invalid in an active session, freeze last credible vehicle pose/heading, suspend positional progress/turn distances, label stale HUD, **keep split/video**, and resume only after validated recovery. Manual OCR ON can remain active while target unchanged; AUTO does not start based on stale GPS.
- **UI-41** Navigation speech starts **OFF** for first-time users; a manual enable/disable control belongs in expanded navigation card. Voice input for POI search is a separate UI concern (UI-06).
- **UI-42** Persist user's last voice on/off preference across sessions and browser reloads. Default OFF only when no saved preference exists.
- **UI-50** GPS quality has **normal / low accuracy / unavailable** levels. Low accuracy clearly warns and guards unreliable progress, maneuver and deviation updates; unavailable follows UI-29. Exact thresholds TBD.
- **UI-51** Back-end connection failure keeps current layout, suspends use of stale states, auto-retries with backoff and offers a manual Retry. On reconnect, verify and re-sync authoritative session/position/route; distinguish transport faults from GPS faults; camera may remain if independent.
- **UI-52** On browser refresh, discover authoritative valid navigation session; restore real split/video/HUD or Demo single-map/playback as appropriate. With no active session show search mode. Recover streaming/Vision safely without duplicate capture instances. **Requires new backend state architecture; not currently available.**
- **UI-53** Initial page / refresh shows a map skeleton and recovery status until navigation session is checked, then transitions once into the correct layout. Camera load can proceed after choosing real split; camera delay must not block layout restore.
- **UI-54** Amap SDK/map init failure shows map-specific fault, automated throttled retry plus manual Retry. Keep remaining independent modules alive; do not infinitely hammer invalid credentials or duplicate map instances.

## 7. Demo only (UI-43–UI-46)

- **UI-43** Demo navigation uses **only full-width map**, with synthetic GPS and map instructions; **no right camera, OCR or AR split**, and POI preview in Demo does not prewarm camera.
- **UI-44** Real/Demo switching is permitted before navigating, **not during** either live or Demo navigation. Finish with UI-31 confirmation first. Do not mix input streams.
- **UI-45** Demo playback supports Start, Pause, Resume, Restart, and End, no rate adjustment or scrubbing required. Pause stops simulated position progression, not user map interaction. Arrival notice follows UI-30.
- **UI-46** Minimal visible playback bar at bottom of Demo map with pause/resume/restart and state; other details/End in left control card; map actions remain as UI-38.

## 8. Complete decision ledger (one-to-one numbering)

| IDs | Approved outcome |
| --- | --- |
| 01–07 | Amap Web; remove brand label; rename title/action; retain modes; toggle text/voice; remove shortcut POIs |
| 08–16 | Post-confirmation split; map/video; collapsible drawer; restore on end; 40/60 drag; camera-independent fault; contain |
| 17–18 | Video HUD and bbox; fixed top-left/bottom-left HUD, no bbox avoidance |
| 19–22 | Navigation control drawer; staged destination change; automatic route preview; collapsible alternate routes |
| 23 | Follow until user moves map; explicit recenter |
| 24–28 | Camera preview prewarm; OCR AUTO/ON/OFF; top-right control; locked-only green bbox; one textual first lock |
| 29–31 | GPS invalid freeze; arrival prompt no auto-exit; end confirmation |
| 32–36 | Heading-up smooth rotation; speed+turn zoom; low vehicle anchor; default 3D with 2D toggle; route overview |
| 37–40 | Saved split; hybrid map controls; video fullscreen; three system status indicators |
| 41–42 | Voice default OFF, manual toggle, saved preference |
| 43–46 | Demo map-only; modes locked during session; basic playback; bottom bar |
| 47–50 | Auto reroute with status; top map turn bar; fresh GPS+valid route before start; three-tier GPS accuracy |
| 51–54 | Backend reconnect; backend-authoritative refresh recovery; initial skeleton; map recovery |
| 55–59 | Touch/mouse splitter handle; fixed-width overlay drawer; outside click dismiss excluding gestures; fixed header/footer with scroll middle |

## 9. Explicitly unresolved

1. **UI-60** candidate: POI search list/map markers linked — **no user approval**; avoid prescriptive implementation in this docs phase.
2. Exact theme/CSS, component geometry, fixed card px width, motion specs, error-display placement, voice provider, video protocol, GPS/vision thresholds, route overview camera pitch.
3. Whether "voice on" persists across devices: current choice only requires local persistence.
4. Demo data model/origin: existing Demo can use manual/geolocation/test points; do not invent a new synthetic backend contract without review.

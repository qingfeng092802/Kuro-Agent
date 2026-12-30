# REHEARSAL — KuroHeroStage（Hero 空态微缩产品照）

## Gold
`examples/ai-chat`（Stageshow gold）：问题键入 → 发送 → Thinking → 结论逐词流入 → sources。
布局语法（pinned top/sides + 底部出血、线程底部锚定、Field 收尾）与节拍结构（type → send → thinking → stream）全部继承。

## 相对 gold 的改动
1. **产品**：Assistant → Kuro（`Window title="Kuro · Agent"`，Field placeholder 用 Kuro 真实文案）。
2. **故事**：thinking 之后插入 **三个工具行**（LS / READ / GREP，真实文件名）——Kuro 的招牌内容。
   每行 `Collapse reveal="drop"` 落下、kit `Check` pending→on 打勾，行与行 420/260ms。
3. **收尾**：sources 换成 **任务完成胶囊**（真实统计 16.7s · 5 轮 · 12,827 ↓142，来自 SCNet 真实运行），
   success tone，最后落定 = payoff。
4. **tokens**：accent #2563EB（kuro-azure）、success #059669（state-success）、用户气泡 accent 12% 底。
5. **两档**：wide 640×440（窗 528×460，底部出血 48px）；compact 358×330（左 gutter 28、右侧与底部出血、
   **历史轮不渲染、工具行只演 2 个**——小格式裁更狠，当前任务完整）。
6. **hero 侧嵌入**（ChatPanel.tsx）：文案列右对齐朝向舞台（stage beside copy 规范构图），
   composer 保持在流中（FLIP 下沉不变）。

## film 记录
- `--gate`（wide 1440 + compact 390）两档均 `rehearsal passed`。
- 已修复的 never-intentional：lopsided（胶囊 fit-content）、half-pixel glyph（工具图标 14px + 行高 26px）、
  hard edge（线程顶部 28px 淡出遮罩）、framing 8px 滑边（窗 460 加深出血）、compact 窄于高（几何重构）、
  near-tangent（compact body 底 padding 48）。
- **保留的 watch 级**：`jump [type]`（CJK 整字键入固有）、`appears, then moves`（kit Check pending→on 时序，
  watch 级不影响 gate）。

## kit 偏差（vendored 补丁，附注释）
`kit/stage.tsx` 三处 `document.hidden` 门改为以 IntersectionObserver 的 `onScreen` 为唯一离屏依据：
部分 webview（IAB 后台页）恒报 `document.hidden=true`，会把嵌入 Hero 的动画永久冻结。
真隐藏文档由 rAF 自动暂停兜底；恢复可见时 IO 重新上报，行为等价。

## 未检查 / 已知边界
- 未在真实浏览器（非 IAB）人工目验动效；reduced-motion 只验证了 kit 声明（poster 兜底）。
- `film: inconclusive`（采样 gap）为宿主环境负载所致，contact sheet 已逐帧目验。
- Hero 一次播放结束定格在完成拍；重播需重载页面（Stage 无 replay 句柄，kit 约定 keyed replay）。

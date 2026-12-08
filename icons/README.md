# Icons · 状态体系

两种资产，两种维护方式；一份**状态词表**，三个界面共用。

## 状态词表（唯一事实源：`src/core.js` 的 `smartIconState` / `iconStateFor`）

五个状态。工具栏靠**剪影 + 颜色**双编码（灰度/色盲可辨），弹窗各处用同一套含义：

| 状态 | 含义 | 工具栏图标（剪影） | 颜色 | 弹窗头部胶囊 | 智能分流摘要 |
| --- | --- | --- | --- | --- | --- |
| **proxy 走代理** | 网页交给代理服务器 | 实心圆 ● | 玫瑰 `#B5457A` | 模式描述 + `state-good` | — |
| **direct 直连** | 浏览器直连 | 空心环 ○ | 青 `#1F6B5F` | 模式描述 + `state-good` | — |
| **forced 强制代理** | 命中代理黑名单 | 实心三角 ▲ | 琥珀 `#8F5713` | 模式描述 + `state-good` | — |
| **smart 智能试用中** | 智能策略在决定此页路线（`active`/`starting`） | **四角晨星 ✦** | 玫瑰（与 proxy 同族，形状区分） | 「智能分流中」`state-smart` | ● 绿「试用中」 |
| **unknown 未知** | 状态不明：`stopping`/`recovering`/`recovery-required`、被其他程序控管 | 虚线环 ◌ | 灰 `#7C6873` | 「状态未知」`state-warn`/`state-bad` | ● 琥珀「需检查设置」 |

生命周期映射（`smartIconState(status)`，工具栏、胶囊、面板共读，不允许各算各的）：

- `active`、`starting` → **smart**（试验在决定路线，普通路由不可信，所以不显示 proxy/direct）
- `stopping`、`recovering`、`recovery-required` → **unknown**（试验自身状态不确定）
- 其余（含 `off`）→ **null**：按普通规则显示 proxy/direct/forced/unknown

晨星 ✦ 是 alaxee-kit 的 V11 签名图形（「晨星的呼吸」）；工具栏上它是扁平剪影，弹窗里它出现在状态语义处。圆点（`ax-dot` 语义）只表示状态健康度，星形专指「智能」。

## `status/` — 生成物

`status/{proxy,direct,forced,smart,unknown}{16,32}.png` 是工具栏状态图标，由
`python3 scripts/toolbar-icons.py` 绘制，`python3 scripts/render-icons.py --check`
（`npm run check` 的一部分）校验结构与尺寸。**不要手改、不要用 kit 原图替换**：
kit 的渐变插画在 16px 糊成一团（实测 OKLab 距离 0.0097），工具栏要的是剪影。

所有图标带白描边：没有一个品牌色能同时在明/暗工具栏上到 3:1，白轮廓才是把
形状从背景里分离出来的东西。`tests/icons.test.js` 锁定剪影互异、描边存在。

## `icon{16,32,48,128}.png` — 取自 kit

扩展列表页与商店用的品牌图标，来自 `alaxee-kit/brand/icons/png/` 的
`icon-day-small-*` / `icon-day-128`，逐字节复制。它们**不是**生成物，也不要
生成：kit 原图是分层插画，几百行标准库光栅化画不像。kit 更新时手动替换并
与 `manifest.json` 对齐。`tests/brand.test.js` 校验 PNG 结构与命名尺寸一致。

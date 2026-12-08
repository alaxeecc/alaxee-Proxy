# 商店上传素材

从这里下载，逐个上传到 Partner Center。**不要放进扩展包里**——它们不是运行时文件。

| 文件 | 上传到 Partner Center 的哪一页 |
| --- | --- |
| `logo-300.png` | Store listings → Edit details → **Extension logo**（必填） |
| `tile-440x280.png` | 同一页 → **Small promotional tile**（选填） |
| `01-overview.png` | **旧版截图，暂勿上传**；需重新截取 v0.4.0 正常状态概览 |
| `02-rules.png` | 同一页 → **Screenshots**（v0.4.0 域名规则） |
| `03-sync.png` | 同一页 → **Screenshots**（v0.4.0 更多与同步） |

截图均为 1280×800。新版两张来自实际截图：规则图包含 bilibili 域名，同步图包含最后更新时间，请在公开上传前确认。概览图尚未更新。

`logo-300.png` 和 `tile-440x280.png` 由 `python3 scripts/store-assets.py` 从品牌套件生成，
截图由 `python3 scripts/store-shot.py` 套进合规画布。想重新生成就重跑这两条命令。

## 为什么不放进 store-assets/

`store-assets/` 在 `.gitignore` 里，是用来放**你自己新截的原图**的工作目录。
这个目录放的是**已经处理完成、可以直接上传**的成品，所以提交进仓库是为了让你能下载到。

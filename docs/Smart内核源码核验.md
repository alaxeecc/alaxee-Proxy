> 历史研究记录：后续产品工作仅处理浏览器到用户指定代理端点的路线，不集成、读取或控制任何代理程序。相关内核实验已移出持续集成，不属于扩展功能。

# Smart 内核源码核验：节点选择与控制接口

本次检查使用用户截图中的 `alpha-smart-6a80483` 对应源码提交 [`6a80483318c964efe400c92565038335c0c80e41`](https://github.com/vernesong/mihomo/commit/6a80483318c964efe400c92565038335c0c80e41)。这是源码分析，并非在用户设备或真实 Clash Party 上的运行验证；其他版本可能不同。

## 内核自身已有的自动选择

在该版本 [`adapter/outboundgroup/smart.go`](https://github.com/vernesong/mihomo/blob/6a80483318c964efe400c92565038335c0c80e41/adapter/outboundgroup/smart.go) 中，`selectProxies` 按目标和历史选择候选，`DialContext` 在建立连接阶段对候选分批尝试，`singleDialContext` 记录部分失败；连接质量处理也会更新特定目标的失败状态和缓存。固定节点不为空时，`selectProxies` 只返回这个节点。这意味着：

- Smart 组自身已经有一定的候选选择和连接级失败处理，不应把扩展的普通代理端点回退说成 Smart 自动切换。
- 这并不能证明某次故障一定切换成功，也不保证已建立连接中的网页请求可透明重试。只有实际流量匹配到该 Smart 组，才由该组处理；规则模式下仅凭组存在不能证明流量经过它。
- 对 Smart 组 `PUT` 指定节点会调用 `Set`，把该组固定到节点；它不是“让 Smart 针对每个目标自由选择”。未经用户要求，不应固定、取消固定或覆盖用户的选择。

## 接口与副作用

- [`GET /proxies`](https://github.com/vernesong/mihomo/blob/6a80483318c964efe400c92565038335c0c80e41/hub/route/proxies.go) 的 Smart 对象由 `MarshalJSON` 暴露 `fixed`。源码中空字符串代表未固定，非空表示固定节点；`now` 为 `Smart - Select` 时不表示实际连接正在使用哪个节点。仅从 `fixed` 和数量不能推断节点健康或当前请求路由。
- 同一版本 `MarshalJSON` 调用 `Now()`，若已固定的节点已不存在，`Now()` 会将内存中的 `selected` 清空。**因此即使 GET 也不能无条件承诺绝无内核状态变化。**
- [`GET /group/{name}/delay`](https://github.com/vernesong/mihomo/blob/6a80483318c964efe400c92565038335c0c80e41/hub/route/groups.go) 在执行组测速前会对非 Selector 的可选择组执行 `ForceSet("")` 并清除缓存的选定节点；不能当成纯读取或在后台静默调用。
- [`DELETE /proxies/{name}`](https://github.com/vernesong/mihomo/blob/6a80483318c964efe400c92565038335c0c80e41/hub/route/proxies.go) 也会取消固定选择，不能当成无副作用检测。

`src/smart-controller.js`只是在模拟响应上提取 Smart 组名、数量和 `fixed` 三态，不返回节点名，不发送选节点命令；缺失 `fixed` 时返回未知。新增测试用本机模拟 HTTP 服务验证超时、响应大小上限和不跟随重定向，**不是 Smart 内核或 Clash Party 联调**。控制端口是否启用、扩展访问路径、权限和密钥安全均未解决；127.0.0.1 也不能单独证明监听者身份。不要开启用户的控制端口或要求用户提供密钥。该模块没有被打包或连接到扩展界面。

## 普通 mihomo 的隔离控制接口实验

新增 `scripts/mihomo-controller-lab.mjs`，使用临时目录、仅监听 `127.0.0.1` 的临时控制端口和随机一次性密钥启动一个**独立普通 mihomo 进程**，关闭混合端口、DNS 和 TUN，不读取用户配置、节点、订阅或密钥。实验确认错误密钥被拒绝，普通 Selector 组不会被误判为 Smart，并在结束后停止进程、删除临时配置。控制模块在无可限流读取接口时拒绝响应，超大响应也不会无限等待取消操作。

在当前容器用临时取得的第三方 npm 包 `@pkgship/mihomo-linux-amd64@1.19.34`（自报 Mihomo Meta v1.19.34）运行通过；该二进制不随项目打包。**这是普通内核，不是用户使用的 Smart 内核或 Clash Party**，不能证明 Smart 接口、自动切换或用户设备环境可用，也不能证明控制器只监听本机时身份可信。实验没有变更用户的 Clash 设置或开启其控制端口。

自行提供可信普通 mihomo 可执行文件时，可运行 `ALAXEE_LAB_MIHOMO=/可执行文件路径 node --test tests/mihomo-controller-lab.test.js`；不提供时此项跳过。不要将真实控制端口或密钥传给该实验。

## Smart 自身的主动请求与隐私边界

继续核对同一提交，发现 Smart 的行为不只是被动观察连接，不能把它描述为“绝不发起额外请求”：

- [`recordConnectionStats`](https://github.com/vernesong/mihomo/blob/6a80483318c964efe400c92565038335c0c80e41/adapter/outboundgroup/smart.go) 会调用 `exitWatch.MaybeProbe`；满足其时间、并发和节点条件时，[`ExitProbe`](https://github.com/vernesong/mihomo/blob/6a80483318c964efe400c92565038335c0c80e41/adapter/adapter.go) 会通过节点访问内核内置的出口追踪服务。具体请求是否发生取决于运行时状态，并非每次连接都会发出。
- 对某些 HTTPS 连接，源码在响应较小或存在疑似问题时可能对目标主机的 `/robots.txt` 发起额外探测；目标出口确认也可能请求目标的 `/cdn-cgi/trace`。相关逻辑见 [`response.go`](https://github.com/vernesong/mihomo/blob/6a80483318c964efe400c92565038335c0c80e41/component/smart/response.go)、`smart.go` 的 `probeAfterClose` 和 `adapter.go` 的 `StatusProbe` / `TargetExitProbe`。它们使用代理节点，访问的是构造出的路径，**不是重放原请求或原 URL 参数**；但该版本使用 HTTP GET，不能保证任意站点对这些路径没有副作用或不会记日志。
- 扩展既无法从浏览器代理端口关闭这些内核行为，也不能保证请求一定进入 Smart 组；不同 Smart 版本的实现可能不同。上述是源码可达路径，不代表已经观察到用户机器发生了这些请求。

因此，扩展本身“不重放请求”的承诺不能延伸成“Clash Party / Smart 不发额外请求”的承诺。若要对 Smart 做真实故障实验，必须先在能强制限制出站的隔离环境中验证：仅凭临时配置、关闭 DNS/TUN 或使用虚构域名，不足以保证外部追踪请求不会发出。当前环境无法建立网络命名空间，未在真实 Smart 内核上运行此实验。

## 离线 Smart 内核实验（GitHub Actions）

CI 在仅含 loopback 的 Linux 网络命名空间内，下载并核验官方 Smart 发布资产的 SHA-256，使用临时配置和两个本机测试代理；不读取用户的 Clash Party 配置、订阅或密钥，也不接触真实网站。实验运行记录 [47574871081](https://github.com/alaxeecc/alaxee-Proxy/actions/runs/47574871081)：关闭首次使用的测试节点后，第一个新的合成 GET 请求通过另一测试节点返回。该实验只验证一个简化场景，不证明用户的流量实际经过 Smart 组、所有故障都能恢复、原请求能重试，也不代表扩展已实现 Smart 自动切换。

进一步的 [离线运行记录](https://github.com/alaxeecc/alaxee-Proxy/actions/runs/47577843517) 使用同一个临时 Smart 组、两个本机模拟节点和临时混合端口：关闭最初选中的节点后，新的 GET 使用了另一个节点；随后两个节点都关闭时，请求没有访问本机直连来源。另一次合成 POST 在测试节点接收后立即断开，节点记录到一次 POST。该例不证明任意 POST 在浏览器、Clash 或代理链中都不会重试；扩展本身仍未接线，不重放用户请求。实验网络仅含 loopback，节点和来源都是临时数据。

**版本边界：**上述 CI 使用的是该次运行时官方预发布资产，而不是用户截图中的 `alpha-smart-6a80483`。[运行 47578352296](https://github.com/alaxeecc/alaxee-Proxy/actions/runs/47578352296) 记录的资产为 `mihomo-linux-amd64-v1-alpha-smart-1348c4d.gz`，SHA-256 为 `990332e9e1b16e6c682b9ac1d169149f4663cb7a72c682e5b352e7dc1d94d3e0`。预发布资产会变化，每次 CI 都记录其文件名和校验值。不能把其他版本的测试结果直接当作 `6a80483` 的验证，也不能据此证明 Clash Party 对用户实际流量的配置。

### 与截图相同源码提交的隔离实验

[运行 47578898296](https://github.com/alaxeecc/alaxee-Proxy/actions/runs/47578898296) 将 `6a80483318c964efe400c92565038335c0c80e41` 的官方源码归档按固定 SHA-256 校验后，用 Go 1.26 在 CI 编译；随后仅在 loopback 网络命名空间中运行，不读取用户配置、订阅或凭据。该次合成实验得到与上面相同的三项结果：一个节点关闭后第一个新 GET 走了另一节点；两个节点关闭后没有访问本机直连来源；一个接收后断连的合成 POST 被测试节点收到一次。

这与截图中的版本号对应到相同源码提交，但**不是用户已安装的二进制或配置**。测试关闭 LightGBM 和数据收集，节点是本机 HTTP 模拟器，网络、Clash Party 规则、真实节点和网站均不同；不证明截图中的流量实际经过该组，不证明用户当前配置下会自动切换，也不证明有副作用请求在一般情况下不会重试。扩展没有接入控制或自动切换。

### LightGBM 和 Edge 联合隔离对照

[运行 47579929657](https://github.com/alaxeecc/alaxee-Proxy/actions/runs/47579929657) 使用与截图版本对应的固定源码提交，并下载官方公开测试 `Model.bin`，按 SHA-256 `23633022a815fb34e510befe1c176ba50af3ced48f08b172454f4cd6b8327788` 校验。只在仅有 loopback 的隔离网络里运行内核，临时组开启 LightGBM 和数据收集，确认模型实际载入；收集内容仅是合成流量，随临时目录删除。它不读取用户的模型、数据库、配置、节点或凭据。

同一隔离实验还启动临时 Edge 扩展，以**产品 PAC** 将虚构域名的代理请求交给该临时 Smart 混合端口；模拟节点返回专用标记，确认此合成请求通过了测试组的节点。关闭一个测试节点后新的合成 GET 使用了另一个；两个测试节点都关闭时没有访问本机直连来源。另一次合成 POST 在节点收到后断连，记录到一次，不代表其他请求或故障下不会重试。

这些结果缩小了实验与截图的差异，仍不等同用户安装的二进制、已使用的模型、真实网络或 Clash Party 规则；没有覆盖真实远程协议、代理上游卡慢、全部 HTTP/TLS 失败或任何真实网站。实验中的节点路由由临时配置的 `MATCH` 指定，不能证明用户当前规则会将目标流量交给 Smart 组，也不代表扩展已实现 Smart 控制、智能直连或自动恢复。

[运行 47580263178](https://github.com/alaxeecc/alaxee-Proxy/actions/runs/47580263178) 进一步在关闭其中一个模拟节点后，重新启动临时 Edge 扩展并发出新的合成请求；剩余节点的计数增加，已关闭节点没有收到请求。这证明此离线配置中的**新请求**能到达剩余测试节点，不是对断开的原请求进行透明恢复，也不代表用户当前浏览器或节点的表现。

上述固定源码与公开模型实验记录保留为历史结果；现已从 CI 移除，后续 CI 不声称覆盖任何代理内核版本。

[运行 47581985883](https://github.com/alaxeecc/alaxee-Proxy/actions/runs/47581985883) 补充了应用层故障对照：当剩余测试节点建立连接后返回合成 HTTP 502，混合端口将该 502 返回给请求方，测试直连来源没有收到请求。这是一个受控反例，不能把 Smart 的连接级节点切换当成对网站 HTTP 错误的自动修复。该次 POST 对照还在测试节点收到完整合成请求体后才主动断连，节点计数一次；它仍不能证明真实代理链中的所有有副作用请求均不会重试。

[运行 47582350404](https://github.com/alaxeecc/alaxee-Proxy/actions/runs/47582350404) 补充了 Edge HTTPS CONNECT：临时 Edge 的产品 PAC 将合成 HTTPS 请求交给固定源码编译的 Smart；本机模拟节点将 CONNECT 限制转发到固定本机 TLS 测试服务，节点 CONNECT 计数及来源计数均增加。节点关闭后的新 Edge 请求也做了该 HTTPS 对照。测试浏览器仅对公开测试证书的公钥设置例外，不修改系统或产品 TLS 设置；该证书不用于生产。它不验证公开网站证书、真实远程节点或所有 HTTPS 故障。

# 童装换退服务台

本地零售演示，使用合成小票、规格、价格、岗位和售后条款。台内可以按小票选定一件衣服，为同款规格换货或按实际单件实付退款，办理验收、结算和实物后处理。不连接支付或门店系统。

- Node.js 22.23.4，Rollup 3.29.5，Playwright Core 1.56.0。
- `npm start` 打开 http://127.0.0.1:4173。使用 `?mode=single` 对照整包入口。
- `npm test` 验证小票、权益、库存、验收、结算、恢复及 HTTP。
- `npm run build` 生成真实分包、等价整包与资源清单。
- `npm run acceptance` 使用真实 Chromium 完成换货全程，记录冷缓存、390 像素视口及 624 Kib/s 下行时的传输字节、布局偏移与时间。默认使用镜像中预装的 Chromium 1194，可通过 CHROMIUM_EXECUTABLE 指定同类浏览器。
- `npm run acceptance:gift` 用真实 Chromium 的多个独立会话核对赠礼代办：先撤回与先验收两条路径、赠礼人/受赠人/柜台各自可见信息、同件位唯一受理、验收后撤回被拒与实物保管不变，并断言默认入口冷开普通小票到件位可选的脚本传输累计不超过 15 KiB（当前约 13.1 KiB）。

档案默认写入 `var/counter.json`。通过 COUNTER_FILE 指定单独档案，每份档案由一个进程处理。模拟角色 MEI 办理申请和验收，QIN 办理结算和小票，XI 负责盘点和实物交接。

## 办理约定

同一小票行的实付款按件分摊到分，余分依小票件位顺序分配。附件和洗后问题可在购买日之后的第 30 天开始前办理，尺码不合为第 7 天开始前，日期以 UTC 计算。同一件位存在在途或办结的售后时不可重复受理。取消或不符但实物仍在柜台时，须先办完归还。取消和验收不符释放换货预留。

换货只在同款规格内办理，成功受理后预留 20 分钟。预留过期不取消售后，结算时只能使用实际可用库存。账面库存在换货结算后扣减，收到的旧衣不进入可售库存。盘点如低于仍有承诺的预留，柜台会报告冲突。申请、验收、结算及实物处理都保留正式结果。原凭证不随当前库存更新。

## 赠礼单件代办

赠礼人可在原小票页为**一个件位**生成可核代办（编号 `D1`、`D2`…），记录赠礼人、受赠者称呼与该件按小票分摊冻结的实际实付；同一小票的其他商品和整单付款不进入受赠投影。受赠人从顶部“受赠查询”或 `/?view=delegate&id=D1` 只看到获准商品、自己的受理/验收进度、时间线与交件后的办理结果；赠礼人仍在原小票页查看全部件位、历史与完整结算，并可追到逐笔凭证。

- 柜台在 `/?view=gift&id=D1` 核验代办与实物后，以岗位 MEI 调 `POST /api/case` 并带 `delegation`，售后单与代办互相挂钩；退款金额仍取该件冻结的 `paid`，结算仍归属原小票、原件位与原付款事实。
- 同一件位始终只保留一份有效受理：代办先受理时，本人再办该件返回 `unit-claimed`；本人先直接受理时，有效代办自动转为 `superseded`，代办通道再受理返回 `delegation-inactive`。同一件位同时只允许一份 `active` 代办。
- 赠礼人在实物验收前可撤回：代办尚未受理时直接 `revoked`；已受理但售后仍在 `review`（无保管签）时撤回会连带取消该售后并释放换货预留。实物一旦登记验收（生成保管签，含不符结论），撤回返回 `delegation-received`（409），代办与售后保持有效，已收衣服仍在柜台保管，件位不会被释放或重新占用。
- 赠礼人/受赠者是演示当事人角色，写入用 `actor:"GIVER"`；柜台受理、验收仍为 MEI，结算为 QIN，实物交接为 XI。所有写入仍提交 `request` 并按规范化对象幂等重放。

## HTTP

- GET /api/queue，支持 state 查询。GET /api/catalog 可查商品规格。
- GET /api/delegation 列全部代办（完整视图，含关联售后）；GET /api/delegation/D1 查单份代办，加 `?audience=recipient` 或改用 GET /api/delegate/D1 返回受赠人最小投影（仅获准单件、进度与结果）。
- POST /api/delegation 新建代办，需 actor（如 GIVER）、request、sale、unit（如 L1:1）、giver、recipient，note 可空；POST /api/delegation/D1/revoke 提交 expected、note。
- GET /api/sale/T-210 查小票（响应含 `delegations`），POST /api/sale 补录小票，需 id、store、sold 和 lines，每行含 id、variant、quantity、paid（分）。
- POST /api/case 新办，需 sale、unit（如 L1:1）、reason（attachment、wash 或 fit）、remedy（exchange 或 refund）、replacement 和 note；带 `delegation:"D1"`（或 `delegationId`）时 sale/unit 以代办所载单件为准。
- GET /api/case/A1 查售后。POST /api/case/A1/receive 提交 expected、tag、result（verified 或 mismatch）、note；/settle 提交 expected、reference、note；/cancel 提交 expected、note。
- GET /api/stock，支持 state 查询。GET /api/stock/YS-80 查单个规格。POST /api/stock 提交 variant、expected、counted、note。
- POST /api/custody/TAG-01 提交 state（quarantined 或 returned）与 note。
- GET /api/payments，可按 sale 过滤。GET /api/payments/PAY-01 查原凭证。

所有业务写入提交 actor 和 request，重复请求在岗位、流水和输入一致时返回原回执。expected 为用户所见的案件版本或盘点前库存。错误响应包含 code、message 与可选 detail。

对账使用实际结算日，按原购买门店汇总，定位到逐笔凭证。GET /api/closeout 可用 start 和 end（首尾均包含），加 download=1 下载清单。库存流水按持久化流水顺序对照盘点和换出，GET /api/journal/YS-80 查询。申请预留不算出货，柜台收回旧实物不增加可售数。

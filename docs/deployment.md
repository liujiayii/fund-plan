# 部署指南

全程使用 Cloudflare 免费版，不需要付费账户。

## 前置准备

```bash
pnpm install
npx wrangler login   # 浏览器授权，若在无头环境用 CLOUDFLARE_API_TOKEN 环境变量
```

## 1. 创建 D1 数据库

```bash
npx wrangler d1 create fund-plan-db
```

命令会输出类似：

```
[[d1_databases]]
binding = "DB"
database_name = "fund-plan-db"
database_id = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
```

把这个 `database_id` 填进 `wrangler.jsonc`，替换掉占位符 `REPLACE_WITH_REAL_D1_ID`。

## 2. 创建 KV 命名空间

```bash
npx wrangler kv namespace create KV
```

输出里的 `id` 填进 `wrangler.jsonc`，替换掉 `REPLACE_WITH_REAL_KV_ID`。

## 3. 设置管理员用户名

`wrangler.jsonc` 的 `vars.ADMIN_USERNAME` 改成你要用的用户名（默认 `liujiayii`）。

**这个用户名很关键**：用它注册的账号会自动获得 `admin` 角色，
其投资组合会公开展示在首页与 `/master`，所有访客（含未登录游客）都能围观。

> 这不是密钥，放在 `vars` 里即可，不需要 `wrangler secret`。

## 4. 应用数据库迁移

```bash
pnpm db:migrate:prod
```

这会按 `drizzle/` 中的迁移在 D1 建表并补齐列。Cron 续跑依赖 `cron_state`、订单 `settle_token` 与持仓 `settle_version`，本次升级必须先迁移再部署。

`0011` 在旧版 Worker 仍运行时仅补关联从未改单的旧导入订单；它不依赖「当前金额 + 改单流水」
猜原额，因此迁移后构建或部署失败也不会在旧版两步改单窗口把冻结换绑。
新版每轮撮合前再执行一次严格补扫，与迁移共用 SQL，仅开放带安全原额锚点的改单记录：
首笔真实改单备注的固定两位金额文本必须精确还原为整数分，并同时符合首笔差额与完整流水恒等式。
旧请求若在迁移之后才完成导入或改单，会由后续轮次补齐；无需停写、固定等待排空或额外远程修复命令。
无法证明归属、备注不规范或仍处于旧版改单中间态的记录保持原样，绝不按同额猜配。

## 5. 部署

```bash
pnpm deploy
```

等价于 `pnpm build && wrangler deploy`。

## 6. 部署后检查

### 确认 Cron 已注册

Cloudflare Dashboard → Workers & Pages → 你的 Worker → Settings → Trigger Events，
应能看到三条 Cron：

| 表达式（UTC） | 北京时间 | 作用 |
| --- | --- | --- |
| `0 2 * * *` | 10:00 | 定投扫描，为到期计划生成 pending 申购单 |
| `*/10 0-15 * * *` | 08:00～23:50，每 10 分钟 | 净值同步，有界小轮续跑 |
| `5-59/10 0-15 * * *` | 08:05～23:55，每 10 分钟 | 独立撮合，与同步错峰；次晨继续补晚发净值 |

本项目使用三条表达式，一天共 **193 次触发**（96 + 96 + 1），
不是每天三次。净值同步与撮合分属不同 invocation，各有 40 次实际 D1 调用与 4 分钟停止发起阈值（预留在途拉取和原子提交余量，已启动的事务完整结束）；
QDII 等净值迟发时保留 pending，下一轮及次晨继续重试。Cron 配置传播可能需要时间，
部署后检查新表达式及 `cron.nav` / `cron.settle` JSON 日志，不能只看旧的 20:30 日志。
迁移成功只代表结构及保守预回填已完成；旧导入的完整关联恢复要观察新版自然撮合轮次，
并结合 pending 分类、现金账及份额批次对账确认，不能把仍有空关联历史流水直接判为部署失败。

### 注册管理员账号

访问 `https://<你的域名>/register`，用 `ADMIN_USERNAME` 指定的用户名注册。
注册后访问首页，应能看到「主理人的示范盘」。

### 冒烟测试

1. 访问 `/funds/000001`，应能看到真实的基金档案与净值曲线
2. 买入 1000 元，`/me/orders` 应出现一笔 `待确认` 订单
3. 等确认日净值发布并被同步后，下一轮错峰撮合应把订单变为 `已确认`；晚发净值可能次晨才齐
4. `/me/holdings` 应出现持仓

## 搜索引擎收录（SEO）

爬虫基建（`robots.txt` / `sitemap.xml` / canonical / OG / 结构化数据）已在代码里就位，
但**上线后仍需人工去三大站长平台提交**。收录排查清单、关键词落地页与全部口径，
见 **[seo.md](seo.md)**——SEO 相关的新内容一律写那里，本文只讲部署。

## PR 预览环境

每个 PR 会自动上传为生产 Worker `fund-plan` 的一个**预览版本**
（`.github/workflows/preview.yml`，`wrangler versions upload --preview-alias pr-<PR号>`），
地址固定为 `https://pr-<PR号>-fund-plan.<workers.dev子域>.workers.dev`，
由机器人评论到 PR 上。

### 机制要点

- **versions upload 只上传版本**：不动生产流量、不碰自定义域名、不加 cron。
  生产入口 `liujiayii.dpdns.org` 永远跑 main 合并后的版本
- **绑定与生产共享**（D1/KV 同库同命名空间，2026-09-08 定案）：个人测试站，
  接受测试数据混进生产盘 + KV 写额度（账户级）共享，换取零资源创建成本
  与「预览天然有净值数据」（共享同一个 `fund_nav` 表，能测全交易流程）
- **绝不能用 `-c` 指定自定义 wrangler 配置来另起 preview Worker**：
  `pnpm build` 时 @cloudflare/vite-plugin 生成重定向配置
  （`.wrangler/deploy/config.json` → `build/server/wrangler.json`，vite 产物
  no_bundle 上传），`-c` 会绕开它导致 wrangler 对源码现打包、撞上
  未解析的 `virtual:react-router/server-build`（PR #74 首跑踩坑）
- **部署门控**：本人（所有者 liujiayii）的 PR 自动部署；他人 PR 走
  environment `preview-review`（required reviewer），需在 Actions 里点批准
- workers.dev 在国内被 DNS 污染，**本机访问预览地址需挂代理**；CI 不受影响
- 预览版本不额外占额度；不想留的旧版本可在 Dashboard → Worker → Versions
  里删除，或不管它（自动过期）

## 免费版额度说明

| 资源         | 免费额度    | 本项目消耗          |
| ------------ | ----------- | ------------------- |
| Workers 请求 | 10 万次/天  | 每次页面访问 1 次   |
| D1 读        | 500 万行/天 | 充裕                |
| D1 写        | 10 万行/天  | 每笔订单约 5 行     |
| D1 存储      | 5 GB        | 净值数据很小        |
| KV 读        | 10 万次/天  | 充裕（基金页一次约 8 次 get） |
| KV 写        | 1000 次/天  | ⚠️ 最紧的一环，见下 |
| Cron trigger | 5 条/账户 | 本项目 3 条表达式，每日共 193 次触发 |

Cron trigger 免费档当前为每账户 5 条，额度按账户而非单个 Worker 计算（[官方限制](https://developers.cloudflare.com/workers/platform/limits/)）。

**高频 Cron 的预算按两层核算**：每轮最多 40 次实际数据库调用（`batch()` 里的多条语句合计
按一次 invocation 查询调用计算），净值与撮合两条高频任务的理论上界共为 192 × 40 = **7680 次调用/天**，
不含定投扫描。它与每日读写行数额度不是一个量纲：batch 内每条 SQL 扫描/写入的行以及索引维护仍然计费。

假设有 113 只活跃基金，每次都无条件 upsert 最近 20 行，那么 96 轮会产生
113 × 20 × 96 = **216960 条净值写入/天**，仅这部分就超过免费写行额度。
当前同步会比较库内数据，只写新增或变化的净值；稳定期每只基金一天通常只增加一条，
游标存 D1，不占 KV 写次数。首次回填、上游净值修正、订单成交及索引维护都应另外计入，
不能据「113 条新净值」宣称总写入也只有 113 行。部署后在 D1 Metrics 检查 `rows_read/rows_written` 的实际峰值。

`cron.nav` 日志给出 `synced/funds/attempted/empty/deferred/contended/queries`，`cron.settle` 给出
`confirmed/skipped/failed/errors/deferred/remaining/queries`；预算用完留下的 `deferred` 是正常续跑。净值游标争用时 `contended=true`、`deferred=null` 表示余量未知，不能按零积压解读。
`errors > 0`、任务直接抛错、净值实际尝试后全部拉空均使该 invocation 失败；空清单正常返回。
不能把技术故障与业务 `failed`、缺净值 `skipped` 混为一谈。
只读积压、现金与份额对账 SQL，以及历史中间态的安全恢复步骤见 [development.md](development.md#cron-查询预算积压与原子性排查)。

**KV 写入是最紧的一环（1000 次/天；读有 10 万次，差两个数量级）**。

2026-09-23 收到过 CF 的「已用 50%」告警，根因是**基金详情页对「每一只基金」
写 7 个缓存 key**——所以额度直接等于「一天能承接多少只基金」：

| 每只基金的缓存 key | TTL | 均摊写/天 |
| --- | --- | --- |
| `fund:basic:{code}` | 3 天 | 1/3 |
| `fund:detail:{code}` / `fund:position:v2:{code}` / `fund:alloc:{code}` / `fund:bonus:{code}` / `fund:manager:{code}` / `fund:style:{code}` | 7 天 | 各 1/7 |
| 合计 | | **≈ 1.19** |

⚠️ **1.19 是「被反复访问」的稳态均值，不是单日上限**：TTL 从写入时刻起算、且只在未
命中时才写，所以「首次全量抓取」或「6 个长 TTL key 齐过期后重抓」的那一天仍是
113 × 7 = **791 次（79%）**，与调 TTL 之前一模一样，只是从「每天如此」变成「每 7 天
一次」。按 7 个 1 天档算，1000 ÷ 7 ≈ **143 只/天**写满；按现在的 1.19 算，约 **840
只/天**才会写满。要压低**单日峰值**只能靠基金页的边缘缓存（已就位，见
`docs/china-access.md`）或把这类纯东财镜像缓存挪出 KV——继续拉 TTL 做不到。

现已按**数据自身的变动频率**分档：档案（费率/起购/申赎状态）3 天；搜索词与
排行榜留 1 天（前者 key 空间无界、后者用户直接看数字）；季度级披露与只增不改的
（重仓股/资产配置/分红/经理/风格/详情）放 7 天。

守卫测试：`tests/domain/fund-data.test.ts` 的「KV 写入预算守卫」——把某档 TTL 改回
1 天会被**预算断言**（均摊 < 2）拦下；新增缓存 key 会被 **key 集合断言**拦下，逼一次
显式登记；另有一条**源码守卫**盯着基金页的取数函数清单，页面上新增取数调用就红。

KV 自身不可用时（读额度用尽 / API 抖动 / 5xx）不影响页面：读走 `safeGet`（当未命中，
继续回源）、写走 `safePut`（只记一条日志）。缓存是旁路，它挂了只该让页面变慢，
不该让页面变空或 500。

两条既有的省法（改动时别破坏）：

- **净值不进 KV，直接进 D1**（`fund_nav` 表），且全站共享一份——
  100 个用户都持有沪深 300，也只拉一次净值
- 搜索结果按词缓存：关键词先归一化（折叠空白 / 统一小写 / 截断 32 字符），且
  **空结果不落缓存**——搜索的 key 空间无界，曾是唯一能「一轮打光额度」的通道
  （爬虫遍历 `?q=<随机词>`，上千次写就没了），现在这条路被堵上了，代价是空结果
  每次回源。⚠️ TTL 别拉长：词表是脏的，长 TTL 只是把垃圾留在 KV 里

再不够用时按顺序考虑：继续拉长 `basic`（**必须同步 `ensureFund` 的窗口**——源码里是
`FUND_PROFILE_FRESH_MS = CACHE_TTL.basic * 1000`，两者本就绑在一根绳上，守卫测试
「ensureFund 档案新鲜度窗口」钉住了它）→ 这类「纯东财镜像缓存」换成 Cache API
（免费、无每日操作次数）→ 升级 Workers 付费版（$5/月含 1000 万读 + 100 万写）。

## 国内访问速度

国内用户访问慢是免费版的结构性问题（无大陆节点 + anycast 绕路），
诊断证据、优选 IP 施工图（Cloudflare for SaaS 路线）与匿名页边缘缓存的
说明见 `docs/china-access.md`。部署后记得按其中的验证清单抽查
`x-fp-cache` 响应头与 `/assets/*` 的 immutable 缓存。

## 更新部署

```bash
git pull
pnpm install
pnpm db:generate        # 如果改了 schema
pnpm db:migrate:prod    # 如果有新迁移
pnpm deploy
```

## 忘记密码怎么办

Cloudflare 免费版发不了邮件（无 SMTP，MailChannels 免费通道已关闭），
所以本站没有邮件找回功能。需要手动重置：

```bash
# 1. 在本地用同样的算法生成新密码的 hash 与 salt
#    （PBKDF2-SHA256，10 万次迭代，16 字节随机盐，hex 编码）
# 2. 直接改库
npx wrangler d1 execute fund-plan-db --remote \
  --command "UPDATE user SET password_hash='<hash>', salt='<salt>' WHERE username='<用户名>'"
```

更省事的办法：让用户换个用户名重新注册。

## 回滚

```bash
npx wrangler deployments list
npx wrangler rollback --message "回滚原因"
```

注意：**回滚只回滚代码，不回滚数据库迁移**。如果新版本加了表/列，
回滚后旧代码不会用到它们，一般无害；但如果迁移删了列，回滚会导致旧代码报错。
本项目已包含多个增量迁移；回滚前核对代码使用的表与列，尤其是 Cron 续跑与原子撮合所需字段。

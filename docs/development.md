# 开发指南

## 环境要求

- Node.js 20+（开发用 24.9）
- **pnpm**（不要用 npm，理由见下）

## 为什么必须用 pnpm + 淘宝镜像

本项目 `.npmrc` 把 registry 指向 `https://registry.npmmirror.com/`。原因是实测下来：

| 目标                 | 延迟            |
| -------------------- | --------------- |
| 东财接口（国内）     | 0.36 秒 ✅      |
| 淘宝镜像 npmmirror   | 2.05 秒 ✅      |
| **GitHub**           | **3 秒超时** ❌ |
| **npm 官方源 npmjs** | **5 秒超时** ❌ |

所以：

1. **不要用 `pnpm create cloudflare` / `create-react-router` 脚手架**——它们要从 GitHub 拉模板，必然超时。本项目所有配置文件都是手写的。
2. 如果你的全局 `~/.npmrc` 指向公司私有源，那种代理仓库遇到没镜像的包会回源 npmjs，一样会超时。项目级 `.npmrc` 会覆盖它。

### pnpm 构建脚本放行

`pnpm-workspace.yaml` 里有：

```yaml
allowBuilds:
  esbuild: true
  workerd: true
```

这两个包要靠 postinstall 下载原生二进制，不放行的话 vite 和 wrangler 本地运行时都起不来。
注意 pnpm 11 起该配置项叫 `allowBuilds`，早期版本叫 `onlyBuiltDependencies` 且写在 `package.json` 里，都已废弃。

## 常用命令

```bash
pnpm install              # 安装依赖
pnpm dev                  # 起本地开发服务（含真实 workerd 运行时 + 本地 D1/KV）
pnpm build                # 构建
pnpm typecheck            # 类型检查
pnpm test                 # 领域层单元测试（node 环境，快）
pnpm test:workers         # 应用层集成测试（真实 workerd + 真实 D1）
pnpm test:all             # 全部测试
pnpm db:generate          # schema 改动后重新生成迁移 SQL
pnpm db:migrate:local     # 应用迁移到本地 D1
pnpm cf-typegen           # 重新生成 worker-configuration.d.ts
```

首次开发前必须跑一次 `pnpm db:migrate:local`，否则本地 D1 里没有表。

## 精度约定（改代码前务必读）

金融系统的命门。数据库里**没有小数**，全是整数：

| 数据 | 存储                     | 例子                    |
| ---- | ------------------------ | ----------------------- |
| 金额 | 整数「分」（×100）       | 1000 元 → `100000`      |
| 份额 | 整数（×10000）           | 656.8133 份 → `6568133` |
| 净值 | 整数（×10000）           | 1.2345 → `12345`        |
| 费率 | 整数「万分之」（×10000） | 1.5% → `150`            |

中间运算一律用 `decimal.js`，最后 `roundInt()` 四舍五入回整数。
**绝不要用 JS 浮点数直接算钱**——`0.1 + 0.2 !== 0.3` 会让你的账永远对不上。

相关工具都在 `app/domain/money.ts`。

## 分层约定

```
app/domain/     纯函数，不依赖 D1/网络，可脱离运行时单测 ← 金融逻辑放这里
app/services/   应用层，依赖 D1/网络，把 D1 数据喂给领域层再写回
app/routes/     loader/action + 页面组件
```

新增金融计算逻辑时，**先在 domain 层写纯函数 + 单测**，再在 service 层接线。
这样测试跑得快（毫秒级），且不需要起数据库。

## 东财接口的坑（血泪教训）

各接口对请求头的要求**不一样**，实测结论：

| 接口                                       | Referer  | User-Agent               |
| ------------------------------------------ | -------- | ------------------------ |
| 历史净值 `api.fund.eastmoney.com/f10/lsjz` | **必须** | 无所谓                   |
| 基本信息 `fundmobapi.eastmoney.com/...`    | 可选     | **绝不能带浏览器 UA** ⚠️ |
| 搜索 `fundsuggest.eastmoney.com/...`       | 无所谓   | 无所谓                   |

⚠️ `fundmobapi` 是移动端接口，按 UA 判断调用方。带上 Chrome UA 会返回
**HTTP 200 但 `Datas` 为空**——静默失败，极难排查。曾经因此让基金详情页整个 404。

另外 `fundgz.1234567.com.cn`（盘中实时估值）从服务器直连会被挡返回 404，
本项目不依赖它——T+1 撮合用的是当日**收盘净值**。

## 交易日历需要每年更新

`app/domain/trading-calendar.ts` 里的 `CN_HOLIDAYS` 是硬编码的法定节假日表，
**每年需要人工更新一次**（国务院安排通常前一年 11-12 月公布）。

**消费方有三处**（第三处 2026-09-23 起）：
1. 撮合：`resolveConfirmDate` 算 T+1 确认日；
2. 定投：`nextRunDate` 算下次执行日（周末/节假日不下单）；
3. 基准线取数窗口：`lastClosedTradingDay` 算「最后已收盘的交易日」，做
   `fetchIndexNav` 的窗口右端（口径：≥15:00 且当天是交易日 → 当天，
   否则回退到上一个交易日；与撮合「15:00 整算之后」刻意不同，理由见函数注释）。

表漏了某天，定投会多生成一单（会在下个交易日被撮合），基准线窗口也可能多算
或少算一天。兜底机制：撮合时会把 `fund_nav` 里的净值日期序列作为
`knownTradingDays` 传入——有净值的那天必然是交易日，可反向校正节假日表的遗漏。

## 调试技巧

dev server 跑起来后，Cloudflare 插件提供了本地可观测性 API：

```bash
# 查 Worker 日志（比翻终端输出方便）
curl -X POST http://localhost:5173/cdn-cgi/local/explorer/api/local/observability/query \
  -H 'Content-Type: application/json' \
  -d '{"sql":"SELECT message FROM logs ORDER BY rowid DESC LIMIT 20"}'

# 查 KV 缓存内容
curl http://localhost:5173/cdn-cgi/local/explorer/api/storage/kv/namespaces
```

手动触发 Cron（不用等到点）：

```bash
# 定投扫描（北京 10:00 那个）
curl "http://localhost:5173/cdn-cgi/handler/scheduled?cron=0+2+*+*+*"
# 净值同步（北京 08:00～23:50，每 10 分钟一轮）
curl "http://localhost:5173/cdn-cgi/handler/scheduled?cron=%2A%2F10+0-15+%2A+%2A+%2A"
# 撮合（错峰 5 分钟，另一次 invocation 独享 D1 预算）
curl "http://localhost:5173/cdn-cgi/handler/scheduled?cron=5-59%2F10+0-15+%2A+%2A+%2A"
```

直接查本地 D1：

```bash
npx wrangler d1 execute fund-plan-db --local --command "SELECT * FROM orders"
```

### Windows 终端的中文坑

Windows 默认 GBK 控制台，用 curl 发中文参数会按 GBK 编码，服务端按 UTF-8 解读就成乱码。
测试中文搜索时用明确的 UTF-8 百分号编码：

```bash
curl "http://localhost:5173/funds?q=%E7%99%BD%E9%85%92"   # 白酒
```

同理，终端里看到的中文乱码往往只是显示问题，不代表数据真的坏了——
用 `python -c "..."` 读取并写文件再看，或直接看浏览器。

## 缓存注意事项

基金搜索与档案走 KV 缓存（1 天）。**如果接口逻辑改了但结果没变化，先清缓存**：

```bash
# 列出所有 key
curl http://localhost:5173/cdn-cgi/local/explorer/api/storage/kv/namespaces/<id>/keys
# 删除某个 key（注意 URL 编码）
curl -X DELETE http://localhost:5173/cdn-cgi/local/explorer/api/storage/kv/namespaces/<id>/values/<encoded-key>
```

曾经因为带错 UA 时把空搜索结果缓存下来，导致修好代码后仍然搜不到东西。

## React Router 默认会把 404 打成 error 日志

扫描器每天探测 `/firebase-key.json`、`/wp-admin`、`/.env` 这类本站根本没有的路径。
React Router 对未匹配路由抛内部 404（`ErrorResponseImpl`），默认 `handleError`
一律 `console.error`。Cloudflare Observability 把 `console.error` 当 error 上报，
于是错误面板被噪声淹没，真 500 反而不显眼。

页面本身没问题：根 `ErrorBoundary` 会正常渲染 404 页，HTTP 状态也是 404。
坏的是日志口径。

处理：`app/entry.server.tsx` 覆盖 `handleError`，判定内核在
`app/domain/server-error-report.ts`（`shouldReportServerError`）：

- 请求已中止、以及 4xx 路由错误 → 静音
- 5xx 与未知异常 → 照常 `console.error`

不要在 Worker `fetch` 里提前短路未知路径：那会绕过 ErrorBoundary，
游客看到的就不是站点自己的 404 页了。

## 代码规范与 git 钩子

用 `@antfu/eslint-config`（flat config，见 `eslint.config.js`），风格是**双引号 + 分号 + 2 空格缩进**。

```bash
pnpm lint       # 检查
pnpm lint:fix   # 自动修（大部分问题都能自动修）
pnpm verify     # lint + typecheck + test，提交前全量校验
```

### git 钩子（simple-git-hooks）

| 钩子 | 动作 | 耗时 |
|---|---|---|
| `pre-commit` | `lint-staged` → 对暂存文件跑 `eslint --fix` | 秒级 |
| `pre-push` | `typecheck` + `test` | 十几秒 |

钩子会**自动格式化并重新 stage**，所以提交时不用手动跑 lint。
装依赖时 `simple-git-hooks` 的 postinstall 会自动写入 `.git/hooks`
（需要 `pnpm-workspace.yaml` 的 `allowBuilds` 放行，已配好）。

紧急情况绕过：`git commit --no-verify`。

### ⚠️ TypeScript 7 与 typescript-eslint 的并存

TS 7 是 Go 重写版，`typescript-eslint` 还不支持（会直接抛错拒绝运行）。
按**微软官方方案**做了双别名并存：

```json
"@typescript/native": "npm:typescript@^7.0.2",     // 提供 tsc（TS 7，typecheck 用）
"typescript": "npm:@typescript/typescript6@^6.0.2" // 提供 API（TS 6，eslint 用）
```

所以 `pnpm typecheck` 走的是 TS 7 的 `tsc`，而 ESLint 内部 `require('typescript')` 拿到的是 6.0.3。
**不要把 `typescript` 直接升到 7**，否则 lint 会挂。

## UnoCSS（原子化 CSS）

用法就是 Tailwind 那套类名（`presetWind4` 与 Tailwind v4 对齐）：

```tsx
<Card className="h-full">
  <Title className="mt-0">标题</Title>
</Card>
```

配置在 `uno.config.ts`，另有几个自定义快捷方式：
`text-rise`（涨红）、`text-fall`（跌绿）、`flex-center`、`flex-between`。

### 接入方式：Vite 插件

`vite.config.ts` 挂 `unocss/vite`，`root.tsx` 吃 `virtual:uno.css`。dev 改 class 即热更。

三个配置必须保持关闭：

- **`postcss: false`**（vite 插件选项）—— PostCSS 模式历史上会把 RR8 多环境构建挂死（>7 分钟无响应）。
- **`preflights.reset: false`** —— UnoCSS 的全局重置会冲掉 antd 自带的样式重置，
  导致按钮没背景色、输入框没边框。antd 已有 reset，不要第二套。
- **不启用 `presetAttributify`** —— 属性化写法会把 antd 组件的普通 props 误当工具类：
  `<Tag color="red">` 会生成 `[color~="red"]{color:red}`、
  `<Table align="middle">` 会生成 `[align~="middle"]{...}`，直接污染 antd 组件渲染。
  实测开启后 23 条生成规则里有 8 条是这类垃圾。

约定：**UnoCSS 只用来写布局与间距**，颜色/圆角/阴影仍走 antd 主题 token，
避免两套设计系统打架。

## 供应链策略（pnpm trustPolicy）

`pnpm-workspace.yaml` 里开了 `trustPolicy: no-downgrade`（严格模式），
并对 `semver@6.3.1` 做了精确豁免。

**这不是偷懒放行**——已核实为 pnpm 的误判：该版本发布于 2022-01，
而 npm 的 provenance 签名机制 2023-04 才推出，它不可能带有当时还不存在的签名。
pnpm 的规则是「更早发布的版本有签名而此版本没有 → 可疑」，在此场景下时间序判断失效。
它是 `@react-router/dev` → `@babel/core` 的传递依赖，无法规避。

将来若再遇到类似报错，**先核实发布时间与 provenance 机制的时间线**，
确认是误判再用 `trustPolicyExclude` 精确到版本号豁免，不要整体关掉策略。

## allowBuilds 里 tsparticles-engine: false 的来历（2026-10-22）

`tsparticles@2.12.0`（背景舞台粒子库，见 docs/liquid-glass.md §2.1）的 engine 包
自带 `install` script，pnpm 12 装包时会往 `pnpm-workspace.yaml` 的 `allowBuilds`
**自动塞一行占位符**（值是字面量 `set this to true or false`）要求决策。

钉成 `false` 的依据：读过该 script 源码，内容是纯 console 提示 + 检查是否装了
`particles.js` / `react-particles-js` 等冲突包（本项目均未安装），**没有任何构建
或下载动作**——不跑零影响（本地像素级渲染验证过）。显式 `false` 让 CI 的
`pnpm install --frozen-lockfile` 免警告，也留下「决策过」的记录。

⚠️ 这一段里的**行内注释会被 pnpm 重写时吃掉**（add/install 触发归一化时整段重排、
注释全丢）——所以「为什么 false」记录在这里而不是 yaml 里，yaml 里只留键值。
将来 pnpm 若再自动塞占位符，删掉占位行即可，别在段内写注释。

## ⚠️ 改了 database_id 之后必须重跑本地迁移

miniflare 按 `database_id` **哈希出本地数据库文件名**，所以一旦改动
`wrangler.jsonc` 里的 `database_id`（比如从占位符换成真实 id），
本地就会切到一个**全新的空库**，旧库的表和数据都还在硬盘上但用不到了。

症状：页面报 `Failed query: select ... from "session" ...`，
因为浏览器里还留着旧库发的 session cookie，而新库连 `session` 表都没有。

修法：

```bash
pnpm db:migrate:local
```

可以这样确认本地库到底有没有表：

```bash
npx wrangler d1 execute fund-plan-db --local \
  --command "SELECT name FROM sqlite_master WHERE type='table'"

# 也能直接看文件大小，空库只有 4KB
ls -la .wrangler/state/v3/d1/miniflare-D1DatabaseObject/*.sqlite
```

## ⚠️ 纯客户端库必须懒加载（antd charts 的坑）

`@ant-design/charts` 底层是 G2，依赖 canvas / DOM，**不能在 SSR 阶段渲染**。
直接用会报：

```
Cannot read properties of null (reading 'useContext')
```

这个报错很误导——看着像 React 装了两份，实际是 SSR 渲染出空内容、
客户端 hydration 时结构对不上。

`app/components/NavChart.tsx` 里的正确姿势：

```tsx
// 1. 懒加载切成独立 chunk，服务端不 import
const Line = lazy(async () => {
  const mod = await import("@ant-design/charts");
  return { default: mod.Line };
});

// 2. 用 useSyncExternalStore 判断是否已在客户端
//    （比 useEffect + setState 少一次渲染，也不会触发 lint 告警）
const emptySubscribe = () => () => {};
function useIsClient() {
  return useSyncExternalStore(emptySubscribe, () => true, () => false);
}

// 3. SSR 与加载期间渲染同一个骨架屏，保证结构一致
{mounted ? <Suspense fallback={<ChartSkeleton />}><Line {...config} /></Suspense> : <ChartSkeleton />}
```

附带收益：G2 那 2.2MB 被切成独立 chunk，首屏 `root` chunk 里零 antv 引用，
只有真正访问基金详情页时才下载。

**以后再引入任何依赖 canvas / window / document 的库，都照这个模式处理。**

## 液态玻璃材料层（2026-09-10）

- 材料上位法：`docs/liquid-glass.md`。改色 / 模糊 / 描边 / 层级先改它再动代码。
- `backdrop-filter` 全站只在 `app/styles/liquid-glass.css`；组件只挂 `fp-glass`。
  `tests/domain/liquid-glass-guard.test.ts` 扫源码钉死，谁在 tsx 写 `backdrop-blur-*` 谁红。
- `.fp-glass` 三条材料属性带 `!important`：antd cssinjs 的样式标签由 `entry.server.tsx`
  注入到 `</head>` 前、排在我们的 `<link>` 之后，同特异性下 `.ant-card` 的 `background`
  简写会把渐变冲成实色。这与 `responsive.css` 盖 antd 内部类是同一个坑。
- 每视口带 `backdrop-filter` 的节点 ≤ 8：一卡多格用一张玻璃 + `bg-well` 井格。
  新增页面先数节点（SSR 产物里 grep `fp-glass` 即可）。
- 色雾软边用 radial-gradient，只动 transform；CSS 滤镜高斯模糊在低端安卓每帧重算，禁。
- antd 走 `theme.darkAlgorithm`；`ANTD_TOKEN` 只钉品牌与材料（`well` / `elevated` / `mask`）。
  Modal / Drawer / Dropdown / Select 的玻璃在 `liquid-glass.css` 直接打 antd 内部类——
  那是**唯一**放行的地方。
- 渲染产物里会出现一处 `#1677FF`：那是 antd 自带的 `--ant-blue` 预设色板变量，
  不是本站 token，守卫只扫 `app/` 源码，不必追杀。
- 导航壳：桌面 `AppSidebar`（220 / 平板 72 图标轨）+ 移动端 `MobileBrandBar`（顶胶囊）+
  `MobileTabBar`（底胶囊）。`/` 与 `/master` 两项仍是原生 `<a>`（边缘缓存纪律）。

## ⚠️ SVG 渐变 stop 里不要吃 var()（2026-09-14）

换新 logo 时踩的：内联 SVG 的 `<linearGradient><stop stop-color="var(--fp-*)">`
在 dev 下折线**静默不画**（圆点正常——`fill` / `stroke` 属性上的 `var()`
走逐帧级联没这个坑），favicon 用字面色值一直正常。

四组像素实验（无头 Chrome 截图 + System.Drawing 采样）钉死机制：

| 写法 | 结果 |
| ---- | ---- |
| stop 字面色值：同 svg / 跨 svg / 定义方 `display:none` | 全部正常 |
| stop 吃 `var()`，`:root` 定义在 SVG **之前** | 正常 |
| stop 吃 `var()`，`:root` 定义在 SVG **之后** | 不画 |

即 Chrome 对 stop 里 `var()` 的解析与 `:root` 变量注入时机/文档顺序相关——
dev 模式下 UnoCSS 的 `:root` 晚于组件 SVG 注入，正好落进坑里；旧 logo
没暴露是因为渐变覆盖整个画布，stop 失效回落黑色也看不大出。

**结论：页内要渐变的 SVG，stop 色值从 `theme.ts` 导入字面量，别用 CSS 变量。**
（2026-09-14 当天进一步拍板：Logo 干脆改外链 `public/favicon.svg` 的 `<img>`，
图形唯一出处收敛到资产文件，页内不再维护内联副本。）

另记 favicon.ico 的再生成姿势（项目里无 sharp，用系统 Chrome）：
无头 Chrome `--screenshot` 渲染 16/32 两档透明 PNG（HTML 里内联同款 SVG，
配 `--default-background-color=00000000`），Node 脚本拼 PNG-in-ICO
（ICONDIR + 2×ICONDIRENTRY + PNG blob），`file` 命令验结构。

## ⚠️ 边缘拉东财：降级路径的纪律（2026-09-23）

### 实测数字（线上探针 + 日志，别凭感觉改策略）

| 接口 | 从 CF 边缘 | 失败形态 | 本机直连 |
| ---- | ---------- | -------- | -------- |
| `push2his`（沪深300 基准线） | 单次 HTTP 成功 **~4%**（一轮 4 次重试的整体成功 ~14%） | 快速连接重置（失败轮只多 1.15s） | >98% |
| `lsjz`（基金净值历史） | 单页 **7~8s**（能到，但贴着超时线） | 我们自己的超时（`AbortError`） | ~0.3s |

> 口径别混：**~4% 是「单次 HTTP 尝试」**的成功率（由 7 个批次里 6 败 1 成反推，
> `(1-p)^4 = 6/7`）；**~14% 是「一轮 4 次重试」**的整体成功率。两个量纲。

结论：**重试救不了 push2his**——要把一轮抬到 95% 得 ~75 次尝试，代价全落在访客
TTFB 上（实测失败轮 +1.15s、成功轮最高 +7.3s）。`fetchIndexNav` 的 stale 兜底是
必需品，不是保险。彻底解决只有两条路：换源（要求「从边缘可达」，**尚未定源**），
或本地/CI 抓一次写 KV、页面只读。

**已知取舍（刻意接受，别再当 bug 修）**：基准线拉不到时页面照画 stale 数据，
**UI 上没有任何「这是旧数据」的提示**，且 stale 只在上游成功时才刷新 ⇒ 它的
年龄**没有上界**，可能与基金线末端错位很久。接受它的理由是：这是一条装饰性
对比线，宁可给旧的也别给空白；而「让用户看清基准线是旧的」需要 UI 改造，
收益不抵成本。真要根治就走上一条（换源/离线预抓）。

### 六条写代码时的纪律

1. **HTTP 200 但 `data` 为空 = 失败**，必须和抛异常走同一条兜底
   （2026-09-23 修：原先这条出口静默返回空数组，基准线整段消失且无日志）。
2. **日志分层**：有兜底 → `warn`（数据在变旧，页面照常）；无兜底 → `error`
   （用户真的看不到）。原因**自己拼进模板**：同一批线上日志里，`DOMException`
   （`AbortError: The operation was aborted`）保留了 message，而原生网络错误
   只剩 stack ⇒ 只靠 `console.error(msg, err)` 会看不出来是谁的错。
   注意这条纪律的**代价**：失败窗口里每次访问都会产出一条 warn（上游成功率
   只有 ~4% 时这很频繁），暂未做节流/负缓存——要盯日志量。
3. **别让访客替全网抽奖**：长历史回填有闸门 `fund.nav_backfilled_at` +
   `nav_backfilled_target`（`domain/nav-backfill`）。光看「行数 < 60」对
   **上市不足 60 个交易日的新基金**永久成立——实测 028439 上游总共只有 50 行
   （D1 里当时 43 行，差的 7 天是后面补上的两个不同口径），于是每次访问白拉
   3 页东财 + 写一遍 D1（它不在 cron 同步清单里：无持仓、无待确认单）。
   闸门口径：**成功**记满 6 小时；**失败**只记 30 分钟冷却（拉空不写任何数据，
   若也锁 6 小时，上游抖一下就成了「数据停一天」）；**目标更大时放行**
   （回测页要 250 行，不该被基金页那次 60 行连坐 6 小时）。
4. **时间预算分档**（2026-09-23）：有人等着的路径用 `NAV_FETCH_TIMEOUT_MS`（8s），
   cron / 后台回填用 `NAV_FETCH_TIMEOUT_BACKGROUND_MS`（12s）——实测 lsjz 单页
   从边缘要 7~8s，正贴着 8s 线，一页被掐断就是「今晚订单整晚顺延」。另外
   lsjz 翻页**某一波全败即收手**，别把剩下波次一路打完（400 行 = 4 波）；
   `syncNav` 自身默认 **8 分钟总预算**；高频 Cron 显式收紧为 **4 分钟**，
   另外限 40 次实际 D1 调用，剩余清单交给 10 分钟后的下一轮（见文末 Cron 专节）。
5. **别让访客等回填**：基金页 loader 只在「库里一行都没有」时才 `await`
   回填（没数据的页是废页，爬虫只来一次）；有数据但残缺时**现有序列先渲染**，
   回填丢 `ctx.waitUntil`——下次访问或爬虫就齐了。
6. ⚠️ **`ctx.waitUntil` 的预算是 30 秒**（官方 limits：响应发出后最多 30s，
   **同请求内所有 waitUntil 共享**，超时未结算的 Promise **被取消并记警告**），
   而 Free 档 **CPU 只有 10ms/调用**，后台任务与 SSR 共享。所以后台任务只能用
   **一次翻页波**的量级（`NAV_PAGE_BACKFILL_MAX_ROWS = 100`）：400 行 = 20 页
   = 5 个串行阶段 ≈ 35~60s，会被平台掐死**却什么都没写**（闸门还会白烧）。
   长历史回填因此**不在请求里做**，留给回测页（用户主动等）与后续 cron/队列。

### 排查手法备忘

- **强制让某条 KV 缓存失效**去观察降级路径：删主 key、往 `:stale` 兜底 key
  写一个「只有 10 天」的哨兵（计数口径：首行内联了 `"date"/"close"` 两个 key，
  所以页面里数出来的基准对数是 **9**），然后打页面——是 9 还是 260 就直接暴露
  「上游到底有没有被真的打、成没成」。
- ⚠️ **KV 有 60 秒边缘读缓存**：删 key 后 60 秒内应用可能仍读到旧值，两次探针
  之间要留 ≥60s，否则把「缓存命中」误读成「没打上游」。
- ⚠️ **本机 `wrangler tail` 连不上**（`connect ETIMEDOUT 103.252.115.169:443`，
  与 GitHub 同类的网络限制），实时日志要看 CF 控制台的 Observability 面板。
  另外 `wrangler tail` 命令退出时**不会杀掉它后台起的子进程**——别把关键请求
  放在它后面的 `&` 子 shell 里，否则你以为没跑、它其实跑了（2026-09-23 实测）。

## ⚠️ 现金账并发丢失更新（2026-10-14）

### 事故

用户 2 的 10-14 收益页显示总收益 +20,701.14 元，四个基金归因之和却是
−1,298.86 元，差值恰好 +22,000.00。拆解：**+20,000 = 并发丢失更新**，
**+2,000 = 重放侧按 `(createdAt, id)` 取余额快照取到链中部**。

当晚定投 cron 被 CF **重复派发**（at-least-once 语义，两次 invocation 相隔
5 秒，`orders.created_at` 的 10:00:04 / 10:00:09 双峰可证）。旧 `scanDcaPlans`
是「先下单、成功后才推进 `next_run`」的两步非原子序列，两个重叠扫描各拿到
同一份 `next_run` 快照 → 159547/021778 各下了两单；`placeBuyOrder` 的扣款是
「`findFirst` 读 cash → JS 里减 → 无条件写回绝对值」的跨 await 读-改-写，
两笔并发扣款互相覆盖，tx#179（−2 万元）的扣减被后提交的批次抹掉：
`account.cash` 从此比流水链合计虚高 2 万元。9-07/9-08 有一对 ±200 的同款
小样本（净效果归零），说明这是机制性问题不是孤例。

### 修复（三层，全部落地）

1. **现金写点全部相对量化**：新原语 `app/services/cash.ts`——
   `cashDelta(Δ)`（`SET cash = cash + Δ`，单语句内完成读改写，SQLite 单写者
   下无丢失更新窗口）+ `cashNow(userId)`（流水 balance 用同事务子查询取真值，
   不再 JS 预计算）+ `hasBuyFreezeSql(orderId)`（退款必须对应一笔真实冻结）。
   六个写点（买冻结/撤单退款/改单差额/卖单到账/失败退款/签到）全部改造；
   需要失败信号的（冻结、补差额）单独执行 UPDATE 带 WHERE 守卫 +
   `.returning()` 判赢，0 行 = 零副作用。
2. **定投扫描改抢占式**：先 CAS `next_run`（`WHERE next_run = 读到的旧值`）
   赢了才下单，输家 `skipped` 跳过——重复派发绝不再重复下单。
3. **重放账本按 id 排序**：`buildReplayInput` 的流水从 `(createdAt, id)` 改
   `asc(id)`。createdAt 是 JS 时钟（语句构造时取值），并发批次交错提交时与
   真实提交序脱节；id 由 SQLite 单写者按执行顺序分配，才是可靠的提交序。

有意接受的残余窗口：「判赢 UPDATE」与「流水 insert」拆两步的写点，两步之间
崩溃会留下「现金动了、流水没记」的毫秒级缝隙（方向是平台不亏）。靠下面的
对账恒等式兜底。

### 新代码纪律

**任何碰 `account.cash` 的代码必须走 `cash.ts` 的原语，禁止再写
「读 cash → 算 → 写回绝对值」。** 新增资金动作时对照 cash-race.test.ts 的
用例形态补并发测试。

### 对账恒等式与运维 SQL

任意操作序列后必须满足（cash-race.test.ts 在测）：

```sql
-- 全站扫描：只允许返回 0 行
SELECT u.username, a.cash - COALESCE(SUM(t.amount), 0) AS gap
FROM account a
JOIN user u ON u.id = a.user_id
LEFT JOIN transactions t ON t.user_id = a.user_id
GROUP BY a.user_id
HAVING ABS(a.cash - COALESCE(SUM(t.amount), 0)) > 0;
```

事故数据修复（2026-10-15 已执行，gap 复核为 0）：流水 balance 与
`account.cash` 各减 2,000,000 分（id ≥ 180 的用户 2 流水全部从被污染的
基数接链，整体虚高同一数值）：

```sql
UPDATE transactions SET balance = balance - 2000000 WHERE user_id = 2 AND id >= 180;
UPDATE account SET cash = cash - 2000000 WHERE user_id = 2;
```

## Cron 查询预算、积压与原子性排查

### 分开 invocation，小轮续跑

`workers/app.ts` 的 `scheduled` 只委托 `app/services/scheduled.ts`，调度如下（表达式为 UTC）：

| 表达式 | 北京时间 | 单次 invocation 的职责 |
| --- | --- | --- |
| `0 2 * * *` | 10:00 | 定投扫描，生成 pending 订单 |
| `*/10 0-15 * * *` | 08:00～23:50，每 10 分钟 | 净值同步；不撮合、不清会话 |
| `5-59/10 0-15 * * *` | 08:05～23:55，每 10 分钟 | 只用库内净值撮合；余量内清过期会话 |

净值与撮合各限 **40 次实际 D1 调用、4 分钟停止发起阈值**。在途拉取与原子提交预留余量，已启动的原子批次允许完整结束，不硬取消半笔事务。达到预算是正常续跑，剩余工作交给下一轮，
不要为了「一轮全清」拉高到平台硬顶。`syncNav` 函数自身仍保留 8 分钟默认值以兼容其他调用者，
Cron 显式传入 4 分钟。日间反复拉不到的净值继续等待，QDII 等当晚未发布的历史净值可以在次晨
08:00 同步后，于 08:05 起继续撮合；绝不能把缺净值订单改为 failed。

**D1 查询次数与 SQL 语句数不同**：按 [D1 官方限制](https://developers.cloudflare.com/d1/platform/limits/)，
Free 档每次 Worker invocation 最多 50 次查询，单次 `batch()` 中的多条语句合计按一次调用计算。
本项目用 40 次实际数据库调用留出余量；绑定参数限制仍按各条语句分别满足，不能借 batch 绕过。
每日 `rows_read` / `rows_written` 则看真正扫描和写入的行，各语句与索引的成本都存在，
不能把「一次 batch」误算成只读写一行。净值高频重试只写新增或变更的行，详见部署指南的额度估算。

撮合先为整笔订单预留调用预算，再开始原子提交，禁止中途用光额度留下半笔成交。
过期会话仅在撮合返回后仍有一次查询与时间余量时清理，计入同一份 40 次预算。
定投维持逐计划 `triggered/skipped/failed` 汇总；本次也将扫描函数直接抛出的异常改成记日志后继续抛出。
逐计划的 `failed` 语义保持原样，没有在这次补做定投扫描的全套查询预算改造。

### 汇总与告警口径

调度输出 JSON，筛选 `event` 即可区分任务：

- `cron.nav`：`synced` 是新增/变更净值行数；`funds/attempted/empty` 与无争用时的 `deferred` 是基金数；`queries` 是实际数据库调用数。游标争用时 `contended=true`、`deferred=null` 表示本轮无法可靠判断余量，不能视为零积压。
- `cron.settle`：`confirmed/skipped/failed/errors/deferred/remaining/queries`；另有 `sessionsPurged`。
  `queries` 包含撮合前冻结补扫与本轮尝试清会话的调用。`skipped` 表示缺净值或竞争让路，`deferred` 表示预算留待后轮，
  `remaining` 表示到期未完成订单；`failed` 是明确业务非法，`errors` 是技术故障，不能混成一个数字。
- `cron.error`：`error` 明确写入 `String(err)`。服务抛错、撮合汇总中 `errors > 0`、清会话失败均会继续抛出，
  让 Cloudflare invocation 标记失败；已完成订单的 `cron.settle` 汇总仍保留。净值本轮实际尝试过且全部拉空时，
  也先输出汇总再抛错；空清单不报错。部分拉空、缺净值及预算耗尽按正常等待记录，
  不能靠 invocation 失败数单独判断同步健康度。

观察连续多轮的 `remaining/deferred` 是否下降。若 pending 长期不降，先查它需要的**确认日净值**，
而非只看基金「最新一天」是否更新；历史缺一天，同样无法成交。净值同步的 D1 游标让清单轮转，
重复进入同一轮也不能让少数长时间拉空的基金永久挡住后面的基金。

### 先只读检查，再决定修复

以下 SQL 先在本地或导出的备份上验证；线上只读检查可用
`pnpm exec wrangler d1 execute fund-plan-db --remote --command "<SQL>"`。
日期统一由 SQLite 的 UTC 时间加 8 小时得到北京时间，避免排障终端时区改变口径。

```sql
-- 按基金、确认日看积压及对应净值是否存在。
SELECT o.fund_code, o.confirm_date, COUNT(*) AS pending_orders,
       MAX(CASE WHEN n.nav_date IS NOT NULL THEN 1 ELSE 0 END) AS has_nav
FROM orders o
LEFT JOIN fund_nav n
  ON n.fund_code = o.fund_code AND n.nav_date = o.confirm_date
WHERE o.status = 'pending'
  AND o.confirm_date <= date('now', '+8 hours')
GROUP BY o.fund_code, o.confirm_date
ORDER BY o.confirm_date, o.fund_code;

-- 续跑游标是调度状态，不能据此认定订单已成交。
SELECT job, cursor FROM cron_state ORDER BY job;

-- 已确认赎回必须有对应 sell 入账流水；正常情况下返回 0 行。
SELECT o.id, o.user_id, o.fund_code, o.confirm_date, o.deal_amount, o.fee
FROM orders o
WHERE o.status = 'confirmed' AND o.side = 'sell'
  AND NOT EXISTS (
    SELECT 1 FROM transactions t WHERE t.order_id = o.id AND t.type = 'sell'
  );

-- 买单已确认却没有批次只是待核实疑点：全额赎回也会正常删除原批次。
SELECT o.id, o.user_id, o.fund_code, o.confirm_date, o.deal_shares
FROM orders o
WHERE o.status = 'confirmed' AND o.side = 'buy'
  AND NOT EXISTS (SELECT 1 FROM share_lot l WHERE l.order_id = o.id);

-- 对账：批次汇总必须等于持仓，含「只有批次、没有 holding」的遗漏。
WITH lots AS (
  SELECT user_id, fund_code, SUM(shares) AS shares, SUM(cost) AS cost
  FROM share_lot GROUP BY user_id, fund_code
), keys AS (
  SELECT user_id, fund_code FROM holding
  UNION SELECT user_id, fund_code FROM lots
)
SELECT k.user_id, k.fund_code,
       COALESCE(h.total_shares, 0) - COALESCE(l.shares, 0) AS shares_gap,
       COALESCE(h.total_cost, 0) - COALESCE(l.cost, 0) AS cost_gap
FROM keys k
LEFT JOIN holding h ON h.user_id = k.user_id AND h.fund_code = k.fund_code
LEFT JOIN lots l ON l.user_id = k.user_id AND l.fund_code = k.fund_code
WHERE COALESCE(h.total_shares, 0) <> COALESCE(l.shares, 0)
   OR COALESCE(h.total_cost, 0) <> COALESCE(l.cost, 0);

-- 现金与只增不改的账本相符；正常情况下返回 0 行。
SELECT a.user_id, a.cash, COALESCE(SUM(t.amount), 0) AS ledger_cash
FROM account a LEFT JOIN transactions t ON t.user_id = a.user_id
GROUP BY a.user_id
HAVING a.cash <> COALESCE(SUM(t.amount), 0);
```

新撮合把订单 CAS、份额批次、持仓、现金及流水放进**同一个 D1 batch**：本次尝试的唯一
`settle_token` 限定后续写入，赎回再用持仓 `settle_version` 与批次汇总校验抵挡过期快照。
技术异常整批回滚，订单仍 pending，恢复依赖的是下轮幂等重试，无需手改 status。
预算超限也走正常续跑，别为清 backlog 直接改 confirmed 或跳过成交明细。

这次升级包含三条迁移：`0010` 增加续跑游标与撮合守卫字段；`0011` 只回填能够
严格证明归属且从未改单的旧计划导入冻结流水 `order_id`，不改金额、余额、份额或订单状态；
`0012` 为按订单核对冻结增加索引。新导入在原子批次内直接关联订单。
每轮撮合前会花一次实际 D1 调用补扫，复用 `0011` 的严格 SQL；改过的旧单还须从首笔标准改单备注取得不可变原额，按整数分校验首笔差额及「当前金额 + 全部改单流水 = 原额」。
旧版请求在切版后才完成时，由后续轮次自动补齐；改单中间态先等待，不能把临时金额误当别单原额。新版买单改单本身已把金额、现金和差额流水改为单批原子提交。
旧导入的备注、数量或原始金额不满足回填条件时仍保留空关联，需逐单核查，不能按同额猜配。

旧版「先 confirmed、后写资产」若曾在两步之间崩溃，升级代码不会自动修正历史中间态。
检查发现疑点后先导出备份，再读单笔完整链路：

```sql
-- 把 123 换成待核实订单号；读取同一基金的后续赎回，才能判断买批次是否已合法耗尽。
SELECT * FROM orders WHERE id = 123;
SELECT * FROM transactions WHERE order_id = 123 ORDER BY id;
SELECT * FROM share_lot WHERE order_id = 123 ORDER BY id;
SELECT * FROM orders
WHERE user_id = (SELECT user_id FROM orders WHERE id = 123)
  AND fund_code = (SELECT fund_code FROM orders WHERE id = 123)
ORDER BY id;
```

**不要批量把「confirmed 缺批次」重置 pending**：批次可能已被合法赎回，重跑会重复发份额。
卖单重置也可能重复入账。必须按完整链路证实缺失的副作用，再为具体订单编写带旧值守卫的原子修复 batch，
同时维护批次、持仓、现金与账本；修复后重跑上面的两条对账查询，均应返回 0 行。
没有经过逐单核实的通用 UPDATE 修复脚本不应进入运维流程。

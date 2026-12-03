import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  unique,
} from "drizzle-orm/sqlite-core";

/**
 * D1（SQLite）表定义。精度铁律（详见设计文档第 4 节）：
 *   金额 → 整数「分」（×100）
 *   份额 → 整数（×10000，保留 4 位小数余量）
 *   净值 → 整数（×10000，真实净值即 4 位小数）
 *   费率 → 整数「万分之」（×10000，如 1.5% 存 150）
 * 所有中间运算用 decimal.js，最后四舍五入回整数入库，杜绝浮点误差。
 *
 * 命名说明：spec 中的 order / transaction 是 SQLite 保留字，
 * 物理表名改用 orders / transactions，语义不变。
 */

// ==================== 全局共享表（不属于任何用户，全站复用一份）====================

/** 基金档案 */
export const fund = sqliteTable("fund", {
  /** 基金代码，如 000001 */
  code: text("code").primaryKey(),
  /** 基金名称 */
  name: text("name").notNull(),
  /** 类型：混合型 / 指数型 / 债券型… */
  type: text("type").notNull().default(""),
  /** 申购费率（万分之，优惠后），如 0.15% 存 15 */
  purchaseRate: integer("purchase_rate").notNull().default(0),
  /** 赎回费率阶梯 JSON：[{minDays,maxDays,rate}]，rate 为万分之 */
  redeemTiers: text("redeem_tiers", { mode: "json" })
    .notNull()
    .$type<{ minDays: number; maxDays: number | null; rate: number }[]>(),
  /** 起购金额（分） */
  minPurchase: integer("min_purchase").notNull().default(1000),
  /** 风险等级 1-5 */
  riskLevel: integer("risk_level").notNull().default(3),
  /** 申赎开放状态，如「开放申购」 */
  status: text("status").notNull().default("开放申购"),
  /** 档案元数据更新时间戳（毫秒） */
  updatedAt: integer("updated_at").notNull(),
  /**
   * 上次「长历史回填」尝试的时间戳（毫秒）；NULL = 从未尝试。
   *
   * 为什么需要它：回填判据是「净值行数 < 60」，对**生命周期不足 60 个
   * 交易日的新基金**永久成立（实测 028439 上游总共只有 50 行），
   * 于是每次访问都要拉 3 页东财 + 写一遍 D1。记下尝试时间做闸门
   * （不论成败都记，失败基金也不该被每个访客反复重试）。
   */
  navBackfilledAt: integer("nav_backfilled_at"),
  /**
   * 上次回填尝试针对的行数目标（即当时的 minRows）；NULL = 迁移前的旧戳。
   * 存在的理由：基金页要 60 行、回测页要 250 行，共用一只基金——只看时间戳
   * 会让基金页那次尝试把回测页连坐 6 小时（回测静默按短窗口算）。
   */
  navBackfilledTarget: integer("nav_backfilled_target"),
});

/** 历史净值（撮合与画图的数据底座；所有用户共用一份） */
export const fundNav = sqliteTable(
  "fund_nav",
  {
    fundCode: text("fund_code").notNull(),
    /** 净值日期 YYYY-MM-DD */
    navDate: text("nav_date").notNull(),
    /** 单位净值 ×10000 */
    unitNav: integer("unit_nav").notNull(),
    /** 累计净值 ×10000 */
    accNav: integer("acc_nav").notNull().default(0),
    /** 日涨跌率 ×10000（万分之） */
    growthRate: integer("growth_rate").notNull().default(0),
  },
  t => [
    primaryKey({ columns: [t.fundCode, t.navDate] }),
    // 按基金查最近净值序列是最热的查询，单独建索引
    index("idx_fund_nav_code_date").on(t.fundCode, t.navDate),
  ],
);

/** Cron 小批续跑游标；使用 D1，避免高频调度挤占 KV 每日写入额度。 */
export const cronState = sqliteTable("cron_state", {
  job: text("job").primaryKey(),
  cursor: text("cursor").notNull().default(""),
});

// ==================== 用户维度表（每人一套）====================

/** 用户 */
export const user = sqliteTable("user", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  username: text("username").notNull().unique(),
  /** PBKDF2 派生出的哈希（hex） */
  passwordHash: text("password_hash").notNull(),
  /** 随机盐（hex） */
  salt: text("salt").notNull(),
  /** 角色：admin（主理人）| user */
  role: text("role", { enum: ["admin", "user"] }).notNull().default("user"),
  /**
   * 组合是否对其他登录用户可见。0 关（默认）/ 1 开。
   * 单向：开着，别人就能从排行榜点进你的盘；
   * 你看别人只取决于对方开没开，与自己的开关无关。admin 后台不受这个开关影响。
   */
  portfolioPublic: integer("portfolio_public").notNull().default(0),
  /** 注册来源 IP（cf-connecting-ip）。存量用户无此记录（NULL） */
  registerIp: text("register_ip"),
  /** 注册时的 User-Agent，排查脚本注册用 */
  registerUserAgent: text("register_user_agent"),
  /** 注册地：国家代码（cf.country，如 "CN"） */
  registerCountry: text("register_country"),
  /** 注册地：城市（cf.city，如 "Guangzhou"） */
  registerCity: text("register_city"),
  /**
   * 最后活跃时间戳（毫秒）。登录访问才记，注册不写。
   * 存量用户 / 从没带会话进过站的为 NULL。
   */
  lastActiveAt: integer("last_active_at"),
  createdAt: integer("created_at").notNull(),
});

/** 会话（token 存 httpOnly cookie） */
export const session = sqliteTable(
  "session",
  {
    token: text("token").primaryKey(),
    userId: integer("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** 过期时间戳（毫秒） */
    expiresAt: integer("expires_at").notNull(),
  },
  t => [index("idx_session_user").on(t.userId)],
);

/** 账户（每用户单例） */
export const account = sqliteTable("account", {
  userId: integer("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  /** 现金余额（分） */
  cash: integer("cash").notNull(),
  /** 初始本金（分），重置模拟盘时恢复到此值 */
  initialCash: integer("initial_cash").notNull(),
  /** 累计签到入金（分） */
  totalCheckin: integer("total_checkin").notNull().default(0),
  createdAt: integer("created_at").notNull(),
});

/**
 * 份额批次 ⭐ 真实 T+1 阶梯赎回费的关键。
 * 每笔确认的申购生成一个批次；赎回时按 confirmDate 升序 FIFO 逐批消耗，
 * 按各批持有天数查对应阶梯费率。
 */
export const shareLot = sqliteTable(
  "share_lot",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    fundCode: text("fund_code").notNull(),
    /** 该批剩余份额 ×10000 */
    shares: integer("shares").notNull(),
    /** 该批剩余成本（分，含申购费） */
    cost: integer("cost").notNull(),
    /** 确认日 YYYY-MM-DD，用于算持有天数 */
    confirmDate: text("confirm_date").notNull(),
    /** 来源订单 */
    orderId: integer("order_id"),
  },
  t => [
    // FIFO 消耗时按 (用户, 基金, 确认日) 升序扫描
    index("idx_share_lot_fifo").on(t.userId, t.fundCode, t.confirmDate),
  ],
);

/** 持仓汇总（share_lot 的物化汇总，读得快；与 share_lot 在同一 batch 内同步维护） */
export const holding = sqliteTable(
  "holding",
  {
    userId: integer("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    fundCode: text("fund_code").notNull(),
    /** 总份额 ×10000 */
    totalShares: integer("total_shares").notNull().default(0),
    /** 总成本（分） */
    totalCost: integer("total_cost").notNull().default(0),
    /** 撮合乐观锁版本；同一持仓的并发订单必须基于最新快照重算。 */
    settleVersion: integer("settle_version").notNull().default(0),
  },
  t => [primaryKey({ columns: [t.userId, t.fundCode] })],
);

/** 订单（T+1 状态机） */
export const orders = sqliteTable(
  "orders",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    fundCode: text("fund_code").notNull(),
    /** buy=申购 | sell=赎回 */
    side: text("side", { enum: ["buy", "sell"] }).notNull(),
    /** pending → confirmed | failed | cancelled（撤单） */
    status: text("status", {
      enum: ["pending", "confirmed", "failed", "cancelled"],
    })
      .notNull()
      .default("pending"),
    /** manual=手动 | dca=定投触发 */
    source: text("source", { enum: ["manual", "dca"] }).notNull().default("manual"),
    /** 申购金额（分）；赎回单为 null */
    amount: integer("amount"),
    /** 赎回份额 ×10000；申购单为 null */
    shares: integer("shares"),
    /** 下单日 YYYY-MM-DD */
    placeDate: text("place_date").notNull(),
    /** 确认日（T+1 目标交易日）YYYY-MM-DD */
    confirmDate: text("confirm_date").notNull(),
    /** 成交净值 ×10000（确认后回填） */
    dealNav: integer("deal_nav"),
    /** 成交份额 ×10000（确认后回填） */
    dealShares: integer("deal_shares"),
    /** 成交金额（分，确认后回填） */
    dealAmount: integer("deal_amount"),
    /** 手续费（分，确认后回填） */
    fee: integer("fee"),
    /** 失败原因 */
    failReason: text("fail_reason"),
    /** 单笔原子撮合的仲裁标记，只供同一批 SQL 内的条件写入使用。 */
    settleToken: text("settle_token"),
    createdAt: integer("created_at").notNull(),
  },
  t => [
    // 撮合任务扫描 pending 单；用户列表按用户倒序翻页
    index("idx_orders_status_confirm").on(t.status, t.confirmDate),
    index("idx_orders_user_created").on(t.userId, t.createdAt),
  ],
);

/** 定投计划 */
export const dcaPlan = sqliteTable(
  "dca_plan",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    fundCode: text("fund_code").notNull(),
    /** 每期金额（分） */
    amount: integer("amount").notNull(),
    frequency: text("frequency", { enum: ["daily", "weekly", "monthly"] }).notNull(),
    /** 周几（weekly 用，1-7 对应周一到周日） */
    dayOfWeek: integer("day_of_week"),
    /** 每月几号（monthly 用，限 1-28 规避 2 月问题） */
    dayOfMonth: integer("day_of_month"),
    status: text("status", { enum: ["active", "paused"] }).notNull().default("active"),
    /** 下次执行日 YYYY-MM-DD */
    nextRun: text("next_run").notNull(),
    /** 已投期数 */
    runCount: integer("run_count").notNull().default(0),
    /** 累计投入（分） */
    totalInvested: integer("total_invested").notNull().default(0),
    createdAt: integer("created_at").notNull(),
  },
  t => [
    // 定投扫描按 (状态, 下次执行日) 找到期计划
    index("idx_dca_status_next").on(t.status, t.nextRun),
    index("idx_dca_user").on(t.userId),
  ],
);

/** 资金账本（只增不改，可对账） */
export const transactions = sqliteTable(
  "transactions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /**
     * checkin=签到入金 | buy=申购出金 | sell=赎回入金 | fee=手续费 | init=初始本金
     * | cancel=撤单冲正 | amend=改单差额
     */
    type: text("type", {
      enum: ["checkin", "buy", "sell", "fee", "init", "cancel", "amend"],
    }).notNull(),
    /** 金额（分，正=入账，负=出账） */
    amount: integer("amount").notNull(),
    /** 变动后余额（分，快照便于对账） */
    balance: integer("balance").notNull(),
    /** 关联订单（可空） */
    orderId: integer("order_id"),
    note: text("note").notNull().default(""),
    createdAt: integer("created_at").notNull(),
  },
  t => [
    index("idx_tx_user_created").on(t.userId, t.createdAt),
    // 高频撮合按订单汇总冻结流水；避免每确认一单都全表扫描现金账。
    index("idx_tx_order_type").on(t.orderId, t.type),
  ],
);

/** 签到记录 */
export const checkin = sqliteTable(
  "checkin",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** 签到日 YYYY-MM-DD */
    checkinDate: text("checkin_date").notNull(),
    /** 奖励金额（分） */
    reward: integer("reward").notNull(),
    /** 连续签到天数 */
    streak: integer("streak").notNull(),
  },
  t => [
    // 唯一约束：同一用户同一天只能签一次（防重复签到的最后防线）
    unique("uq_checkin_user_date").on(t.userId, t.checkinDate),
  ],
);

/**
 * 每日访问人次统计（一天一行）。
 *
 * 为什么单独建表而不是塞 KV：KV 免费额度 1000 写/天是最紧的一环，
 * 而 D1 免费 10 万写/天，访问计数走 D1 绰绰有余。
 * 今日访问 = 当天行，累计访问 = SUM(count)，表本身极小（365 行/年）。
 */
export const visitDaily = sqliteTable("visit_daily", {
  /** 统计日 YYYY-MM-DD（北京时间），主键天然按日去重 */
  date: text("date").primaryKey(),
  /** 当日访问人次 */
  count: integer("count").notNull().default(0),
});

/**
 * 每日独立访客（一访客一天至多一行，复合主键去重）。
 *
 * 访客身份 = 匿名 Cookie fp_vid（随机 UUID，见 domain/visit.ts），
 * 不碰 IP——隐私级别与 CF beacon 相当，登录与否无关。
 * 今日访客 = 当日行数；累计访客 = COUNT(DISTINCT visitor_id)。
 * INSERT OR IGNORE 落库，同一访客当日重复访问不再写行（PV 照涨，UV 不涨）。
 */
export const dailyVisitor = sqliteTable(
  "daily_visitor",
  {
    /** 统计日 YYYY-MM-DD（北京时间） */
    date: text("date").notNull(),
    /** 匿名访客 ID（fp_vid 的值） */
    visitorId: text("visitor_id").notNull(),
  },
  t => [primaryKey({ columns: [t.date, t.visitorId] })],
);

/**
 * 自选基金（用户收藏的基金，与持仓无关）。
 *
 * 复合主键 (userId, fundCode) 天然防重复关注，不需要额外唯一约束——
 * 重复 INSERT 用 onConflictDoNothing 吞掉即可。
 * userId 级联删除：用户没了自选也跟着没。
 */
export const watchlist = sqliteTable(
  "watchlist",
  {
    userId: integer("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    fundCode: text("fund_code").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  t => [primaryKey({ columns: [t.userId, t.fundCode] })],
);

/**
 * 需求墙：用户提交的产品功能建议。
 *
 * 生命周期：pending（待评估）→ planned（已排期）/ done（已完成）/ rejected（不做），
 * 由 admin 在 /wall 页面内联流转（/admin 后台刻意只读）。
 * 作者本人不能编辑/删除自己的需求（v1，撤回联系主理人）。
 */
export const feedback = sqliteTable(
  "feedback",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** 标题，服务端校验 ≤ 50 字 */
    title: text("title").notNull(),
    /** 详情，可为空串，≤ 500 字 */
    detail: text("detail").notNull().default(""),
    status: text("status", {
      enum: ["pending", "planned", "done", "rejected"],
    })
      .notNull()
      .default("pending"),
    /** admin 处理备注，随状态展示 */
    statusNote: text("status_note").notNull().default(""),
    /** 最近一次状态流转时间（毫秒），从未流转过为 null */
    statusUpdatedAt: integer("status_updated_at"),
    createdAt: integer("created_at").notNull(),
  },
  t => [
    // 限频查「某用户今日提交数」、个人页将来按作者聚合，都走 (userId, createdAt)
    index("idx_feedback_user_created").on(t.userId, t.createdAt),
  ],
);

/**
 * 需求投票（一人一需求至多一票）。
 *
 * 复合主键 (feedbackId, userId) 天然防重复投票，重复 INSERT 由
 * onConflictDoNothing 吞掉（照抄 watchlist 模式）。双向级联：
 * 需求删→票删，用户注销→票删。
 */
export const feedbackVote = sqliteTable(
  "feedback_vote",
  {
    feedbackId: integer("feedback_id")
      .notNull()
      .references(() => feedback.id, { onDelete: "cascade" }),
    userId: integer("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createdAt: integer("created_at").notNull(),
  },
  t => [
    primaryKey({ columns: [t.feedbackId, t.userId] }),
    // viewer 已投集合查询 WHERE user_id = ? 是每次登录态加载 /wall 的热路径，
    // 复合 PK 只有 feedback_id 前缀，按 user 查/级联删都要这一列
    index("idx_feedback_vote_user").on(t.userId),
  ],
);

/** 供 drizzle 关系查询与类型推断使用的聚合导出 */
export const schema = {
  fund,
  fundNav,
  cronState,
  user,
  session,
  account,
  shareLot,
  holding,
  orders,
  dcaPlan,
  transactions,
  checkin,
  watchlist,
  feedback,
  feedbackVote,
};

// 便捷类型：插入/查询行类型
export type FundRow = typeof fund.$inferSelect;
export type FundNavRow = typeof fundNav.$inferSelect;
export type UserRow = typeof user.$inferSelect;
export type AccountRow = typeof account.$inferSelect;
export type ShareLotRow = typeof shareLot.$inferSelect;
export type HoldingRow = typeof holding.$inferSelect;
export type OrderRow = typeof orders.$inferSelect;
export type DcaPlanRow = typeof dcaPlan.$inferSelect;
export type TransactionRow = typeof transactions.$inferSelect;
export type CheckinRow = typeof checkin.$inferSelect;
export type WatchlistRow = typeof watchlist.$inferSelect;
export type FeedbackRow = typeof feedback.$inferSelect;
export type FeedbackVoteRow = typeof feedbackVote.$inferSelect;

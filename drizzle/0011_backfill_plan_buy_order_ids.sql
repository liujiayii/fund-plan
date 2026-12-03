-- 只修复旧版「录入本期」的冻结归属，不改变金额、余额、订单状态或份额。
-- 旧导入在同一原子 batch 内交替写订单/冻结，故双方 id 升序能恢复组内次序。
-- 必须同时匹配用户、固定下单时刻、期次、基金、确认日及原始金额；组内数量
-- 不相等或备注不是严格模板时全部保留 NULL，留待人工核查，绝不按同额猜配。
-- 迁移先于新 Worker 上线，旧版改单仍可能只写完差额、尚未更新订单金额。
-- 所以预部署只处理从未改单的订单；新版周期补扫仅切换下面的策略值，且用
-- 首笔改单备注的不可变原额作锚点，绝不直接相信 current + SUM(amend)。
WITH
policy AS (SELECT 0 AS allow_amended),
raw_freezes AS (
  SELECT id, user_id, created_at, amount, note,
    substr(note, 6, 10) AS period_date,
    substr(note, -23, 6) AS fund_code,
    substr(note, -13, 10) AS confirm_date,
    substr(note, 19, instr(note, ' 笔：申购 ') - 19) AS ordinal
  FROM transactions
  WHERE order_id IS NULL AND type = 'buy' AND amount < 0
    AND substr(note, 1, 5) = '计划导入 '
    AND substr(note, 16, 3) = ' 第 '
    AND instr(note, ' 笔：申购 ') > 19
    AND length(note) > instr(note, ' 笔：申购 ') + 29
    AND substr(note, -24, 1) = '（'
    AND substr(note, -17, 4) = '），待 '
    AND substr(note, -3) = ' 确认'
),
parsed_freezes AS (
  SELECT *,
    substr(ordinal, 1, instr(ordinal, '/') - 1) AS item_no,
    substr(ordinal, instr(ordinal, '/') + 1) AS item_count
  FROM raw_freezes
),
valid_freezes AS (
  SELECT * FROM parsed_freezes
  WHERE period_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
    AND confirm_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
    AND fund_code GLOB '[0-9][0-9][0-9][0-9][0-9][0-9]'
    AND created_at = unixepoch(period_date || 'T13:30:00+08:00') * 1000
    AND CAST(CAST(item_no AS INTEGER) AS TEXT) = item_no
    AND CAST(CAST(item_count AS INTEGER) AS TEXT) = item_count
    AND CAST(item_no AS INTEGER) BETWEEN 1 AND CAST(item_count AS INTEGER)
    AND CAST(item_count AS INTEGER) BETWEEN 1 AND 40
),
amend_totals AS (
  SELECT order_id, user_id, min(id) AS first_id, sum(amount) AS delta
  FROM transactions WHERE type = 'amend'
  GROUP BY order_id, user_id
),
amend_text AS (
  SELECT a.order_id, a.user_id, t.amount,
    substr(t.note, instr(t.note, '（' || o.fund_code || '） ') + 9) AS amounts
  FROM amend_totals a
  JOIN transactions t ON t.id = a.first_id
  JOIN orders o ON o.id = a.order_id AND o.user_id = a.user_id
  WHERE substr(t.note, 1, 6) = '改单：申购 '
    AND instr(t.note, '（' || o.fund_code || '） ') > 6
    AND substr(t.note, -2) = ' 元'
),
amend_amount_text AS (
  SELECT *,
    substr(amounts, 1, instr(amounts, ' 元 → ') - 1) AS original_text,
    substr(amounts, instr(amounts, ' 元 → ') + 5,
      length(amounts) - instr(amounts, ' 元 → ') - 6) AS changed_text
  FROM amend_text WHERE instr(amounts, ' 元 → ') > 1
),
amend_amounts AS (
  -- 去掉固定的小数点再转整数，不能用 REAL 或 *100 进行浮点金额换算。
  SELECT *, CAST(replace(original_text, '.', '') AS INTEGER) AS original_amount,
    CAST(replace(changed_text, '.', '') AS INTEGER) AS changed_amount
  FROM amend_amount_text
),
valid_amend_origins AS (
  SELECT order_id, user_id, original_amount FROM amend_amounts
  WHERE original_amount BETWEEN 1 AND 1000000000
    AND changed_amount BETWEEN 1 AND 9007199254740991
    -- 双向规范化校验拒绝科学计数法、额外小数、前导零及混入的非数字字符。
    AND original_text = CAST(original_amount / 100 AS TEXT) || '.'
      || substr('00' || CAST(original_amount % 100 AS TEXT), -2)
    AND changed_text = CAST(changed_amount / 100 AS TEXT) || '.'
      || substr('00' || CAST(changed_amount % 100 AS TEXT), -2)
    AND original_amount - changed_amount = amount
),
legacy_orders AS (
  SELECT o.id, o.user_id, o.created_at, o.place_date, o.confirm_date, o.fund_code, o.status,
    CASE WHEN a.first_id IS NULL THEN o.amount ELSE anchor.original_amount END AS original_amount
  FROM orders o
  CROSS JOIN policy
  LEFT JOIN amend_totals a ON a.order_id = o.id AND a.user_id = o.user_id
  LEFT JOIN valid_amend_origins anchor ON anchor.order_id = o.id AND anchor.user_id = o.user_id
  WHERE o.side = 'buy' AND o.source = 'manual' AND o.amount > 0
    AND o.created_at = unixepoch(o.place_date || 'T13:30:00+08:00') * 1000
    AND (a.first_id IS NULL OR (
      policy.allow_amended = 1
      -- 旧版两步窗口不满足恒等式时只等待；即使误算值碰巧等于别单原额也不换绑。
      AND anchor.original_amount = o.amount + a.delta
    ))
    AND NOT EXISTS (
      SELECT 1 FROM transactions t
      WHERE t.order_id = o.id AND t.user_id = o.user_id AND t.type = 'buy' AND t.amount < 0
    )
),
ranked_orders AS (
  SELECT *,
    row_number() OVER (
      PARTITION BY user_id, created_at, place_date, confirm_date, fund_code, original_amount ORDER BY id
    ) AS group_rank,
    count(*) OVER (
      PARTITION BY user_id, created_at, place_date, confirm_date, fund_code, original_amount
    ) AS group_count
  FROM legacy_orders
),
ranked_freezes AS (
  SELECT *,
    row_number() OVER (
      PARTITION BY user_id, created_at, period_date, confirm_date, fund_code, amount ORDER BY id
    ) AS group_rank,
    count(*) OVER (
      PARTITION BY user_id, created_at, period_date, confirm_date, fund_code, amount
    ) AS group_count
  FROM valid_freezes
),
-- 固化修复前的排名：UPDATE 逐行改 order_id 时不得让后续行重算候选集合。
matches AS MATERIALIZED (
  SELECT t.id AS transaction_id, o.id AS order_id
  FROM ranked_freezes t JOIN ranked_orders o
    ON t.user_id = o.user_id AND t.created_at = o.created_at
    AND t.period_date = o.place_date AND t.confirm_date = o.confirm_date
    AND t.fund_code = o.fund_code AND -t.amount = o.original_amount
    AND t.group_rank = o.group_rank AND t.group_count = o.group_count
  -- 已确认/撤销订单只参与组内排序，修复范围限定为仍需要撮合/退款的旧单。
  WHERE o.status = 'pending'
)
UPDATE transactions
SET order_id = (SELECT m.order_id FROM matches m WHERE m.transaction_id = transactions.id)
WHERE order_id IS NULL AND id IN (SELECT transaction_id FROM matches);

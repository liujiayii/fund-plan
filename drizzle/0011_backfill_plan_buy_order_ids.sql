-- 只修复旧版「录入本期」的冻结归属，不改变金额、余额、订单状态或份额。
-- 旧导入在同一原子 batch 内交替写订单/冻结，故双方 id 升序能恢复组内次序。
-- 必须同时匹配用户、固定下单时刻、期次、基金、确认日及原始金额；组内数量
-- 不相等或备注不是严格模板时全部保留 NULL，留待人工核查，绝不按同额猜配。
WITH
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
legacy_orders AS (
  SELECT o.id, o.user_id, o.created_at, o.place_date, o.confirm_date, o.fund_code, o.status,
    -- 改单流水金额是差额的相反数：当前金额 + Σ改单流水 = 初始冻结金额。
    o.amount + coalesce((
      SELECT sum(t.amount) FROM transactions t
      WHERE t.order_id = o.id AND t.user_id = o.user_id AND t.type = 'amend'
    ), 0) AS original_amount
  FROM orders o
  WHERE o.side = 'buy' AND o.source = 'manual' AND o.amount > 0
    AND o.created_at = unixepoch(o.place_date || 'T13:30:00+08:00') * 1000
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

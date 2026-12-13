/**
 * Oracle Database 23ai で書ける SELECT・UPDATE・DELETE の書き方を、SQL Language Reference の構文から 1 つずつ拾った見本。
 * npm run check:oracle が、本物の Oracle で構文の誤りにならないことと、このツールが「構文を解釈できません」のように
 * 正しい SQL を直すよう案内しないこと（読めないなら未対応と書くこと）を確かめる。
 * 結果の行は確かめないので、表と列は t1・o・p と a・b・c・k・v・id を使う
 */
export interface SyntaxSample {
  name: string;
  sql: string;
}

export const SYNTAX_SAMPLES: readonly SyntaxSample[] = [
  // SELECT の句
  { name: 'FROM の無い SELECT（23ai）', sql: 'SELECT 1 + 1' },
  { name: 'FROM DUAL', sql: 'SELECT SYSDATE FROM DUAL' },
  { name: 'DISTINCT と UNIQUE', sql: 'SELECT UNIQUE a FROM t1' },
  { name: 'ヒント', sql: 'SELECT /*+ FULL(t1) */ a FROM t1' },
  { name: 'FETCH FIRST … ROWS ONLY', sql: 'SELECT a FROM t1 ORDER BY a FETCH FIRST 5 ROWS ONLY' },
  { name: 'OFFSET … FETCH NEXT … WITH TIES', sql: 'SELECT a FROM t1 ORDER BY a OFFSET 10 ROWS FETCH NEXT 5 ROWS WITH TIES' },
  { name: 'FETCH FIRST … PERCENT', sql: 'SELECT a FROM t1 ORDER BY a FETCH FIRST 10 PERCENT ROWS ONLY' },
  { name: 'ORDER BY … NULLS FIRST', sql: 'SELECT a FROM t1 ORDER BY a DESC NULLS FIRST' },
  { name: 'FOR UPDATE OF 列 NOWAIT', sql: 'SELECT a FROM t1 WHERE id = 1 FOR UPDATE OF a NOWAIT' },
  { name: 'FOR UPDATE WAIT', sql: 'SELECT a FROM t1 WHERE id = 1 FOR UPDATE WAIT 5' },
  { name: 'FOR UPDATE SKIP LOCKED', sql: 'SELECT a FROM t1 WHERE id = 1 FOR UPDATE SKIP LOCKED' },
  { name: 'GROUP BY ROLLUP', sql: 'SELECT a, b, SUM(c) FROM t1 GROUP BY ROLLUP (a, b)' },
  { name: 'GROUP BY CUBE と GROUPING', sql: 'SELECT a, GROUPING(a), SUM(c) FROM t1 GROUP BY CUBE (a)' },
  { name: 'ROWNUM', sql: 'SELECT a FROM t1 WHERE ROWNUM <= 10' },
  { name: 'ROWID', sql: 'SELECT ROWID, a FROM t1' },
  // 結合
  { name: 'USING の結合', sql: 'SELECT * FROM t1 JOIN o USING (a)' },
  { name: 'FULL OUTER JOIN', sql: 'SELECT * FROM t1 FULL OUTER JOIN o ON o.a = t1.a' },
  { name: '(+) の外部結合', sql: 'SELECT * FROM t1, o WHERE o.a(+) = t1.a' },
  { name: '括弧で囲んだ結合', sql: 'SELECT * FROM t1 JOIN (o JOIN p ON p.a = o.a) ON o.a = t1.a' },
  { name: 'LATERAL の派生テーブル', sql: 'SELECT * FROM t1, LATERAL (SELECT o.b FROM o WHERE o.a = t1.a) x' },
  { name: 'SAMPLE 句', sql: 'SELECT a FROM t1 SAMPLE (10)' },
  { name: 'AS OF TIMESTAMP（フラッシュバック問い合わせ）', sql: 'SELECT a FROM t1 AS OF TIMESTAMP SYSTIMESTAMP - INTERVAL \'1\' MINUTE' },
  { name: 'PARTITION の指定', sql: 'SELECT a FROM t1 PARTITION (p0)' },
  // 階層問い合わせ
  { name: 'CONNECT BY と START WITH', sql: 'SELECT id, LEVEL FROM t1 START WITH a IS NULL CONNECT BY PRIOR id = a' },
  { name: 'CONNECT BY NOCYCLE と SYS_CONNECT_BY_PATH', sql: "SELECT SYS_CONNECT_BY_PATH(id, '/') FROM t1 CONNECT BY NOCYCLE PRIOR id = a" },
  { name: 'CONNECT_BY_ROOT と ORDER SIBLINGS BY', sql: 'SELECT CONNECT_BY_ROOT id, id FROM t1 START WITH a IS NULL CONNECT BY PRIOR id = a ORDER SIBLINGS BY id' },
  // サブクエリと WITH
  { name: 'WITH の再帰（列の名前）', sql: 'WITH r (n) AS (SELECT 1 FROM DUAL UNION ALL SELECT n + 1 FROM r WHERE n < 5) SELECT n FROM r' },
  { name: '行の値の IN', sql: 'SELECT * FROM t1 WHERE (a, b) IN ((1, 2), (3, 4))' },
  { name: 'ALL のサブクエリ', sql: 'SELECT * FROM t1 WHERE a > ALL (SELECT a FROM o)' },
  { name: 'ANY の値の並び', sql: 'SELECT * FROM t1 WHERE a = ANY (1, 2, 3)' },
  { name: '行のサブクエリの比較', sql: 'SELECT * FROM t1 WHERE (a, b) = (SELECT a, b FROM o WHERE id = 1)' },
  // 集合演算
  { name: 'MINUS', sql: 'SELECT a FROM t1 MINUS SELECT a FROM o' },
  { name: 'EXCEPT（23ai）', sql: 'SELECT a FROM t1 EXCEPT SELECT a FROM o' },
  { name: 'INTERSECT', sql: 'SELECT a FROM t1 INTERSECT SELECT a FROM o' },
  // 式と関数
  { name: '|| の連結', sql: "SELECT a || '-' || b FROM t1" },
  { name: 'DECODE と NVL と NVL2', sql: "SELECT DECODE(a, 1, 'x', 'y'), NVL(b, 0), NVL2(c, 1, 0) FROM t1" },
  { name: 'CASE の 2 つの形', sql: "SELECT CASE a WHEN 1 THEN 'x' ELSE 'y' END, CASE WHEN b > 1 THEN 1 END FROM t1" },
  { name: 'CAST', sql: 'SELECT CAST(a AS VARCHAR2(10)) FROM t1' },
  { name: '日付と時刻のリテラル', sql: "SELECT DATE '2024-01-01', TIMESTAMP '2024-01-01 10:00:00' FROM t1" },
  { name: 'INTERVAL のリテラル', sql: "SELECT SYSDATE + INTERVAL '1' DAY FROM t1" },
  { name: '代替引用符の文字列', sql: "SELECT q'[it's]' FROM t1" },
  { name: '各国語の文字列', sql: "SELECT N'ア' FROM t1" },
  { name: '各国語の代替引用符の文字列', sql: "SELECT nq'{it's}' FROM t1" },
  { name: '文字列の後ろの COLLATE', sql: "SELECT * FROM t1 WHERE c = 'a' COLLATE BINARY_CI" },
  { name: 'EXTRACT', sql: 'SELECT EXTRACT(YEAR FROM SYSDATE) FROM t1' },
  { name: 'TRIM の LEADING', sql: "SELECT TRIM(LEADING 'x' FROM c) FROM t1" },
  { name: 'LIKE … ESCAPE', sql: "SELECT * FROM t1 WHERE c LIKE 'a!%%' ESCAPE '!'" },
  { name: 'REGEXP_LIKE', sql: "SELECT * FROM t1 WHERE REGEXP_LIKE(c, '^a')" },
  { name: 'IS NOT NULL と BETWEEN', sql: 'SELECT * FROM t1 WHERE a IS NOT NULL AND b BETWEEN 1 AND 5' },
  { name: 'LISTAGG … WITHIN GROUP', sql: "SELECT LISTAGG(a, ',') WITHIN GROUP (ORDER BY a) FROM t1" },
  { name: 'KEEP (DENSE_RANK FIRST …)', sql: 'SELECT MAX(a) KEEP (DENSE_RANK FIRST ORDER BY b) FROM t1' },
  { name: '分析関数のウィンドウ枠', sql: 'SELECT a, SUM(b) OVER (PARTITION BY c ORDER BY id ROWS BETWEEN 2 PRECEDING AND CURRENT ROW) FROM t1' },
  { name: 'RATIO_TO_REPORT', sql: 'SELECT a, RATIO_TO_REPORT(b) OVER () FROM t1' },
  { name: 'FROM DUAL の EXISTS のサブクエリ', sql: 'SELECT 1 FROM DUAL WHERE EXISTS (SELECT a FROM t1)' },
  { name: 'IS JSON', sql: 'SELECT * FROM t1 WHERE c IS JSON' },
  { name: 'JSON_VALUE', sql: "SELECT JSON_VALUE(c, '$.x') FROM t1" },
  { name: '式の別名の AS 省略', sql: 'SELECT a + 1 x FROM t1' },
  { name: '-- と /* */ のコメント', sql: 'SELECT a -- first\n, b /* second */ FROM t1' },
  // UPDATE・DELETE
  { name: 'UPDATE の SET の DEFAULT', sql: 'UPDATE t1 SET a = DEFAULT WHERE id = 1' },
  { name: 'UPDATE の列の組への代入', sql: 'UPDATE t1 SET (a, b) = (SELECT a, b FROM o WHERE o.id = t1.id)' },
  { name: 'UPDATE の表の別名', sql: 'UPDATE t1 x SET x.a = 1 WHERE x.id = 1' },
  { name: 'UPDATE の対象のサブクエリ', sql: 'UPDATE (SELECT a FROM t1 WHERE id = 1) SET a = 2' },
  { name: 'DELETE の FROM 省略', sql: 'DELETE t1 WHERE a = 1' },
  { name: 'DELETE の対象のサブクエリ', sql: 'DELETE FROM (SELECT * FROM t1 WHERE a = 1)' },
  { name: 'DELETE のヒントと別名', sql: 'DELETE /*+ FULL(x) */ FROM t1 x WHERE x.a = 1' },
];

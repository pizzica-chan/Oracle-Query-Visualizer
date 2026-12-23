import { describe, expect, it } from 'vitest';
import { formatKeywordText } from './keyword-forms';
import { parseOracleQuery } from './parser';
import type { ParsedQuery } from './types';

function parse(sql: string): ParsedQuery {
  const result = parseOracleQuery(sql);
  if (!result.success) throw new Error(`${result.error.message}: ${sql}`);
  return result.query;
}

/** 書いたとおりに表示する式。SQL パーサー（MySQL ビルド）がそのままでは読めないか、違う値として読むもの */
const EXPRESSIONS = [
  // 数値
  '1e3',
  '1E-3',
  '.5',
  '1.',
  '1.5f',
  '1.5e3d',
  '0.12345678901234567890',
  // 型の指定
  'CAST(a AS VARCHAR2(10 CHAR))',
  'CAST(a AS NUMBER(*,2))',
  'CAST(a AS TIMESTAMP(3) WITH LOCAL TIME ZONE)',
  'CAST(a AS INTERVAL DAY(3) TO SECOND(2))',
  "CAST(a AS DATE DEFAULT NULL ON CONVERSION ERROR, 'YYYY-MM-DD')",
  'CAST(a AS s.my_type)',
  "TO_NUMBER(a DEFAULT 0 ON CONVERSION ERROR, '999')",
  'VALIDATE_CONVERSION(a AS NUMBER)',
  'TREAT(a AS s.t)',
  'CHR(65 USING NCHAR_CS)',
  // 日時
  "INTERVAL '1-2' YEAR TO MONTH",
  "INTERVAL '1' DAY(3)",
  "a AT TIME ZONE 'UTC'",
  'FROM_TZ(a, b.c) AT LOCAL',
  "(a AT TIME ZONE 'UTC' - b) DAY TO SECOND",
  'EXTRACT(TIMEZONE_REGION FROM a)',
  // JSON と XML
  "JSON_VALUE(a, '$.x' RETURNING NUMBER DEFAULT 0 ON ERROR)",
  "JSON_QUERY(a, '$.x' WITH WRAPPER)",
  "JSON_OBJECT(KEY 'a' VALUE b + 1, 'c' : d ABSENT ON NULL)",
  "JSON_OBJECT('k' VALUE JSON_ARRAYAGG(a ORDER BY b DESC NULLS LAST RETURNING CLOB))",
  "XMLAGG(XMLELEMENT(\"e\", a || ',') ORDER BY b).EXTRACT('//text()').getClobVal()",
  // 集約と分析
  "LISTAGG(DISTINCT a, ',' ON OVERFLOW TRUNCATE '...' WITH COUNT) WITHIN GROUP (ORDER BY a)",
  'LAG(a, 1, 0) IGNORE NULLS OVER (ORDER BY b)',
  'FIRST_VALUE(a RESPECT NULLS) OVER (ORDER BY b)',
  'NTH_VALUE(a, 2) FROM LAST IGNORE NULLS OVER (PARTITION BY c ORDER BY b)',
  "NVL(SUM(a) OVER (ORDER BY b RANGE BETWEEN INTERVAL '1' DAY PRECEDING AND CURRENT ROW EXCLUDE TIES), 0)",
  // そのほか
  'CASE (a + 1) WHEN 1 THEN 2 END',
  'pkg.fn(P => a, Q => .5)',
  ':1',
  "CASE WHEN a IN (b || c, d || 'x', e) THEN 1 END",
];

describe('式の中に語の入る書き方と値', () => {
  it.each(EXPRESSIONS)('列を書いたとおりに表示する: %s', (expression) => {
    expect(parse(`SELECT ${expression} AS q FROM t`).columns[0]!.expression).toBe(expression);
  });

  it.each(EXPRESSIONS.filter((e) => !/OVER/.test(e)))('条件の範囲は SQL に書いた条件と同じ: %s', (expression) => {
    const sql = `SELECT 1 FROM t WHERE ${expression} = x AND y = 1`;
    const where = parse(sql).where!;
    const [first, second] = where.children!;
    expect(first!.label).toBe(`${expression} = x`);
    expect(sql.slice(second!.sourceSpan!.start, second!.sourceSpan!.end)).toBe('y = 1');
    if (first!.sourceSpan) expect(`${expression} = x`).toContain(sql.slice(first!.sourceSpan.start, first!.sourceSpan.end));
  });

  it('語と同じ名前の列と関数は、語として読まない', () => {
    const query = parse('SELECT value, key, at, format, zone, day FROM t WHERE value(key) = 1 AND nulls = 2');
    expect(query.columns.map((c) => c.expression)).toEqual(['value', 'key', 'at', 'format', 'zone', 'day']);
  });

  it('中の表の参照を、別名の表示に使える', () => {
    const query = parse("SELECT 1 FROM emp e JOIN dept d ON JSON_VALUE(d.doc, '$.id' RETURNING NUMBER) = CAST(e.dept_id AS NUMBER(*,0))");
    expect(query.joins[0]!.exprs?.condition?.refs.map((r) => r.name)).toEqual(['d', 'e']);
  });

  it('桁の多い数値は、桁を変えずに表示する', () => {
    const query = parse('SELECT -9007199254740993, -12345678901234567890.5 FROM t');
    expect(query.columns.map((c) => c.expression.replace(/\s/g, ''))).toEqual(['-9007199254740993', '-12345678901234567890.5']);
  });

  it('語の間の空白とコメントを 1 つの空白にそろえ、語は大文字、「.」でつないだ名前は書いたままにする', () => {
    expect(formatKeywordText(' as /* 型 */ timestamp ( 3 ) with\n time  zone )', true, false)).toBe(' AS TIMESTAMP(3) WITH TIME ZONE)');
    expect(formatKeywordText('as hr.addr_t', true, true)).toBe(' AS hr.addr_t ');
  });
});

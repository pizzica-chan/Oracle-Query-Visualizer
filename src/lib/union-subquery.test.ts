import { describe, expect, it } from 'vitest';
import { assertParseInvariants } from './fixtures/parse-invariants';
import { collectConditionTypes, findCondition } from './fixtures/sql-cases';
import {
  parseOracleQuery,
  UNION_SAMPLE_SQL,
  SAMPLE_SQL,
  UPDATE_SAMPLE_SQL,
  DELETE_SAMPLE_SQL,
} from './parser';
import { collectAllNestedQueries, collectSubqueriesExcludingUnionBranches, countNestedItems, hasUnion } from './query-utils';

describe('UNION / サブクエリ', () => {
  it('UNION_SAMPLE_SQL を全ブランチ解析する', () => {
    const result = parseOracleQuery(UNION_SAMPLE_SQL);
    expect(result.success).toBe(true);
    if (!result.success) return;

    expect(hasUnion(result.query)).toBe(true);
    expect(result.query.unionBranches?.length).toBe(3);
    expect(result.query.unionBranches?.[1]?.operator).toBe('UNION ALL');
    expect(result.query.unionBranches?.[2]?.operator).toBe('MINUS');
    expect(() => assertParseInvariants(result.query)).not.toThrow();
  });

  it('各 UNION ブランチは独立した ParsedQuery を持つ', () => {
    const result = parseOracleQuery(UNION_SAMPLE_SQL);
    expect(result.success).toBe(true);
    if (!result.success) return;

    const branches = result.query.unionBranches ?? [];
    const tableSets = branches.map((b) => b.query.tables.map((t) => t.table).join(','));
    expect(tableSets[0]).toBe('users,orders,order_items,products');
    expect(tableSets[1]).toContain('archived_users');
    expect(tableSets[2]).toContain('guest_users');
    expect(branches[0]?.query.joins.length).toBeGreaterThanOrEqual(3);
    expect(branches[1]?.query.tables.some((t) => t.isDerived)).toBe(true);
    expect(new Set(branches.map((b) => b.id)).size).toBe(3);
  });

  it('IN (SELECT ...) のサブクエリを展開する', () => {
    const result = parseOracleQuery(
      'SELECT id FROM users u WHERE u.id IN (SELECT user_id FROM orders WHERE total > 100)',
    );
    expect(result.success).toBe(true);
    if (!result.success) return;

    const inNode = findCondition(result.query.where, (n) => n.type === 'in');
    expect(inNode?.nestedQuery).toBeDefined();
    expect(inNode?.nestedQuery?.tables[0]?.table).toBe('orders');
    expect(inNode?.nestedQuery?.where).toBeDefined();
  });

  it('NOT IN (SELECT ...) のサブクエリを展開する', () => {
    const result = parseOracleQuery(
      'SELECT id FROM users WHERE id NOT IN (SELECT user_id FROM banned_users)',
    );
    expect(result.success).toBe(true);
    if (!result.success) return;

    const inNode = findCondition(
      result.query.where,
      (n) => n.type === 'in' && n.operator === 'NOT IN',
    );
    expect(inNode?.nestedQuery?.tables[0]?.table).toBe('banned_users');
  });

  it('EXISTS サブクエリを展開する', () => {
    const result = parseOracleQuery(
      'SELECT id FROM users u WHERE EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id)',
    );
    expect(result.success).toBe(true);
    if (!result.success) return;

    const nested = collectAllNestedQueries(result.query);
    expect(nested.length).toBeGreaterThanOrEqual(1);
    expect(nested.some((q) => q.tables.some((t) => t.table === 'orders'))).toBe(true);
  });

  it('NOT EXISTS サブクエリを展開する', () => {
    const result = parseOracleQuery(
      'SELECT id FROM users u WHERE NOT EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id)',
    );
    expect(result.success).toBe(true);
    if (!result.success) return;

    const ex = findCondition(
      result.query.where,
      (n) => n.type === 'exists' && n.label.toUpperCase().includes('NOT'),
    );
    expect(ex?.nestedQuery?.tables[0]?.table).toBe('orders');
  });

  it('スカラー比較サブクエリを展開する', () => {
    const result = parseOracleQuery(
      'SELECT id FROM users WHERE score = (SELECT MAX(score) FROM users)',
    );
    expect(result.success).toBe(true);
    if (!result.success) return;

    const sq = findCondition(result.query.where, (n) => n.type === 'subquery');
    expect(sq?.operator).toBe('=');
    expect(sq?.nestedQuery?.columns.some((c) => c.expression.includes('MAX'))).toBe(true);
  });

  it('派生テーブルを展開する', () => {
    const result = parseOracleQuery(
      'SELECT * FROM (SELECT id FROM users) t JOIN orders o ON o.uid = t.id',
    );
    expect(result.success).toBe(true);
    if (!result.success) return;

    const derived = result.query.tables.find((t) => t.isDerived);
    expect(derived).toBeDefined();
    expect(derived?.derivedQuery?.tables[0]?.table).toBe('users');
    expect(result.query.joins).toHaveLength(1);
  });

  it('UNION ブランチ内の NOT EXISTS も収集する', () => {
    const result = parseOracleQuery(UNION_SAMPLE_SQL);
    expect(result.success).toBe(true);
    if (!result.success) return;

    const nested = collectAllNestedQueries(result.query);
    expect(nested.some((q) => q.tables.some((t) => t.table === 'orders'))).toBe(true);

    const branch2 = result.query.unionBranches?.[2]?.query;
    expect(collectConditionTypes(branch2?.where)).toContain('exists');
  });

  it('全サンプル SQL が UNION/サブクエリ検出可能', () => {
    const samples = [
      { sql: SAMPLE_SQL, expectUnion: false, expectSubqueries: true },
      { sql: UPDATE_SAMPLE_SQL, expectUnion: false, expectSubqueries: false },
      { sql: DELETE_SAMPLE_SQL, expectUnion: false, expectSubqueries: false },
      { sql: UNION_SAMPLE_SQL, expectUnion: true, expectSubqueries: true },
    ];

    for (const { sql, expectUnion, expectSubqueries } of samples) {
      const result = parseOracleQuery(sql);
      expect(result.success).toBe(true);
      if (!result.success) continue;
      expect(hasUnion(result.query)).toBe(expectUnion);
      if (expectSubqueries) {
        expect(collectAllNestedQueries(result.query).length).toBeGreaterThan(0);
      }
      expect(() => assertParseInvariants(result.query)).not.toThrow();
    }
  });

  it('countNestedItems が UNION サンプルで正しい数を返す', () => {
    const result = parseOracleQuery(UNION_SAMPLE_SQL);
    expect(result.success).toBe(true);
    if (!result.success) return;

    const { unions, subqueries } = countNestedItems(result.query);
    expect(unions).toBe(3);
    expect(subqueries).toBeGreaterThanOrEqual(1);
  });
});

describe('UNION のサブクエリの要約', () => {
  function whereLabel(sql: string): string {
    const result = parseOracleQuery(sql);
    if (!result.success) throw new Error(result.error.message);
    return result.query.where!.label;
  }

  it('IN のサブクエリが UNION ALL なら、2 本目のブランチの表も要約に出す', () => {
    expect(
      whereLabel('SELECT id FROM users WHERE id IN (SELECT user_id FROM orders UNION ALL SELECT user_id FROM returns WHERE kind = 1)'),
    ).toBe('id IN (SELECT 1列 FROM orders UNION ALL SELECT 1列 FROM returns)');
  });

  it('3 本のブランチと、演算子の違い（UNION・MINUS）をそのまま出す', () => {
    expect(
      whereLabel('SELECT id FROM users WHERE id IN (SELECT a FROM x UNION SELECT b FROM y MINUS SELECT c FROM z)'),
    ).toBe('id IN (SELECT 1列 FROM x UNION SELECT 1列 FROM y MINUS SELECT 1列 FROM z)');
  });

  it('EXISTS・NOT IN と、SELECT 列のサブクエリでも、2 本目のブランチを出す', () => {
    expect(whereLabel('SELECT 1 FROM t WHERE EXISTS (SELECT 1 FROM a UNION SELECT 1 FROM b)')).toContain('UNION SELECT 1列 FROM b');
    expect(whereLabel('SELECT 1 FROM t WHERE x NOT IN (SELECT v FROM a UNION ALL SELECT w FROM b)')).toContain('UNION ALL SELECT 1列 FROM b');
    const select = parseOracleQuery('SELECT (SELECT MAX(v) FROM (SELECT v FROM a UNION SELECT w FROM b)) AS x, (SELECT 1 FROM a UNION SELECT 2 FROM DUAL) AS y FROM t');
    if (!select.success) throw new Error(select.error.message);
    expect(select.query.columns[1]!.expression).toContain('UNION SELECT 1列 FROM DUAL');
  });

  it('UNION でないサブクエリの要約は変わらない', () => {
    expect(whereLabel('SELECT id FROM users WHERE id IN (SELECT user_id FROM orders o JOIN items i ON i.id = o.item_id)')).toBe(
      'id IN (SELECT 1列 FROM orders)',
    );
  });
});

describe('括弧で囲んだ SELECT の集合演算を、さらに括弧の中に書いた形', () => {
  function errorOf(sql: string) {
    const result = parseOracleQuery(sql);
    if (result.success) throw new Error(`解析できてしまった: ${sql}`);
    return result.error;
  }

  /** 解析結果の中の集合演算を、`x UNION y LIMIT 1` の形の文字列にする。ブランチごとの行数の制限は括弧で囲む */
  function setOperationsOf(sql: string): string[] {
    const result = parseOracleQuery(sql);
    if (!result.success) throw new Error(`${sql}\n${result.error.message}`);
    const queries = [result.query, ...collectSubqueriesExcludingUnionBranches(result.query)];
    return queries.filter(hasUnion).map((query) => {
      const branches = query.unionBranches!.map(({ operator, query: branch }) => {
        const name = branch.tables[0]!.table + (branch.limit ? `(${branch.limit})` : '');
        return operator ? `${operator} ${name}` : name;
      });
      return branches.join(' ') + (query.limit ? ` LIMIT ${query.limit}` : '');
    });
  }

  it.each([
    ['SELECT id FROM users WHERE id IN ((SELECT a FROM x) UNION (SELECT b FROM y))', 'x UNION y'],
    ['SELECT id FROM users WHERE id NOT IN ((SELECT a FROM x) UNION ALL (SELECT b FROM y))', 'x UNION ALL y'],
    ['SELECT id FROM users WHERE id = ANY ((SELECT a FROM x) UNION (SELECT b FROM y))', 'x UNION y'],
    ['UPDATE users SET v = ((SELECT a FROM x) INTERSECT (SELECT b FROM y))', 'x INTERSECT y'],
    ['DELETE FROM users WHERE id IN ((SELECT a FROM x) MINUS (SELECT b FROM y))', 'x MINUS y'],
    ['SELECT * FROM t LEFT JOIN (((SELECT a FROM x) UNION (SELECT b FROM y))) d ON d.a = t.a', 'x UNION y'],
    ['SELECT a FROM x UNION (SELECT b FROM y)', 'x UNION y'],
    ['SELECT a FROM x UNION (SELECT b FROM y FETCH FIRST 1 ROWS ONLY) UNION ALL SELECT c FROM z FETCH FIRST 5 ROWS ONLY', 'x UNION y(1) UNION ALL z LIMIT 5'],
    ['(SELECT a FROM x UNION SELECT b FROM y) MINUS SELECT c FROM z', 'x UNION y MINUS z'],
    ['(SELECT a FROM x UNION SELECT b FROM y) INTERSECT SELECT c FROM z', 'x UNION y INTERSECT z'],
    ['SELECT a FROM x UNION ALL (SELECT b FROM y UNION ALL SELECT c FROM z)', 'x UNION ALL y UNION ALL z'],
    ['WITH c AS (SELECT 1 AS a FROM dual) (SELECT a FROM c) UNION (SELECT b FROM y) FETCH FIRST 3 ROWS ONLY', 'c UNION y LIMIT 3'],
    ['WITH c AS (SELECT a FROM x UNION (SELECT b FROM y)) SELECT * FROM c', 'x UNION y'],
  ])('結果の変わらない括弧を外して、すべてのブランチを読む: %s', (sql, expected) => {
    expect(setOperationsOf(sql)).toContain(expected);
  });

  it.each([
    'SELECT a FROM x UNION (SELECT b FROM y UNION ALL SELECT c FROM z)',
    'SELECT a FROM x MINUS (SELECT b FROM y MINUS SELECT c FROM z)',
    'SELECT a FROM x INTERSECT (SELECT b FROM y UNION SELECT c FROM z)',
    'SELECT a FROM x UNION (SELECT b FROM y INTERSECT SELECT c FROM z)',
  ])('外すと結果の変わる括弧は外さず、未対応と書く: %s', (sql) => {
    expect(errorOf(sql).message).toContain('括弧の中で集合演算をまとめる書き方');
  });

  it('行数の制限のあるブランチの括弧は外さず、未対応と書いて演算子の語を指す', () => {
    const sql = 'SELECT id FROM users WHERE id IN ((SELECT a FROM x FETCH FIRST 1 ROWS ONLY) UNION ALL (SELECT b FROM y))';
    const error = errorOf(sql);
    expect(error.message).toContain('には対応していません');
    expect(sql.slice(error.span!.start, error.span!.end)).toBe('UNION ALL');
  });

  it('パーサーが読める形（EXISTS、括弧 1 組の派生テーブル）は、そのまま解析する', () => {
    for (const sql of [
      'SELECT id FROM users WHERE EXISTS ((SELECT a FROM x) UNION (SELECT b FROM y))',
      'SELECT * FROM ((SELECT a FROM x) UNION (SELECT b FROM y)) d',
    ]) {
      expect(parseOracleQuery(sql).success, sql).toBe(true);
    }
  });
});

describe('括弧の無い集合演算を、括弧 2 組以上で囲んだ形', () => {
  function derivedOf(sql: string) {
    const result = parseOracleQuery(sql);
    if (!result.success) throw new Error(`${sql}\n${result.error.message}`);
    const derived = result.query.tables.find((table) => table.derivedQuery);
    if (!derived) throw new Error(`派生テーブルが無い: ${sql}`);
    return derived;
  }

  it.each([
    ['FROM', 'SELECT * FROM ((SELECT a FROM x UNION SELECT b FROM y)) d'],
    ['括弧 3 組と MINUS', 'SELECT * FROM (((SELECT a FROM x MINUS SELECT b FROM y))) d'],
    ['空白を挟んだ括弧', 'SELECT * FROM ( ( SELECT a FROM x UNION SELECT b FROM y ) ) d WHERE d.a > 1'],
    ['JOIN', 'SELECT * FROM t JOIN ((SELECT a FROM x UNION SELECT b FROM y)) d ON d.a = t.a'],
    ['LEFT JOIN', 'SELECT * FROM t LEFT JOIN ((SELECT a FROM x UNION SELECT b FROM y)) d ON d.a = t.a'],
    ['カンマ結合と UNION ALL', 'SELECT * FROM t, ((SELECT a FROM x UNION ALL SELECT b FROM y)) d'],
  ])('%s: 派生テーブルの 2 本目のブランチの表も読む', (_label, sql) => {
    const derived = derivedOf(sql);
    expect(derived.derivedQuery!.unionBranches).toHaveLength(2);
    expect(derived.derivedQuery!.unionBranches![1]!.query.tables.map((table) => table.table)).toEqual(['y']);
    // 派生テーブルの範囲は、いちばん外側の括弧から別名まで
    expect(sql.slice(derived.sourceSpan!.start, derived.sourceSpan!.end)).toMatch(/^\(\s*\(.*\)\s*\) d$/);
  });

  it('後ろの ORDER BY と FETCH FIRST は、括弧 1 組で書いたときと同じく、集合演算の結果全体に掛かるものとして読む', () => {
    const derived = derivedOf('SELECT * FROM ((SELECT a FROM x UNION SELECT b FROM y) ORDER BY 1 FETCH FIRST 2 ROWS ONLY) d');
    const single = derivedOf('SELECT * FROM (SELECT a FROM x UNION SELECT b FROM y ORDER BY 1 FETCH FIRST 2 ROWS ONLY) d');
    expect(derived.derivedQuery!.unionBranches).toHaveLength(2);
    expect(derived.derivedQuery!.limit).toBe('2');
    expect(derived.derivedQuery!.limit).toBe(single.derivedQuery!.limit);
    expect(derived.derivedQuery!.orderBy.map((item) => item.text)).toEqual(single.derivedQuery!.orderBy.map((item) => item.text));
  });

  it.each([
    ['IN', 'SELECT id FROM users WHERE id IN ((SELECT a FROM x UNION SELECT b FROM y))'],
    ['EXISTS', 'SELECT id FROM users WHERE EXISTS ((SELECT a FROM x UNION SELECT b FROM y))'],
    ['IN と後ろの ORDER BY と FETCH FIRST', 'SELECT id FROM users WHERE id IN ((SELECT a FROM x UNION SELECT b FROM y) ORDER BY 1 FETCH FIRST 3 ROWS ONLY)'],
    ['UPDATE の WHERE', 'UPDATE users SET v = 1 WHERE id IN ((SELECT a FROM x UNION SELECT b FROM y))'],
    ['DELETE の WHERE', 'DELETE FROM users WHERE id IN ((SELECT a FROM x UNION SELECT b FROM y))'],
  ])('式の中の %s でも、2 本目のブランチの表を読む', (_label, sql) => {
    const result = parseOracleQuery(sql);
    if (!result.success) throw new Error(result.error.message);
    expect(result.query.where?.label).toContain('UNION SELECT 1列 FROM y');
  });

  it('WITH の AS の後ろでも、2 本目のブランチの表を読む', () => {
    const result = parseOracleQuery('WITH c AS ((SELECT a FROM x UNION SELECT b FROM y)) SELECT * FROM c');
    if (!result.success) throw new Error(result.error.message);
    expect(result.query.ctes?.[0]?.query?.unionBranches?.[1]?.query.tables.map((table) => table.table)).toEqual(['y']);
  });

  it('関数の引数の括弧（COALESCE((…))）と、文字列の中の括弧は外さない', () => {
    for (const sql of [
      'SELECT COALESCE(((SELECT a FROM x UNION SELECT b FROM y)), 0) FROM t',
      "SELECT * FROM ((SELECT q'[(]' AS a FROM x UNION SELECT b FROM y)) d",
    ]) {
      expect(parseOracleQuery(sql).success, sql).toBe(true);
    }
  });

  it('内側の集合演算が自分の ORDER BY や行数の制限を持ち、後ろにも続くときは、未対応と書く', () => {
    const inner = '(SELECT a FROM x UNION SELECT b FROM y ORDER BY 1 FETCH FIRST 5 ROWS ONLY)';
    const sql = `SELECT * FROM (${inner} ORDER BY 1 FETCH FIRST 2 ROWS ONLY) d`;
    const result = parseOracleQuery(sql);
    if (result.success) throw new Error('解析できてしまった');
    expect(result.error.message).toContain('には対応していません');
    expect(result.error.message).not.toContain('構文を解釈できません');
    expect(sql.slice(result.error.span!.start, result.error.span!.end)).toBe(`(${inner} ORDER BY 1 FETCH FIRST 2 ROWS ONLY)`);
  });
});

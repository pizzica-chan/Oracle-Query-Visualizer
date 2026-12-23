import { describe, expect, it } from 'vitest';
import { applyAliasResolution } from './alias-resolver';
import { collectDisplayedSubqueries } from './displayed-subqueries';
import { analyzeEffectiveInnerJoins } from './join-effective-inner';
import { formatJoinTableLink } from './join-graph-layout';
import { resolveJoinGroupAliases } from './join-group-aliases';
import { parseOracleQuery } from './parser';
import { buildQueryEffect } from './query-effect';
import type { ParsedQuery } from './types';

function parse(sql: string): ParsedQuery {
  const result = parseOracleQuery(sql);
  if (!result.success) throw new Error(result.error.message);
  return result.query;
}

const lines = (query: ParsedQuery): string[] =>
  buildQueryEffect(query, 'japanese').sections.flatMap((section) => section.lines ?? []).map((line) => line.text);
const links = (query: ParsedQuery): string[] => query.joins.map((join) => formatJoinTableLink(join, query.tables));

const GROUPED = 'SELECT a.id, x.k, c.* FROM a LEFT JOIN (b x JOIN c ON x.id = c.bid) ON a.id = x.aid';

describe('括弧でまとめた JOIN', () => {
  it('まとまりを 1 つの表として、結合の説明と図のつながりに出す', () => {
    const query = parse(`${GROUPED} LEFT JOIN d ON d.id = c.did`);
    expect(links(query)).toEqual(['a → (x JOIN c)', '(x JOIN c) → d']);
    expect(lines(query)).toContain(
      'a の行をすべて残し (x JOIN c) を LEFT JOIN — 結合条件「a.id = x.aid」（(x JOIN c) が無くても a は残る）',
    );
    expect(lines(query)).toEqual(expect.arrayContaining(['b（x）.k', 'c.*']));
  });

  it('「サブクエリ」の欄に、まとまりの中の結合を出す', () => {
    const [group] = collectDisplayedSubqueries(parse(GROUPED));
    expect(group!.title).toBe('まとめて結合する表 (x JOIN c)');
    expect(links(group!.query)).toEqual(['x → c']);
    expect(GROUPED.slice(group!.query.sourceSpan!.start, group!.query.sourceSpan!.end)).toBe('(b x JOIN c ON x.id = c.bid)');
  });

  it.each([
    ['中の表の列で絞ると、実質 INNER JOIN', `${GROUPED} WHERE c.z = 1`, 1],
    ['IS NULL では、相手の無い行が残る', `${GROUPED} WHERE c.z IS NULL`, 0],
    ['後ろの INNER JOIN が中の表の列を使う', `${GROUPED} JOIN d ON d.id = c.did`, 1],
    ['重ねたまとまりの、いちばん内側の表', 'SELECT a.i FROM a LEFT JOIN (b LEFT JOIN (c JOIN d ON c.i = d.i) ON b.i = c.i) ON a.i = b.i WHERE d.i > 0', 1],
  ])('%s', (_name, sql, count) => {
    expect(analyzeEffectiveInnerJoins(parse(sql))).toHaveLength(count);
  });

  it('別名を実テーブル名で表示するとき、外側の式と表示名も実テーブル名にする', () => {
    const query = applyAliasResolution(resolveJoinGroupAliases(parse(GROUPED)), true, { keepSelfJoinAliases: true });
    expect(query.tables[1]!.displayName).toBe('(b JOIN c)');
    expect(query.joins[0]!.condition).toBe('a.id = b.aid');
    expect(query.columns.map((column) => column.expression)).toEqual(['a.id', 'b.k', 'c.*']);
  });

  it('同じ表を 2 回読むまとまりでは、別名を残す', () => {
    const query = resolveJoinGroupAliases(parse('SELECT x.k FROM a LEFT JOIN (b x JOIN b y ON x.id = y.pid) ON a.id = x.aid WHERE EXISTS (SELECT 1 FROM d WHERE d.id = y.id)'));
    expect(query.tables[1]!.displayName).toBe('(x JOIN y)');
    expect(query.columns[0]!.expression).toBe('x.k');
    expect(query.where!.nestedQuery!.where!.label).toBe('d.id = y.id');
  });

  it.each([
    ['括弧を書かずに ON を続けた形', 'SELECT a.i FROM a LEFT JOIN b JOIN c ON b.i = c.i ON a.i = b.i', ['a → (b JOIN c)']],
    ['括弧を書かずに 3 つ続けた形', "SELECT a.i FROM a LEFT JOIN b JOIN c JOIN d ON d.i = c.i ON c.n = 'x' ON a.i = b.i", ['a → (b JOIN (c JOIN d))']],
    ['FROM 句全体の括弧', 'SELECT a.i FROM (a JOIN b ON a.i = b.i)', ['a → b']],
    ['左端の括弧', 'SELECT a.i FROM ((a JOIN b ON a.i = b.i) JOIN c ON c.i = b.i) LEFT JOIN d ON d.i = c.i', ['a → b', 'b → c', 'c → d']],
    ['カンマの後ろの括弧', 'SELECT a.i FROM a, (b JOIN c ON b.i = c.i) WHERE a.i = b.i', ['b → c', 'a → b']],
    ['まとまりの中の表と、カンマで並べた表をつなぐ条件', 'SELECT a.i FROM a LEFT JOIN (b JOIN c ON b.i = c.i) ON a.i = b.i, d WHERE d.i = c.i', ['a → (b JOIN c)', '(b JOIN c) → d']],
    ['まとまりの先頭の派生テーブル', 'SELECT a.i FROM a LEFT JOIN ((SELECT i FROM c) x JOIN b ON b.i = x.i) ON a.i = b.i', ['a → (x JOIN b)']],
    ['空白と括弧のある引用識別子', 'SELECT a.i FROM a LEFT JOIN ("E (1" JOIN c ON "E (1".i = c."j) x") ON a.i = c.i', ['a → (E (1 JOIN c)']],
    ['表の後ろの指定', 'SELECT a.i FROM a LEFT JOIN (b PARTITION (p1) x JOIN c ON x.i = c.i) ON a.i = c.i', ['a → (x JOIN c)']],
    ['コメントの中の JOIN', 'SELECT a.i FROM a LEFT JOIN ( /* (JOIN */ b JOIN c ON b.i = c.i -- ) ON\n ) ON a.i = c.i', ['a → (b JOIN c)']],
  ])('%s', (_name, sql, expected) => {
    expect(links(parse(sql))).toEqual(expected);
  });

  it('EXTRACT や派生テーブルの括弧は、結合のまとまりと読まない', () => {
    const query = parse('SELECT EXTRACT(YEAR FROM (a.d)) y FROM a JOIN ((SELECT i FROM b) UNION (SELECT i FROM c)) x ON x.i = a.i');
    expect(query.columns[0]!.expression).toBe('EXTRACT(YEAR FROM a.d)');
    expect(query.tables.map((table) => table.displayName)).toEqual(['a', 'x（派生テーブル）']);
  });

  it('まとまりの中の結合に条件が無ければ、書き忘れた所を指す', () => {
    const result = parseOracleQuery('SELECT a.i FROM a LEFT JOIN (b JOIN c) ON a.i = b.i');
    expect(result.success ? '' : result.error.message).toContain('「c」との JOIN に ON');
  });
});

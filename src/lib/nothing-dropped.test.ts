import { describe, expect, it } from 'vitest';
import { SQL_TEST_CASES } from './fixtures/sql-cases';
import { SYNTAX_SAMPLES } from './fixtures/syntax-samples';
import { parseOracleQuery } from './parser';
import { buildQueryEffect, buildUnionQueryEffect } from './query-effect';
import { collectSubqueriesExcludingUnionBranches } from './query-utils';
import { tokenize } from './keyword-forms';

/**
 * SQL に書いた名前と値が、解析結果と画面の説明から抜け落ちていないかを、総当たりで確かめる。
 * 名前か値を 1 つだけ、ほかに出てこないものに置き換えて、解析結果と作用説明の中にそれがあるかを見る。
 * 抜け落ちても構文エラーにはならず、その句の無い SQL として説明してしまうので、個々の構文のテストでは気づけなかった
 * （WINDOW 句の後ろの LIMIT、SELECT … INTO、値と並べたサブクエリの IN、ブランチの WITH が抜け落ちていた）
 */
const NAME = 'zzq1';
const NUMBER = '98765';

/** 名前ではなく、構文の語として読む語（Oracle の予約語と、句や関数の中の語） */
const KEYWORDS = new Set(
  `ALL AND ANY AS ASC BETWEEN BY CASE CONNECT DATE DEFAULT DELETE DESC DISTINCT ELSE END EXISTS FOR FROM GROUP HAVING IN INTERSECT INTO IS
  LEVEL LIKE MINUS NOT NULL OF ON OR ORDER PRIOR ROW ROWS ROWID ROWNUM SELECT SET START SYSDATE TABLE THEN TO UNION UNIQUE UPDATE USER VALUES WHERE WITH`.split(/\s+/),
);

/** 置き換えた SQL と、探す文字列 */
function* replacements(sql: string): Generator<{ sql: string; find: string }> {
  for (const token of tokenize(sql)) {
    const replace = (text: string, find: string) => ({ sql: sql.slice(0, token.start) + text + sql.slice(token.end), find });
    if (token.kind === 'number' && /^\d+$/.test(token.text)) yield replace(NUMBER, NUMBER);
    else if (token.kind === 'string') yield replace(`'${NAME}'`, NAME);
    else if (token.kind === 'quoted') yield replace(`"${NAME}"`, NAME);
    else if (token.kind === 'word' && !KEYWORDS.has(token.text)) yield replace(NAME, NAME);
  }
}

const withoutPositions = (value: unknown): string =>
  JSON.stringify(value, (key, child: unknown) => (key === 'rawSql' || /span$/i.test(key) ? undefined : child)).toLowerCase();

/** 解析結果に残さないと決めたもの */
const DROPPED_ON_PURPOSE: readonly RegExp[] = [];

describe('SQL に書いた名前と値', () => {
  const sqls = [
    ...new Set([
      ...SQL_TEST_CASES.filter((testCase) => testCase.expectSuccess).map((testCase) => testCase.sql),
      ...SYNTAX_SAMPLES.map((sample) => sample.sql),
    ]),
  ].filter((sql) => sql.length < 600 && parseOracleQuery(sql).success);

  it('解析結果と作用説明のどこかに残る', { timeout: 60_000 }, () => {
    const dropped: string[] = [];
    const hidden: string[] = [];
    const leaked = new Set<string>();
    let tried = 0;
    for (const original of sqls) {
      for (const { sql, find } of replacements(original)) {
        const result = parseOracleQuery(sql);
        if (!result.success) continue;
        tried += 1;
        // 式の文字列の中に構文木の JSON が入っていれば、知らない形の式をそのまま画面に出している
        if (withoutPositions(result.query).includes('\\"type\\":')) leaked.add(original);
        if (!withoutPositions(result.query).includes(find)) {
          if (!DROPPED_ON_PURPOSE.some((pattern) => pattern.test(sql))) dropped.push(sql);
          continue;
        }
        const queries = [result.query, ...collectSubqueriesExcludingUnionBranches(result.query)];
        const shown = queries.some((query) =>
          withoutPositions([buildQueryEffect(query, 'sql'), buildUnionQueryEffect(query, 'sql')]).includes(find),
        );
        // どこからも読まれていない CTE の中身は出さない（読まれていないことを書く）
        if (!shown && !withoutPositions(buildQueryEffect(result.query, 'sql')).includes('どこからも読まれていない')) hidden.push(sql);
      }
    }
    expect(dropped).toEqual([]);
    expect(hidden).toEqual([]);
    expect([...leaked]).toEqual([]);
    expect(tried).toBeGreaterThan(1500);
  });
});

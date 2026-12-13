import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { buildCombinedSqlCases, NAMINGS } from './fixtures/sql-combinations';
import { SQL_TEST_CASES } from './fixtures/sql-cases';

/**
 * テストで「Oracle で書ける」とした SQL を、本物の Oracle Database 23ai Free に通して確かめる。
 * 開発のときだけ使う（npm run check:oracle）。Docker の gvenzl/oracle-free を起動し、その中の SQL*Plus で実行する。
 * 配布物は外部と通信しない。この確認は配布物に入らない
 */
const CONTAINER = 'query-visualizer-oracle-free';
const IMAGE = 'gvenzl/oracle-free:23-slim-faststart';
const CONNECT = 's/pw@FREEPDB1';
// npm run check:oracle で実行したときだけ動かす（npm test では飛ばす）
const enabled = process.env.npm_lifecycle_event === 'check:oracle' || process.env.ORACLE_CHECK === '1';

function docker(args: string[], input?: string) {
  return spawnSync('docker', args, { input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function sqlplus(script: string) {
  // 日本語の名前を UTF-8 のまま渡す
  return docker(['exec', '-i', '-e', 'NLS_LANG=AMERICAN_AMERICA.AL32UTF8', CONTAINER, 'sqlplus', '-s', CONNECT], script);
}

function ensureOracle(): void {
  const running = docker(['inspect', '-f', '{{.State.Running}}', CONTAINER]);
  if (running.stdout.trim() === 'false') {
    // 前に作ったコンテナが止まっているだけなら、起動し直す（作り直すより速い）
    docker(['start', CONTAINER]);
  } else if (running.stdout.trim() !== 'true') {
    // APP_USER で、表を置くスキーマ s を作る（スキーマ名付きの SQL の s.t1 と、修飾の無い t1 が同じ表を指す）
    const started = docker(['run', '-d', '--name', CONTAINER, '-e', 'ORACLE_PASSWORD=pw', '-e', 'APP_USER=s', '-e', 'APP_USER_PASSWORD=pw', IMAGE]);
    if (started.status !== 0) throw new Error(`Oracle のコンテナを起動できません: ${started.stderr}`);
  }
  // 起動の直後は、初期化が終わるまで接続できない
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const probe = sqlplus('SELECT 42 FROM dual;\nEXIT\n').stdout;
    if (probe.includes('42') && !probe.includes('ORA-')) return;
    spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 2000)']);
  }
  throw new Error('Oracle に接続できません');
}

interface Statement {
  name: string;
  sql: string;
}

/** SQL の中のバインド変数（:id）の名前。文字列と引用符で囲んだ名前とコメントの中は見ない */
function bindVariableNames(sql: string): string[] {
  const code = sql.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\//g, ' ');
  return [...new Set([...code.matchAll(/(?<![\w:]):([A-Za-z]\w*)/g)].map((match) => match[1]!))];
}

/**
 * 文を 1 つずつ実行し、エラーになった文と、そのエラーを返す。
 * 文の前に PROMPT で印を出し、印のあとに出たエラーをその文のものとする
 */
function runStatements(setup: string[], statements: Statement[]): { name: string; sql: string; error: string }[] {
  const lines = ['SET FEEDBACK OFF', 'SET HEADING OFF', 'SET PAGESIZE 0', 'SET SQLBLANKLINES ON', 'SET DEFINE OFF', 'SET SQLTERMINATOR OFF', 'WHENEVER SQLERROR CONTINUE', ...setup];
  statements.forEach((statement, index) => {
    lines.push(`PROMPT @@CASE ${index}`);
    // バインド変数（:id）は、SQL*Plus で宣言しないと Oracle に渡せない
    for (const name of bindVariableNames(statement.sql)) lines.push(`VARIABLE ${name} NUMBER`);
    // 前後の「;」はクライアントの文の区切りなので外す。空行を除き、文の終わりは単独の「/」で示す
    // （SQLTERMINATOR OFF なので、行末の ; では文を終えない）。& は置換変数にしない（DEFINE OFF）
    const sql = statement.sql.trim().replace(/^(?:;\s*)+/, '').replace(/;\s*$/, '');
    lines.push(sql.split('\n').filter((line) => line.trim()).join('\n'));
    lines.push('/');
  });
  lines.push('PROMPT @@END', 'EXIT');
  const result = sqlplus(lines.join('\n'));
  // 最後まで実行したことの印。SQL*Plus を起動できなかったときや途中で止まったときに、エラーが無いことを成功と取り違えない
  if (!/^@@END$/m.test(result.stdout ?? '')) throw new Error(`SQL*Plus が最後の文まで実行していません: ${result.error ?? result.stderr}`);
  const failures: { name: string; sql: string; error: string }[] = [];
  let current: Statement | null = null;
  for (const line of result.stdout.split(/\r?\n/)) {
    const marker = /^@@CASE (\d+)$/.exec(line.trim());
    if (marker) {
      current = statements[Number(marker[1])]!;
      continue;
    }
    if (line.trim() === '@@END') current = null;
    // SP2- は SQL*Plus が文を Oracle に渡せなかったときのエラー（SQL の文と見なせなかった、など）
    const error = /^((?:ORA-\d{5})|(?:SP2-\d{4})): (.*)$/.exec(line.trim());
    if (error && current) failures.push({ name: current.name, sql: current.sql, error: `${error[1]}: ${error[2]}` });
  }
  return failures;
}

/** 構文の誤りを表す Oracle のエラー番号（表や列が無いだけのエラーは除く） */
const SYNTAX_ERROR_CODES = new Set([
  'ORA-00900', 'ORA-00905', 'ORA-00906', 'ORA-00907', 'ORA-00908', 'ORA-00909', 'ORA-00911', 'ORA-00917', 'ORA-00920',
  'ORA-00921', 'ORA-00923', 'ORA-00924', 'ORA-00925', 'ORA-00926', 'ORA-00927', 'ORA-00928', 'ORA-00933', 'ORA-00936',
  'ORA-03048', 'ORA-03049', 'ORA-03050', 'ORA-01747',
]);

describe.skipIf(!enabled)('本物の Oracle Database 23ai Free で確かめる', () => {
  it('SQL の部品の組み合わせは、どれもエラーなく実行できる', () => {
    ensureOracle();
    const tables = ['t1', 't2', 't3', 'o', 'p'];
    const setup = [...tables, ...tables.map((t) => `売上_${t}`)].flatMap((name) => [
      `BEGIN EXECUTE IMMEDIATE 'DROP TABLE ${name}'; EXCEPTION WHEN OTHERS THEN NULL; END;`,
      '/',
      `CREATE TABLE ${name} (a NUMBER, b NUMBER, c NUMBER, k NUMBER, v NUMBER, id NUMBER)`,
      '/',
    ]);
    const statements = buildCombinedSqlCases(NAMINGS).map(({ name, sql }) => ({ name, sql }));
    const failures = runStatements(setup, statements);
    expect(failures.map((f) => `${f.name}\n    ${f.sql}\n    → ${f.error}`)).toEqual([]);
  }, 1_800_000);

  it('ケース集で成功するとした SQL は、Oracle で構文の誤りにならない', () => {
    ensureOracle();
    const statements = SQL_TEST_CASES.filter((c) => c.expectSuccess).map(({ name, sql }) => ({ name, sql }));
    const failures = runStatements([], statements).filter((f) => {
      const code = f.error.split(':')[0]!;
      return SYNTAX_ERROR_CODES.has(code) || code.startsWith('SP2-');
    });
    expect(failures.map((f) => `${f.name}\n    ${f.sql}\n    → ${f.error}`)).toEqual([]);
  }, 1_800_000);
});

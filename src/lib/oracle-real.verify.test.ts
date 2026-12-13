import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { buildCombinedSqlCases, NAMINGS } from './fixtures/sql-combinations';
import { SQL_TEST_CASES } from './fixtures/sql-cases';
import { SYNTAX_SAMPLES } from './fixtures/syntax-samples';
import { parseOracleQuery } from './parser';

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

/**
 * 書き方の誤りを表す Oracle のエラー番号（表や列が無いだけのエラーは除く）。構文の誤りのほかに、表や列があっても必ず誤りになる
 * もの（ORA-00934 WHERE の集約関数、ORA-30483 WHERE の分析関数）を含める
 */
const SYNTAX_ERROR_CODES = new Set([
  'ORA-00900', 'ORA-00905', 'ORA-00906', 'ORA-00907', 'ORA-00908', 'ORA-00909', 'ORA-00911', 'ORA-00917', 'ORA-00920',
  'ORA-00921', 'ORA-00923', 'ORA-00924', 'ORA-00925', 'ORA-00926', 'ORA-00927', 'ORA-00928', 'ORA-00933', 'ORA-00936',
  'ORA-00971', 'ORA-02000', 'ORA-03046', 'ORA-03047', 'ORA-03048', 'ORA-03049', 'ORA-03050', 'ORA-01747',
  'ORA-00934', 'ORA-30483',
]);

/**
 * 逆向きの確認から外す SQL。Oracle は構文を受け付けるが、別の意味に読むので、このツールは MySQL の書き方として案内する
 */
const READ_DIFFERENTLY_BY_ORACLE = new Map([
  // Oracle は IGNORE を表の名前、emp を別名と読む（表 IGNORE が無いと ORA-00942）。MySQL の UPDATE IGNORE を書いたとみなす
  ['UPDATE IGNORE emp SET sal = 0', 'IGNORE という名前の表の更新として読む'],
]);

/**
 * このツールのエラー文のうち、SQL の書き方の誤りとして直し方を案内するもの（構文を解釈できない、括弧が閉じていない、
 * 項目が抜けている、Oracle では書けない書き方、全角の文字）。未対応と書いたものは除く
 */
const SYNTAX_CLAIM_RE = /構文を解釈できません|閉じていません|ありません|書けません|全角/;
const UNSUPPORTED_RE = /未対応|対応していません|のみ対応/;

/** Oracle が構文の誤りとして拒んだか（SQL*Plus が Oracle に渡せなかったものを含む） */
function isSyntaxRejection(error: string): boolean {
  const code = error.split(':')[0]!;
  return SYNTAX_ERROR_CODES.has(code) || code.startsWith('SP2-');
}

describe.skipIf(!enabled)('本物の Oracle Database 23ai Free で確かめる', () => {
  it('SQL の部品の組み合わせは、どれもエラーなく実行できる', () => {
    ensureOracle();
    // 名前の書き方ごとの、SQL に書いた表の名前（スキーマ名付きの s.t1 は、接続したユーザー s のスキーマの t1）
    const tables = ['t1', 't2', 't3', 'o', 'p'];
    const setup = [...new Set(NAMINGS.flatMap((naming) => tables.map((table) => naming.rename(table))))].flatMap((name) => [
      `BEGIN EXECUTE IMMEDIATE 'DROP TABLE ${name.replace(/'/g, "''")}'; EXCEPTION WHEN OTHERS THEN NULL; END;`,
      '/',
      `CREATE TABLE ${name} (a NUMBER, b NUMBER, c NUMBER, k NUMBER, v NUMBER, id NUMBER)`,
      '/',
    ]);
    const statements = buildCombinedSqlCases(NAMINGS).map(({ name, sql }) => ({ name, sql }));
    const failures = runStatements(setup, statements);
    expect(failures.map((f) => `${f.name}\n    ${f.sql}\n    → ${f.error}`)).toEqual([]);
  }, 1_800_000);

  it('ケース集で成功するとした SQL と、構文の見本は、Oracle で構文の誤りにならない', () => {
    ensureOracle();
    const statements = [
      ...SQL_TEST_CASES.filter((c) => c.expectSuccess).map(({ name, sql }) => ({ name, sql })),
      ...SYNTAX_SAMPLES.map(({ name, sql }) => ({ name: `見本: ${name}`, sql })),
    ];
    const failures = runStatements([], statements).filter((f) => isSyntaxRejection(f.error));
    expect(failures.map((f) => `${f.name}\n    ${f.sql}\n    → ${f.error}`)).toEqual([]);
  }, 1_800_000);

  // 逆向きの確認。このツールが「構文を解釈できません」のように SQL の誤りとして案内した SQL を、Oracle が構文の誤りにしないなら、
  // 正しい SQL を直すように案内している（読めないなら「未対応」と書く。LOG ERRORS で起きていた）。
  // Oracle のエラーが表や列が無いことだけなら、構文は受け付けている
  it('このツールが構文の誤りとして案内した SQL は、Oracle でも構文の誤りになる', () => {
    ensureOracle();
    const corpus = [...SQL_TEST_CASES, ...SYNTAX_SAMPLES.map(({ name, sql }) => ({ name: `見本: ${name}`, sql }))];
    const claimed = corpus.flatMap(({ name, sql }, index) => {
      if (READ_DIFFERENTLY_BY_ORACLE.has(sql)) return [];
      const result = parseOracleQuery(sql);
      if (result.success || !SYNTAX_CLAIM_RE.test(result.error.message) || UNSUPPORTED_RE.test(result.error.message)) return [];
      // 閉じていない文字列やコメントは、Oracle でも誤り。SQL*Plus に渡すと、後ろの文まで文字列の中身として読む
      if (/で始まる.*が閉じていません/.test(result.error.message)) return [];
      return [{ name: `${index}: ${name}`, sql, message: result.error.message }];
    });
    const errors = new Map(runStatements([], claimed).map((f) => [f.name, f.error]));
    const accepted = claimed.filter((statement) => {
      const error = errors.get(statement.name);
      return error === undefined || !isSyntaxRejection(error);
    });
    expect(
      accepted.map((s) => `${s.name}\n    ${s.sql}\n    → このツール: ${s.message}\n    → Oracle: ${errors.get(s.name) ?? 'エラーなし'}`),
    ).toEqual([]);
  }, 1_800_000);
});

/* eslint-disable @typescript-eslint/no-explicit-any */
// node-sql-parser には Oracle 専用ビルドが無い。Oracle 構文のカバー率と
// 位置情報（loc）の両方を実測で比べた結果、MySQL ビルドが最良だったため
// これを土台にし、Oracle 固有構文は sql-preprocess.ts で吸収している。
// 既定エントリ（ルート）は全方言を同梱するので、専用ビルドを直接読む
// （オフライン配布の JS を大幅に軽くする）
import { Parser } from 'node-sql-parser/build/mysql';
import { normalizeConditionTree } from './condition-tree-normalize';
import {
  EMPTY_EXPR,
  concatExpr,
  exprForText,
  joinExpr,
  mapPlainText,
  plainExpr,
  refExpr,
  trimExpr,
  x,
  type ExprPiece,
  type ExprText,
} from './expr-text';
import { expandJoinGroups, joinGroupLabel } from './join-group';
import { NO_JOIN_CONDITION, formatJoinConditionExpr } from './join-condition';
import { fixLogicalOperatorPrecedence, splitMergedArguments } from './logical-precedence';
import { displayIdentifier, findQualifierReferences, findUnclosedLiteral, isWordChar, maskLiteralsAndComments, readBalancedParenEnd } from './sql-lex';
import {
  JOIN_GROUP_ALIAS_RE,
  extendParsedQuerySpansOverOuterJoinMarks,
  maskNonCode,
  preprocessSqlForParser,
  remapParsedQuerySpansWithRemovedClauses,
  shiftParsedQuerySpans,
  trimParsedQuerySpanEnds,
  type AggregateClauseInfo,
  type WindowPartsInfo,
  type CastTypeInfo,
  type HierarchicalClauseInfo,
  type NullsOrderInfo,
  type OptimizerHintInfo,
  type OuterJoinMarker,
  type RowLimitInfo,
  type SetColumnSchema,
} from './sql-preprocess';
import {
  columnEntrySourceSpan,
  orderByEntrySourceSpan,
  toSourceSpan,
} from './source-span';
import type {
  ConditionNode,
  CteRef,
  HierarchicalQuery,
  JoinEdge,
  JoinEdgeExprs,
  JoinType,
  OptimizerHint,
  ParseResult,
  ParsedQuery,
  SelectColumn,
  SetClause,
  DeleteTarget,
  SqlFragment,
  SourceSpan,
  TableModifier,
  TableRef,
} from './types';

const parser = new Parser();

let nodeCounter = 0;
/** 前処理後 SQL 上で NATURAL 由来の JOIN キーワード開始オフセット */
let naturalJoinStarts: number[] = [];
let processedSql = '';
/** 前処理で取り除いた Oracle 固有構文（位置は前処理後 SQL 上） */
let outerJoinMarkers: OuterJoinMarker[] = [];
let hierarchicalClauses: HierarchicalClauseInfo[] = [];
let rowLimits: RowLimitInfo[] = [];
let optimizerHints: OptimizerHintInfo[] = [];
let nullsOrders: NullsOrderInfo[] = [];
/** CAST の型名を書き換えた所（位置は前処理後 SQL 上）。表示で元の型名に戻す */
let castTypes: CastTypeInfo[] = [];
/** 取り除いた WITHIN GROUP (…) / KEEP (…)（位置は前処理後 SQL 上）。表示で関数の後ろに戻す */
let aggregateClauses: AggregateClauseInfo[] = [];
/** 前処理で OVER (…) と WINDOW 句から取り除いた、枠ともとにするウィンドウの名前 */
let windowParts: WindowPartsInfo[] = [];
/** 前処理で置き換えた関数名（大文字の仮の名前 → 元の名前） */
let renamedFunctions = new Map<string, string>();
/** 前処理で仮の関数に置き換えた書き方の、引数の前・間・後ろの語（keyword-forms.ts） */
let keywordForms = new Map<string, string[]>();
/**
 * exprToString が要約したサブクエリの AST。いま組み立てているクエリの分だけを持つ
 * （collectEmbeddedSubqueries がクエリごとに差し替える）
 */
let embeddedSubqueryAsts: any[] = [];
/** maskedProcessedSql() の結果と、その元にした processedSql */
let maskedProcessed = '';
let maskedProcessedFor = '';

function nextId(prefix: string): string {
  nodeCounter += 1;
  return `${prefix}-${nodeCounter}`;
}

function resetIds(): void {
  nodeCounter = 0;
  naturalJoinStarts = [];
  processedSql = '';
  outerJoinMarkers = [];
  hierarchicalClauses = [];
  rowLimits = [];
  optimizerHints = [];
  nullsOrders = [];
  castTypes = [];
  aggregateClauses = [];
  windowParts = [];
  renamedFunctions = new Map();
  keywordForms = new Map();
  embeddedSubqueryAsts = [];
  maskedProcessed = '';
  maskedProcessedFor = '';
}

function noteEmbeddedSubquery(ast: any): void {
  if (!embeddedSubqueryAsts.includes(ast)) embeddedSubqueryAsts.push(ast);
}

/**
 * build の間に exprToString が要約したサブクエリを解析し、embeddedSubqueries として持たせる。
 * 要約した文字列（`(SELECT 1列 FROM t)`）だけでは、中の別名がどのテーブルを指すかが分からない
 */
function collectEmbeddedSubqueries(build: () => ParsedQuery): ParsedQuery {
  const outer = embeddedSubqueryAsts;
  embeddedSubqueryAsts = [];
  try {
    const query = build();
    const collected = embeddedSubqueryAsts;
    if (collected.length === 0) return query;
    return { ...query, embeddedSubqueries: collected.map((ast) => parseSelectQuery(ast, '')) };
  } finally {
    embeddedSubqueryAsts = outer;
  }
}

function formatIdentifier(name: unknown): string {
  if (name == null) return '';
  if (typeof name === 'string') return name;
  if (typeof name === 'object' && name !== null && 'value' in name) {
    const value = (name as { value?: unknown }).value;
    if (value != null) return String(value);
  }
  return String(name);
}

function formatTableName(db: string | undefined, table: string): string {
  if (db) return `${db}.${table}`;
  return table;
}

function toArray<T>(value: T | T[] | null | undefined): T[] {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

/**
 * 関数名を大文字で返す。前処理で仮の名前に置き換えた関数（VARIANCE）は、元の名前に戻す。
 * `pkg.f(x)` や `schema.f(x)` の修飾は、パーサーが名前とは別の schema に入れる。落とすと、
 * 別のパッケージの関数（pkg1.f と pkg2.f）が同じ関数に見える
 */
function resolveFunctionName(nameField: unknown): string {
  const name = readFunctionName(nameField);
  const restored = renamedFunctions.get(name) ?? name;
  const schema =
    nameField && typeof nameField === 'object' ? formatIdentifier((nameField as { schema?: unknown }).schema) : '';
  return schema ? `${schema}.${restored}` : restored;
}

function readFunctionName(nameField: unknown): string {
  if (typeof nameField === 'string') return nameField.toUpperCase();
  if (!nameField || typeof nameField !== 'object') return '';

  const inner = (nameField as { name?: unknown }).name;

  if (typeof inner === 'string') return inner.toUpperCase();

  if (Array.isArray(inner)) {
    return inner
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object' && 'value' in item) {
          return String((item as { value: unknown }).value);
        }
        return '';
      })
      .filter(Boolean)
      .join(' ')
      .toUpperCase();
  }

  return '';
}

function extractFunctionArgs(node: any): any[] {
  const raw = node.args?.value ?? node.args;
  if (raw?.type === 'expr_list') return toArray(raw.value);
  return toArray(raw);
}

/**
 * 文字列リテラルを引用符で囲んで書く。パーサーは引用符の中身を、`''` も含めて書いたとおりに value に入れる。
 * ただしバックスラッシュは、前処理（escapeBackslashesInStringLiterals）が二重にしてから渡しているので、元の 1 つに戻す。
 * 戻さないと、`'C:\temp'` が `'C:\\temp'`（別の値）に見える
 */
function formatSingleQuotedString(value: string): string {
  return `'${value.replace(/\\\\/g, '\\')}'`;
}

function formatDoubleQuotedString(value: string): string {
  return `"${value}"`;
}

function formatQuotedLiteral(node: any): string {
  if (typeof node.raw === 'string' && node.raw.length > 0) {
    const raw = node.raw;
    if (raw.startsWith("'") || raw.startsWith('"')) return raw;
  }
  if (node.type === 'double_quote_string') return formatDoubleQuotedString(String(node.value));
  return formatSingleQuotedString(String(node.value));
}

/**
 * 接頭辞の付くリテラル（N'abc'、DATE '2024-01-01'、TIMESTAMP '2024-01-01 00:00:00'）。
 * パーサーは引用符の中身だけを value に入れるので、接頭辞と引用符を戻さないと、
 * DATE '2024-01-01' が 2024-01-01（引き算の式）に、N'abc' が列名の abc に見える
 */
function formatPrefixedLiteral(node: any): string | null {
  const value = String(node.value ?? '');
  switch (node.type) {
    case 'natural_string':
      return `N${formatSingleQuotedString(value)}`;
    case 'date':
    case 'time':
    case 'timestamp':
    case 'datetime':
      return `${String(node.type).toUpperCase()} ${formatSingleQuotedString(value)}`;
    default:
      return null;
  }
}

/** LIKE の ESCAPE 句。右辺に付くので、比較を組み立てるときも忘れず添える */
function formatEscapeClause(node: any): ExprText {
  const escape = node?.right?.escape;
  return escape ? x` ESCAPE ${exprToText(escape.value)}` : EMPTY_EXPR;
}

/**
 * 関数の引数を並べる。`TRIM(BOTH ' ' FROM name)` のようにキーワードが引数列に混ざる形があり、
 * そこへカンマを入れると元の SQL と違う式に見えてしまう
 */
function formatFunctionArgs(args: any[]): ExprText {
  const pieces: ExprPiece[] = [];
  let prevWasKeyword = false;
  args.forEach((arg: any, index: number) => {
    const isKeyword = arg?.type === 'origin';
    // キーワード（LEADING・FROM など）は、ほかのキーワードと同じく大文字で書く。パーサーは書いたとおりに持つ
    // `APPROX_COUNT(*)` のような、パーサーが COUNT として読まない関数の * は、列の並びの形で来る
    const value = arg?.expr?.column === '*' ? arg.expr : arg;
    const text = isKeyword ? mapPlainText(exprToText(value), (s) => s.toUpperCase()) : exprToText(value);
    if (index > 0) pieces.push(isKeyword || prevWasKeyword ? ' ' : ', ');
    pieces.push(text);
    prevWasKeyword = isKeyword;
  });
  return concatExpr(...pieces);
}

/** CAST の変換先データ型。node-sql-parser は配列で返し、桁・精度は別フィールドに入る */
function formatCastTarget(target: any): string {
  const entry = Array.isArray(target) ? target[0] : target;
  if (!entry) return '';
  const dataType = String(entry.dataType ?? '');
  const params = [entry.length, entry.scale].filter((v) => v !== undefined && v !== null);
  return params.length > 0 ? `${dataType}(${params.join(',')})` : dataType;
}

/**
 * CAST の変換先として元の SQL に書いた型（`NUMBER(10, 2)`）。前処理で MySQL の型名（DECIMAL）に
 * 書き換えてから読むので、式の直後の AS の位置で書き換えた記録を探して戻す。
 * パーサーは文字列・NULL・CASE 式・CAST に位置を返さないので、CAST の中がそれらのときは位置で探せない。
 * そのときは書き換えたあとの型名で探し、元の型名が 1 通りに決まるときだけ戻す。見つからなければ undefined
 */
function originalCastType(node: any): string | undefined {
  const exprEnd = node?.expr?.loc?.end?.offset;
  if (typeof exprEnd === 'number') {
    const record = castTypes.find(
      (r) => r.processedPos >= exprEnd && /^[\s)]*AS\s*$/i.test(processedSql.slice(exprEnd, r.processedPos)),
    );
    if (record) return record.originalType;
  }
  const key = (type: string) => type.replace(/\s+/g, '').toUpperCase();
  const target = key(formatCastTarget(node?.target));
  // 空白の違い（`NUMBER(10,2)` と `NUMBER(10, 2)`）は同じ型として数える
  const originals = new Map<string, string>();
  for (const r of castTypes) {
    if (key(r.rewrittenType) === target) originals.set(key(r.originalType), r.originalType);
  }
  return originals.size === 1 ? [...originals.values()][0] : undefined;
}

/**
 * 関数の呼び出しの直後にあった WITHIN GROUP (…) / KEEP (…)（前の空白を含む）。無ければ空の式。
 * 前処理で空白に置き換えてから読むので、呼び出しの閉じ括弧の直後で記録を探す。
 * 引数の中の関数の記録と取り違えないよう、関数の始まりからの括弧が閉じきった位置のものだけを使う。
 * 句は元の SQL の文字列で、式の構造が無い。中の表の参照（`ORDER BY e.name` の e）は、文字列を読んで探す
 */
function trailingAggregateClause(node: any): ExprText {
  const start = node?.loc?.start?.offset;
  const end = node?.loc?.end?.offset;
  if (typeof start !== 'number' || typeof end !== 'number' || aggregateClauses.length === 0) return EMPTY_EXPR;
  const record = aggregateClauses.find((r) => {
    if (r.processedPos <= start || r.processedPos > end) return false;
    const before = maskNonCode(processedSql.slice(start, r.processedPos)).trimEnd();
    if (!before.endsWith(')')) return false;
    let depth = 0;
    for (const ch of before) {
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
    }
    return depth === 0;
  });
  return record ? exprForText(` ${record.text}`, undefined, findQualifierReferences) : EMPTY_EXPR;
}

/** 関数の OVER 句の括弧から、前処理で取り除いた枠と名前。引数の中の関数の OVER と取り違えないよう、括弧が閉じきった所のものを選ぶ */
function overClauseParts(node: any): WindowPartsInfo | undefined {
  const start = node?.loc?.start?.offset;
  const end = node?.loc?.end?.offset;
  if (typeof start !== 'number' || typeof end !== 'number') return undefined;
  return windowParts.find((r) => {
    if (r.processedPos <= start || r.processedPos >= end) return false;
    const before = maskNonCode(processedSql.slice(start, r.processedPos));
    return /\bOVER\s*$/i.test(before) && before.split('(').length === before.split(')').length;
  });
}

/** ORDER BY の 1 項目（式と ASC / DESC と NULLS FIRST / LAST）。ownerAst は nullsOrderFor に渡す */
function formatOrderItem(o: any, ownerAst?: any): ExprText {
  const nulls = nullsOrderFor(o, ownerAst);
  return x`${exprToText(o?.expr ?? o)}${o?.type ? ` ${o.type}` : ''}${nulls ? ` NULLS ${nulls.position}` : ''}`;
}

/** 分析関数の OVER 句。落とすと同じ関数呼び出しに見えてしまう */
function formatOverClause(over: any, node?: any): ExprText {
  const named = over?.as_window_specification;
  // `OVER w`（WINDOW 句で定義した名前の参照）は文字列で来る
  if (typeof named === 'string') return plainExpr(named ? ` OVER ${displayIdentifier(named)}` : '');
  const spec = named?.window_specification;
  if (!spec) return plainExpr(named?.name ? ` OVER ${displayIdentifier(named.name)}` : '');
  return x` OVER (${formatWindowSpec(spec, overClauseParts(node))})`;
}

/** ウィンドウの中身（PARTITION BY・ORDER BY・枠）。removed は前処理で取り除いた枠と名前 */
function formatWindowSpec(spec: any, removed: WindowPartsInfo | undefined): ExprText {
  const parts: ExprText[] = [];
  if (removed?.base) parts.push(plainExpr(removed.base));
  const partitionBy = toArray<any>(spec.partitionby)
    .map((p: any) => exprToText(p?.expr ?? p))
    .filter((e) => e.text);
  if (partitionBy.length > 0) parts.push(x`PARTITION BY ${joinExpr(partitionBy, ', ')}`);

  const orderBy = toArray<any>(spec.orderby)
    .map((o: any) => formatOrderItem(o))
    .filter((e) => e.text.trim().length > 0);
  if (orderBy.length > 0) parts.push(x`ORDER BY ${joinExpr(orderBy, ', ')}`);

  // 枠（ROWS BETWEEN 1 PRECEDING AND CURRENT ROW など）は集計する行の範囲を決める。落とすと別の集計に見える
  if (removed?.frame) parts.push(exprForText(removed.frame, undefined, findQualifierReferences));

  return joinExpr(parts, ' ');
}

/** WINDOW 句。`OVER w` の計算の範囲はここで決まるので、落とすと何を計算するかが分からない */
function parseWindows(ast: any): SqlFragment[] | undefined {
  const entries = toArray<any>(ast.window?.expr);
  if (entries.length === 0) return undefined;
  const removed = windowClauseParts(ast);
  const windows = entries.flatMap((entry: any, index: number): SqlFragment[] => {
    const spec = entry?.as_window_specification?.window_specification;
    if (!entry?.name || !spec) return [];
    const text = x`${displayIdentifier(String(entry.name))} AS (${formatWindowSpec(spec, removed[index])})`;
    return [{ text: text.text, exprs: { text } }];
  });
  return windows.length > 0 ? windows : undefined;
}

/** WINDOW 句の項目ごとの、前処理で取り除いた枠と名前。項目は位置を持たないので、SQL の括弧を数える */
function windowClauseParts(ast: any): Array<WindowPartsInfo | undefined> {
  const range = selectRange(ast);
  if (!range) return [];
  const masked = maskedProcessedSql();
  let opens: number[] | null = null;
  let depth = 0;
  for (let i = range.start; i < range.end; i += 1) {
    if (masked[i] === '(') {
      if (depth === 0) opens?.push(i);
      depth += 1;
    } else if (masked[i] === ')') depth -= 1;
    else if (depth === 0 && keywordAt(masked, i, 'WINDOW')) opens = [];
  }
  return (opens ?? []).map((open) => windowParts.find((r) => r.processedPos === open));
}

/** 式に付く COLLATE。表示から外すと、照合順序を変えた比較が普通の比較と同じ式に見える */
function formatExprSuffix(node: any): string {
  let out = '';
  // 文字列（`'a' COLLATE BINARY_CI`）では、パーサーは COLLATE を collate ではなく suffix.collate に入れる
  const collation = node?.collate?.collate?.name ?? node?.suffix?.collate?.collate?.name;
  if (collation) out += ` COLLATE ${formatIdentifier(collation)}`;
  if (typeof node?.suffix === 'string' && node.suffix) out += ` ${node.suffix}`;
  return out;
}

function exprToString(node: any): string {
  return exprToText(node).text;
}

/** 式の表示の文字列と、その中の表の参照の位置（expr-text.ts） */
function exprToText(node: any): ExprText {
  if (!node) return EMPTY_EXPR;
  return concatExpr(exprToTextCore(node), formatExprSuffix(node));
}

/** 列の参照の表の部分（`sch.t.c` の t）。スキーマ名は参照に含めず、参照の schema に持たせる */
function columnQualifierExpr(node: any): ExprText {
  const table = formatIdentifier(node.table);
  const schema = node.db ? formatIdentifier(node.db) : undefined;
  return refExpr(displayIdentifier(table), table, schema || undefined);
}

function exprToTextCore(node: any): ExprText {
  // 元 SQL の括弧を落とすと (a + b) * 2 が a + b * 2 になり、表示が別の意味になる
  const wrap = (expr: ExprText): ExprText => (node.parentheses ? x`(${expr})` : expr);

  switch (node.type) {
    case 'column_ref': {
      const parts: ExprPiece[] = [];
      // `sch.tab.k` の schema。落とすと、FROM の `sch.tab` と別の表に見える
      if (node.db && node.table) parts.push(displayIdentifier(formatIdentifier(node.db)));
      if (node.table) parts.push(columnQualifierExpr(node));
      if (node.column) parts.push(displayIdentifier(formatIdentifier(node.column)));
      return parts.length > 0 ? joinExpr(parts, '.') : plainExpr('*');
    }
    case 'number':
      return plainExpr(String(node.value));
    case 'bool':
      // パーサーは TRUE / FALSE を JavaScript の真偽値で持つ。ほかのキーワードと同じく大文字で書く
      return plainExpr(String(node.value).toUpperCase());
    case 'string':
    case 'single_quote_string':
    case 'double_quote_string':
      return plainExpr(formatQuotedLiteral(node));
    case 'natural_string':
    case 'date':
    case 'time':
    case 'timestamp':
    case 'datetime':
      return plainExpr(formatPrefixedLiteral(node) ?? String(node.value));
    case 'param':
      // バインド変数 `:id`。コロンを落とすと列名の id に見える
      return plainExpr(`:${formatIdentifier(node.value)}`);
    case 'null':
      return plainExpr('NULL');
    case 'star':
      return node.table ? x`${refExpr(String(node.table), String(node.table))}.*` : plainExpr('*');
    case 'expr_list':
      // 行の値 `(a, b) IN ((1, 2))` の括弧。IN の値の並びには parentheses が付かないので、括弧は二重にならない
      return wrap(joinExpr(toArray(node.value).map((a: any) => exprToText(a)), ', '));
    case 'binary_expr': {
      // BETWEEN の上限と下限は、パーサーが値の並びで持つ。そのまま書くと `a BETWEEN 1, 5` になる
      const betweenBounds =
        /^(NOT\s+)?BETWEEN$/i.test(String(node.operator ?? '')) && node.right?.type === 'expr_list'
          ? toArray<any>(node.right.value)
          : [];
      if (betweenBounds.length === 2) {
        return wrap(
          x`${exprToText(node.left)} ${node.operator} ${exprToText(betweenBounds[0])} AND ${exprToText(betweenBounds[1])}`,
        );
      }
      // IN の値の並びには parentheses が付かないので、括弧を書き足す。落とすと `CASE WHEN a IN (1, 2) THEN …` が
      // `CASE WHEN a IN 1, 2 THEN …` になる。サブクエリ 1 つなら、要約が括弧付きなので足さない
      const inValues =
        /^(?:NOT\s+)?IN$/i.test(String(node.operator ?? '')) && node.right?.type === 'expr_list' && !node.right.parentheses
          ? toArray<any>(node.right.value)
          : null;
      const right =
        inValues && !(inValues.length === 1 && extractSubquerySelectAst(inValues[0]))
          ? x`(${joinExpr(inValues.map((a: any) => exprToText(a)), ', ')})`
          : exprToText(node.right);
      // ESCAPE を落とすと LIKE の意味が変わって見える
      return wrap(x`${exprToText(node.left)} ${node.operator} ${right}${formatEscapeClause(node)}`);
    }
    case 'unary_expr':
      return wrap(x`${node.operator} ${exprToText(node.expr)}`);
    case 'extract':
      return x`EXTRACT(${node.args?.field ?? ''} FROM ${exprToText(node.args?.source)})`;
    case 'interval':
      return trimExpr(x`INTERVAL ${exprToText(node.expr)} ${String(node.unit ?? '').toUpperCase()}`);
    case 'function': {
      // `pkg.f(x)` の pkg はパッケージ（またはスキーマ）の名前で、表の参照ではない
      const fnName = resolveFunctionName(node.name);
      const rawArgs = extractFunctionArgs(node);
      const words = keywordForms.get(fnName);
      if (words) {
        const written = words.map((word, i) => x`${word}${i < rawArgs.length ? exprToText(rawArgs[i]) : ''}`);
        return x`${joinExpr(written, '')}${trailingAggregateClause(node)}${formatOverClause(node.over, node)}`;
      }
      // 前処理で仮の名前にした集約（VARIANCE）の `DISTINCT(a)` は、元の `VARIANCE(DISTINCT a)` の形に戻す。
      // Oracle に DISTINCT という関数は無いので、この形は前処理が作ったものだけ
      const distinctArg = rawArgs.length === 1 ? rawArgs[0] : undefined;
      if (distinctArg?.type === 'function' && resolveFunctionName(distinctArg.name) === 'DISTINCT' && !distinctArg.over) {
        return x`${fnName}(DISTINCT ${formatFunctionArgs(extractFunctionArgs(distinctArg))})${formatOverClause(node.over, node)}`;
      }
      const args = formatFunctionArgs(rawArgs);
      // `a > ALL (SELECT …)` や `EXISTS (SELECT …)`。サブクエリの要約は括弧付きなので、関数の括弧を重ねない
      if (/^(?:ALL|ANY|SOME|EXISTS)$/.test(fnName) && /^\(SELECT .*\)$/.test(args.text)) return x`${fnName} ${args}`;
      // 前処理で関数の形にした階層問い合わせの演算子は、元の `CONNECT_BY_ROOT e.name` の形に戻す
      if (/^(?:CONNECT_BY_ROOT|PRIOR)$/.test(fnName) && rawArgs.length === 1 && !node.over) return x`${fnName} ${args}`;
      return x`${fnName}(${args})${trailingAggregateClause(node)}${formatOverClause(node.over, node)}`;
    }
    case 'aggr_func': {
      let rawArgs = node.args?.expr ?? node.args?.value ?? node.args;
      let distinctPrefix = node.args?.distinct ? 'DISTINCT ' : '';
      // `SUM(DISTINCT a)` は前処理で `SUM(DISTINCT(a))` にしてから読むので、DISTINCT という名前の関数で来る
      if (
        !distinctPrefix &&
        rawArgs?.type === 'function' &&
        resolveFunctionName(rawArgs.name) === 'DISTINCT' &&
        !rawArgs.over
      ) {
        distinctPrefix = 'DISTINCT ';
        rawArgs = extractFunctionArgs(rawArgs);
      }
      const args = joinExpr(toArray<any>(rawArgs).map((a: any) => exprToText(a)), ', ');
      return x`${node.name}(${distinctPrefix}${args})${trailingAggregateClause(node)}${formatOverClause(node.over, node)}`;
    }
    case 'case': {
      // ELSE は args の末尾に type:'else' の要素として入る。条件のフィールド名は cond。
      // 単純 CASE（CASE 式 WHEN 値 …）は対象式が node.expr に来る
      const operand = node.expr ? x` ${exprToText(node.expr)}` : EMPTY_EXPR;
      const branches = toArray<any>(node.args).map((arg: any) => {
        if (arg?.type === 'else') return x`ELSE ${exprToText(arg.result)}`;
        const cond = exprToText(arg?.cond ?? arg?.condition);
        return x`WHEN ${cond} THEN ${exprToText(arg?.result)}`;
      });
      return x`CASE${operand} ${joinExpr(branches, ' ')} END`;
    }
    case 'cast': {
      return x`CAST(${exprToText(node.expr)} AS ${originalCastType(node) ?? formatCastTarget(node.target)})`;
    }
    case 'datatype':
      // 型を引数に取る関数の型。素通しすると AST の JSON が表示に出る
      return plainExpr(formatCastTarget(node));
    case 'subquery': {
      const inner = node.subquery?.ast ?? node.subquery ?? node.ast;
      if (inner?.type === 'select') {
        noteEmbeddedSubquery(inner);
        return plainExpr(summarizeSelect(inner));
      }
      return plainExpr('(subquery)');
    }
    default: {
      // `SET col = (SELECT …)` のように、型を持たず ast だけを抱えたノードが来る
      const inner = extractSubquerySelectAst(node);
      if (inner) {
        noteEmbeddedSubquery(inner);
        return plainExpr(summarizeSelect(inner));
      }
      if (node.value !== undefined) return plainExpr(String(node.value));
      if (node.raw) return plainExpr(node.raw);
      return plainExpr(JSON.stringify(node));
    }
  }
}

function extractSubquerySelectAst(node: any): any | null {
  if (!node) return null;
  if (node.type === 'subquery') {
    const inner = node.subquery?.ast ?? node.subquery;
    return inner?.type === 'select' ? inner : null;
  }
  if (node.ast?.type === 'select') return node.ast;
  if (node.type === 'select') return node;
  if (node.type === 'expr_list') {
    for (const item of toArray<any>(node.value)) {
      const found = extractSubquerySelectAst(item);
      if (found) return found;
    }
  }
  return null;
}

/**
 * サブクエリを `(SELECT 1列 FROM t)` のように要約する。UNION などの集合演算なら、
 * 2 本目以降のブランチも演算子付きでつなぐ（先頭のブランチだけにすると、ほかのブランチの表が画面から消える）
 */
function summarizeSelect(ast: any): string {
  const parts = collectUnionBranches(ast).map(
    (branch, index) => `${index === 0 ? '' : `${branch.unionOp} `}${summarizeSingleSelect(branch.ast)}`,
  );
  return `(${parts.join(' ')})`;
}

function summarizeSingleSelect(ast: any): string {
  const from = toArray<any>(ast.from);
  const first = from[0];
  const cols = toArray<any>(ast.columns).length;
  // FROM がサブクエリなら、その別名で書く。別名が無ければ、画面に出す名前（派生テーブル）で書く
  if (first?.expr?.ast?.type === 'select') return `SELECT ${cols}列 FROM ${first.as ? displayIdentifier(first.as) : '派生テーブル'}`;
  // `EXISTS (SELECT 1 FROM DUAL)`。DUAL は名前を持たないので、そのままだと「FROM ?」になる
  if (first?.type === 'dual') return `SELECT ${cols}列 FROM DUAL`;
  return `SELECT ${cols}列 FROM ${first?.table ? displayIdentifier(String(first?.table)) : '?'}`;
}

function normalizeSetOp(op: string | undefined): string {
  if (!op) return 'UNION';
  // DISTINCT は書かないときと同じ（Oracle Database 23ai Free が受け付ける）
  return op.replace(/\s+/g, ' ').trim().toUpperCase().replace(/ DISTINCT$/, '');
}

function collectUnionBranches(root: any): Array<{ ast: any; unionOp?: string }> {
  const branches: Array<{ ast: any; unionOp?: string }> = [{ ast: root }];
  let node = root;
  while (node._next) {
    branches.push({ ast: node._next, unionOp: normalizeSetOp(node.set_op) });
    node = node._next;
  }
  return branches;
}

function withConditionSpan(node: ConditionNode, astNode: any): ConditionNode {
  const sourceSpan = toSourceSpan(astNode?.loc);
  return sourceSpan ? { ...node, sourceSpan } : node;
}

function normalizeJoinType(join: string | undefined): JoinType {
  if (!join) return 'INNER JOIN';
  const upper = join.toUpperCase().replace(/\s+/g, ' ').trim();
  if (upper.includes('LEFT')) return 'LEFT JOIN';
  if (upper.includes('RIGHT')) return 'RIGHT JOIN';
  if (upper.includes('FULL')) return 'FULL JOIN';
  if (upper.includes('CROSS')) return 'CROSS JOIN';
  if (upper === 'JOIN') return 'JOIN';
  return 'INNER JOIN';
}

function locStartOffset(node: any): number | null {
  const offset = node?.loc?.start?.offset;
  return typeof offset === 'number' ? offset : null;
}


/**
 * 前処理で取り除いた句は空白になって AST の範囲の外へ出る。
 * SELECT の終端を後続の空白ぶんだけ伸ばし、直後にあった句を取りこぼさないようにする
 */
function extendOverBlank(end: number): number {
  let i = end;
  while (i < processedSql.length && /\s/.test(processedSql[i]!)) i += 1;
  return i;
}

/** この SELECT が「自分のもの」として扱う前処理後オフセットの範囲判定 */
function selectRange(ast: any): { start: number; end: number } | null {
  const start = locStartOffset(ast);
  const end = ast?.loc?.end?.offset;
  if (start == null || typeof end !== 'number') return null;
  return { start, end: extendOverBlank(end) };
}

/**
 * 集合演算（UNION など）の全体の範囲。最初のブランチの始まりから、最後のブランチの終わりまで。
 * 最後のブランチの loc は後ろの空白まで伸びるので、取り除いた行制限句（全体に効くもの）もこの範囲に入る。
 * 入れ子の SELECT を外側の SELECT の範囲から除くのに使う。最初のブランチの範囲だけを除くと、
 * `(SELECT … UNION SELECT … FETCH FIRST 5 ROWS ONLY) d` の行制限句が外側の SELECT のものに見える
 */
function compoundSelectRange(ast: any): { start: number; end: number } | null {
  const range = selectRange(ast);
  if (!range) return null;
  let last = ast;
  while (last?._next) last = last._next;
  const lastRange = last === ast ? null : selectRange(last);
  let end = Math.max(range.end, lastRange?.end ?? range.end);
  // 括弧で囲んだ最後のブランチの後ろの行制限句（`(…) UNION (…) FETCH FIRST 3 ROWS ONLY`）も全体のもの
  const tail = last === ast ? parenthesizedSelectTailRowLimit(ast) : last?.parentheses_symbol ? compoundTailRowLimit(last) : undefined;
  if (tail) end = Math.max(end, tail.processedPos + 1);
  return { start: range.start, end };
}

/** ast の内側にある別の SELECT（サブクエリ・CTE・UNION の後続ブランチ）の範囲 */
function descendantSelectRanges(ast: any): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  const seen = new Set<unknown>();

  const walk = (node: any, isRoot: boolean): void => {
    if (!node || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) {
      for (const item of node) walk(item, false);
      return;
    }

    if (!isRoot && node.type === 'select') {
      const inner = compoundSelectRange(node);
      if (inner) ranges.push(inner);
      // 入れ子の内側はこの範囲に含まれるので、これ以上下りる必要はない
      return;
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === 'loc') continue;
      walk(value, false);
    }
  };

  walk(ast, true);
  return ranges;
}

/**
 * 前処理で取り除いた句を、それが書かれていた SELECT に割り当てる。
 * 入れ子 SELECT の範囲に入るものは内側のものなので除く
 */
function recordsOwnedBySelect<T extends { processedPos: number }>(
  ast: any,
  records: T[],
): T[] {
  if (records.length === 0) return [];
  const range = selectRange(ast);
  if (!range) return [];
  const excluded = descendantSelectRanges(ast);
  return records.filter((record) => {
    const pos = record.processedPos;
    if (pos < range.start || pos >= range.end) return false;
    return !excluded.some((inner) => pos >= inner.start && pos < inner.end);
  });
}

function hierarchicalForAst(ast: any): HierarchicalQuery | undefined {
  const [clause] = recordsOwnedBySelect(ast, hierarchicalClauses);
  if (!clause) return undefined;
  return {
    startWith: clause.startWith,
    connectBy: clause.connectBy,
    noCycle: clause.noCycle || undefined,
    sourceSpan: clause.sourceSpan,
    startWithSpan: clause.startWithSpan,
    connectBySpan: clause.connectBySpan,
  };
}

function hintsForAst(ast: any): OptimizerHint[] | undefined {
  const owned = recordsOwnedBySelect(ast, optimizerHints);
  if (owned.length === 0) return undefined;
  return owned.map((hint) => ({ text: hint.text, sourceSpan: hint.sourceSpan }));
}

interface RowLimitFields {
  limit?: string;
  limitSpan?: SourceSpan;
  offset?: string;
  offsetSpan?: SourceSpan;
  rowLimitPercent?: boolean;
  rowLimitWithTies?: boolean;
  rowLimitSpan?: SourceSpan;
}

function rowLimitForAst(ast: any): RowLimitFields {
  const [limit] = recordsOwnedBySelect(ast, rowLimits);
  return rowLimitFields(limit ?? parenthesizedSelectTailRowLimit(ast));
}

/**
 * `(SELECT …) ORDER BY a FETCH FIRST 3 ROWS ONLY` のように、括弧で囲んだ SELECT の外に書いた行制限句。
 * `x IN (SELECT …) ORDER BY y FETCH …` の行制限句は外側の SELECT のものなので、括弧の前が文か括弧の始まりのときだけ見る
 */
function parenthesizedSelectTailRowLimit(ast: any): RowLimitInfo | undefined {
  const start = locStartOffset(ast);
  if (!ast?.parentheses_symbol || ast._next || start == null) return undefined;
  const masked = maskedProcessedSql();
  if (!/^(?:[\s(]*\()?\s*\(\s*$|\(\s*\(\s*$/.test(masked.slice(0, start))) return undefined;
  const tail = compoundTailRowLimit(ast);
  const between = tail && masked.slice(ast.loc.end.offset, tail.processedPos);
  return between !== undefined && /^\s*\)\s*(?:ORDER\s+BY\b[^]*)?$/i.test(between) ? tail : undefined;
}

function rowLimitFields(limit: RowLimitInfo | undefined): RowLimitFields {
  if (!limit) return {};
  return {
    limit: limit.count,
    limitSpan: limit.countSpan,
    offset: limit.offset,
    offsetSpan: limit.offsetSpan,
    rowLimitPercent: limit.percent || undefined,
    rowLimitWithTies: limit.withTies || undefined,
    rowLimitSpan: limit.sourceSpan,
  };
}

/**
 * ORDER BY エントリの直後にあった NULLS FIRST / LAST を拾う。
 * SQL パーサーは数値（`ORDER BY 2 DESC NULLS LAST` の 2）に位置を返さないので、そのときは、この SELECT が持つ記録
 * （ownerAst。入れ子の SELECT の中は除く）のうち、直前が同じ数値と並び順のものを選ぶ。分析関数の ORDER BY には位置を
 * 書けない（SQL Language Reference「Analytic Functions」）ので、数値の直後の NULLS はこの ORDER BY のもの
 */
function nullsOrderFor(entry: any, ownerAst?: any): NullsOrderInfo | undefined {
  if (entry?.expr?.type === 'number' && !entry.expr.loc) {
    const candidates = ownerAst ? recordsOwnedBySelect(ownerAst, nullsOrders) : nullsOrders;
    return candidates.find((info) => {
      const before = /(?<![\w.$#])(\d+)(?:\s+(ASC|DESC))?\s*$/i.exec(processedSql.slice(0, info.processedPos));
      return before?.[1] === String(entry.expr.value) && (before[2]?.toUpperCase() ?? '') === (entry.type ?? '').toUpperCase();
    });
  }
  const end = entry?.expr?.loc?.end?.offset;
  if (typeof end !== 'number' || nullsOrders.length === 0) return undefined;
  return nullsOrders.find((info) => {
    if (info.processedPos < end) return false;
    const between = processedSql.slice(end, info.processedPos);
    return /^[\s]*(?:ASC|DESC)?[\s]*$/i.test(between);
  });
}

/** JOIN 種別の表示用文字列（NATURAL JOIN・旧式外部結合に対応） */
export function formatJoinDisplayType(
  join: Pick<JoinEdge, 'type' | 'isNatural' | 'fromWhereClause' | 'isOuterJoinOperator'>,
): string {
  if (join.isNatural) {
    const base = join.type === 'JOIN' ? 'INNER JOIN' : join.type;
    return `NATURAL ${base}`;
  }
  // FROM 句ではなく WHERE 句に結合条件が書かれていることを図の上でも分かるようにする
  if (join.isOuterJoinOperator) return `${join.type}（(+)）`;
  if (join.fromWhereClause && join.type !== 'CROSS JOIN') return `${join.type}（WHERE）`;
  return join.type;
}

/**
 * FROM の要素の終わり（ON があれば ON の終わり）。SQL パーサーは派生テーブル（FROM のサブクエリ）に位置を返さないので、
 * その表の範囲（derivedTableSourceSpan で補ったもの。前処理後の SQL の座標）で補う
 */
function fromEntryRegionEnd(entry: any, table: TableRef | undefined): number {
  return entry?.on?.loc?.end?.offset ?? entry?.loc?.end?.offset ?? table?.sourceSpan?.end ?? 0;
}

function fromEntryTableStart(entry: any, table: TableRef): number | null {
  const offset = entry?.loc?.start?.offset ?? table.sourceSpan?.start;
  return typeof offset === 'number' ? offset : null;
}

/** 同一 FROM 内で、このテーブルを導入する最初の JOIN が NATURAL 由来か */
function isNaturalJoinEntry(entry: any, table: TableRef, prevEntry: any | null, prevTable: TableRef | undefined): boolean {
  if (naturalJoinStarts.length === 0 || !processedSql) return false;
  const tableStart = fromEntryTableStart(entry, table);
  if (tableStart == null) return false;

  const regionStart = prevEntry ? fromEntryRegionEnd(prevEntry, prevTable) : 0;
  if (tableStart <= regionStart) return false;

  const slice = processedSql.slice(regionStart, tableStart);
  const re = /\b(?:INNER|LEFT|RIGHT|FULL|CROSS)\s+JOIN\b/gi;
  const first = re.exec(slice);
  if (!first) return false;

  return naturalJoinStarts.includes(regionStart + first.index);
}

function parseWithClause(withClauses: any[] | null | undefined): CteRef[] {
  if (!withClauses?.length) return [];

  return withClauses.map((entry) => {
    const name = entry.name?.value ?? String(entry.name ?? 'cte');
    const innerAst = entry.stmt?.ast;
    const query =
      innerAst?.type === 'select'
        ? buildNestedSelect(innerAst)
        : buildSelectParsed({ type: 'select', columns: ['*'], from: [] });
    const columns = toArray<any>(entry.columns)
      .map((column: any) => formatIdentifier(column?.column ?? column))
      .filter(Boolean);
    return {
      name,
      columns: columns.length > 0 ? columns : undefined,
      query,
      sourceSpan: toSourceSpan(entry.loc),
    };
  });
}

/** WITH の名前と表の名前が同じか。引用符なしの名前は、大文字小文字を区別しない */
function isSameName(a: string, b: string): boolean {
  return a.toUpperCase() === b.toUpperCase();
}

function attachCteDefinitions(tables: TableRef[], ctes: CteRef[]): TableRef[] {
  if (!ctes.length) return tables;

  // 同じ名前の CTE があるときは、内側（後ろ）のものを読む
  const innerFirst = [...ctes].reverse();
  return tables.map((table) => {
    // CTE を読むのは、schema を付けずに CTE の名前を書いた表だけ。別名が CTE の名前と同じ表（`FROM orders c`）は、実テーブル
    const cte = table.schema ? undefined : innerFirst.find(({ name }) => isSameName(name, table.table));
    if (!cte) return table;

    return {
      ...table,
      cteName: cte.name,
      isDerived: true,
      derivedQuery: cte.query,
      displayName: `${cte.name}（CTE）`,
      table: cte.name,
      alias: table.alias && table.alias !== table.table ? table.alias : cte.name,
    };
  });
}

function applyCtesToQuery(query: ParsedQuery, ctes: CteRef[]): ParsedQuery {
  if (!ctes.length) return query;
  return {
    ...query,
    ctes,
    tables: attachCteDefinitions(query.tables, ctes),
  };
}

/** オペランドの直後に旧式外部結合演算子 `(+)` が書かれていたか */
function hasOuterJoinMarkerAfter(operand: any): boolean {
  const end = operand?.loc?.end?.offset;
  if (typeof end !== 'number' || outerJoinMarkers.length === 0) return false;
  return outerJoinMarkers.some((marker) => {
    if (marker.processedPos < end) return false;
    return processedSql.slice(end, marker.processedPos).trim().length === 0;
  });
}

function outerJoinSideOf(node: any): 'left' | 'right' | undefined {
  if (hasOuterJoinMarkerAfter(node.right)) return 'right';
  if (hasOuterJoinMarkerAfter(node.left)) return 'left';
  return undefined;
}

function isRownumRef(node: any): boolean {
  return (
    node?.type === 'column_ref' &&
    !node.table &&
    formatIdentifier(node.column).toUpperCase() === 'ROWNUM'
  );
}

/** ROWNUM <= n のような行数制限条件か */
function isRownumComparison(node: any): boolean {
  return isRownumRef(node?.left) || isRownumRef(node?.right);
}

/**
 * 内側のサブクエリやほかの CTE から読む CTE にも、その名前を持たせる。
 * 持たせないと実テーブルに見え、WITH の中身も「サブクエリ」の欄に出ない。
 * 中身（derivedQuery）は、同じ階層の表が持っていなければ、最初に読む 1 か所にだけ持たせる。
 * すべてに持たせると、CTE が CTE を 2 回ずつ読む SQL で、木の大きさが段数に対して指数的に増える
 */
function labelNestedCteReferences(root: ParsedQuery): ParsedQuery {
  interface CteScope {
    cte: CteRef;
    /** この CTE の本体から見える CTE。Oracle では自分も入る（本体で自分の名前を読むと再帰になる） */
    visible: CteScope[];
    attached: boolean;
  }
  const seen = new Set<ParsedQuery>();
  const scopeOf = new Map<ParsedQuery, CteScope>();
  const used = new Set<CteRef>();
  /** 本体をたどっている途中の CTE。その中からの参照は再帰なので、中身を持たせると輪になる */
  const active = new Set<CteScope>();

  const visitCondition = (node: ConditionNode | undefined, scopes: CteScope[]): void => {
    if (!node) return;
    node.children?.forEach((child) => visitCondition(child, scopes));
    if (node.nestedQuery) visit(node.nestedQuery, scopes);
  };
  const visit = (query: ParsedQuery, outer: CteScope[]): void => {
    if (seen.has(query)) return;
    seen.add(query);
    let scopes = outer;
    for (const cte of query.ctes ?? []) {
      // UNION のブランチは、最上位と同じ CTE を持つ
      let scope = scopeOf.get(cte.query);
      if (!scope) {
        scope = { cte, visible: scopes, attached: false };
        scope.visible = [...scopes, scope];
        scopeOf.set(cte.query, scope);
      }
      scopes = [...scopes, scope];
    }
    query.tables = query.tables.map((table) => {
      if (table.schema) return table;
      const scope = [...scopes].reverse().find(({ cte }) => isSameName(cte.name, table.table));
      if (!scope || (table.isDerived && table.cteName !== scope.cte.name)) return table;
      if (!active.has(scope)) used.add(scope.cte);
      if (table.isDerived) {
        scope.attached = true;
        return table;
      }
      const attach = !scope.attached && !active.has(scope);
      if (attach) scope.attached = true;
      return { ...table, cteName: scope.cte.name, nestedCte: true, ...(attach ? { derivedQuery: scope.cte.query } : {}) };
    });
    for (const { derivedQuery } of query.tables) {
      if (!derivedQuery) continue;
      const scope = scopeOf.get(derivedQuery);
      if (scope) visitBody(scope);
      else visit(derivedQuery, scopes);
    }
    visitCondition(query.where, scopes);
    visitCondition(query.having, scopes);
    query.joins.forEach((join) => visitCondition(join.conditionRoot, scopes));
    query.embeddedSubqueries?.forEach((sub) => visit(sub, scopes));
    // ブランチから見える WITH は、ブランチが自分で持っている。`(WITH d … SELECT …) UNION SELECT … FROM d` の
    // 最上位の WITH は、括弧の中の最初のブランチだけのもの
    query.unionBranches?.forEach((branch) => visit(branch.query, outer));
    query.ctes?.forEach((cte) => visitBody(scopeOf.get(cte.query)!));
  };
  const visitBody = (scope: CteScope): void => {
    if (active.has(scope)) return;
    active.add(scope);
    visit(scope.cte.query, scope.visible);
    active.delete(scope);
  };
  visit(root, []);
  for (const { cte } of scopeOf.values()) {
    if (!used.has(cte)) cte.unused = true;
  }
  return root;
}

type ConditionDraft = Omit<ConditionNode, 'label' | 'left' | 'right' | 'exprs'> & {
  label: ExprPiece;
  left?: ExprPiece;
  right?: ExprPiece;
};

/** 条件のノード。label・left・right の文字列と一緒に、表の参照の位置（exprs）を持たせる */
function conditionNode(draft: ConditionDraft): ConditionNode {
  const { label, left, right, ...rest } = draft;
  const labelExpr = concatExpr(label);
  const leftExpr = left === undefined ? undefined : concatExpr(left);
  const rightExpr = right === undefined ? undefined : concatExpr(right);
  return {
    ...rest,
    label: labelExpr.text,
    ...(leftExpr ? { left: leftExpr.text } : {}),
    ...(rightExpr ? { right: rightExpr.text } : {}),
    exprs: { label: labelExpr, ...(leftExpr ? { left: leftExpr } : {}), ...(rightExpr ? { right: rightExpr } : {}) },
  };
}

function parseComparison(node: any): ConditionNode {
  const left = exprToText(node.left);
  const right = exprToText(node.right);
  const outerJoinSide = outerJoinSideOf(node);
  const markerText = (side: 'left' | 'right') => (outerJoinSide === side ? '(+)' : '');
  return withConditionSpan(
    conditionNode({
      id: nextId('cond'),
      type: 'comparison',
      label: x`${left}${markerText('left')} ${node.operator} ${right}${markerText('right')}${formatEscapeClause(node)}`,
      operator: node.operator,
      left,
      right,
      ...(outerJoinSide ? { outerJoinSide } : {}),
      ...(isRownumComparison(node) ? { isRownum: true } : {}),
    }),
    node,
  );
}

function parseComparisonWithSubquery(node: any): ConditionNode {
  const left = exprToText(node.left);
  const subAst = extractSubquerySelectAst(node.right);
  if (subAst) {
    return withConditionSpan(
      conditionNode({
        id: nextId('cond'),
        type: 'subquery',
        label: x`${left} ${node.operator} ${summarizeSelect(subAst)}`,
        operator: node.operator,
        left,
        nestedQuery: buildNestedSelect(subAst),
      }),
      node,
    );
  }
  return parseComparison(node);
}

/**
 * `NOT EXISTS (SELECT …)` の位置。SQL パーサーはこの形の条件に位置を返さない（`EXISTS (…)` には返す）ので、
 * 中の SELECT の位置から、前の `NOT EXISTS (` と後ろの `)` まで広げる。広げられなければ位置を持たせない
 */
function notExistsLoc(node: any): any | undefined {
  const inner = extractSubquerySelectAst(node.expr)?.loc;
  if (typeof inner?.start?.offset !== 'number' || typeof inner?.end?.offset !== 'number') return undefined;
  const masked = maskedProcessedSql();
  const head = /NOT\s+EXISTS\s*\(\s*$/i.exec(masked.slice(0, inner.start.offset));
  if (!head) return undefined;
  let end = inner.end.offset;
  while (end < masked.length && /\s/.test(masked[end]!)) end += 1;
  if (masked[end] !== ')') return undefined;
  return { start: { offset: head.index }, end: { offset: end + 1 } };
}

function parseConditionTree(node: any): ConditionNode | undefined {
  if (!node) return undefined;

  switch (node.type) {
    case 'binary_expr': {
      const op = node.operator?.toUpperCase?.() ?? node.operator;

      if (op === 'AND' || op === 'OR') {
        const children: ConditionNode[] = [];
        const left = parseConditionTree(node.left);
        const right = parseConditionTree(node.right);
        if (left) children.push(left);
        if (right) children.push(right);
        return withConditionSpan(
          conditionNode({
            id: nextId('cond'),
            type: op === 'AND' ? 'and' : 'or',
            label: op,
            operator: op,
            children,
          }),
          node,
        );
      }

      if (op === 'IS') {
        const left = exprToText(node.left);
        const right = exprToText(node.right);
        return withConditionSpan(
          conditionNode({
            id: nextId('cond'),
            type: 'is_null',
            label: x`${left} IS ${right}`,
            left,
            right,
          }),
          node,
        );
      }

      if (op === 'IN' || op === 'NOT IN') {
        const left = exprToText(node.left);
        const listed = node.right?.type === 'expr_list' ? toArray<any>(node.right.value) : [];
        // `a IN ((SELECT …), 5)` のように値と並べたサブクエリは、並びの中の値の 1 つ（下で値の並びとして読む）
        const subAst = listed.length > 1 ? null : extractSubquerySelectAst(node.right);
        if (subAst) {
          return withConditionSpan(
            conditionNode({
              id: nextId('cond'),
              type: 'in',
              label: x`${left} ${node.operator} ${summarizeSelect(subAst)}`,
              operator: node.operator,
              left,
              nestedQuery: buildNestedSelect(subAst),
            }),
            node,
          );
        }
        const values =
          node.right?.type === 'expr_list'
            ? joinExpr(toArray<any>(node.right.value).map((a: any) => exprToText(a)), ', ')
            : exprToText(node.right);
        return withConditionSpan(
          conditionNode({
            id: nextId('cond'),
            type: 'in',
            label: x`${left} ${node.operator} (${values})`,
            operator: node.operator,
            left,
            right: values,
          }),
          node,
        );
      }

      if (op === 'BETWEEN' || op === 'NOT BETWEEN') {
        const left = exprToText(node.left);
        const [low, high] =
          node.right?.type === 'expr_list'
            ? toArray<any>(node.right.value).map((a: any) => exprToText(a))
            : [exprToText(node.right), EMPTY_EXPR];
        return withConditionSpan(
          conditionNode({
            id: nextId('cond'),
            type: 'between',
            label: x`${left} ${node.operator} ${low} AND ${high}`,
            operator: node.operator,
            left,
            right: x`${low} AND ${high}`,
          }),
          node,
        );
      }

      return parseComparisonWithSubquery(node);
    }

    case 'subquery': {
      const subAst = extractSubquerySelectAst(node);
      return withConditionSpan(
        conditionNode({
          id: nextId('cond'),
          type: 'subquery',
          label: summarizeSelect(subAst ?? node),
          nestedQuery: subAst ? buildNestedSelect(subAst) : undefined,
        }),
        node,
      );
    }

    case 'unary_expr': {
      const op = (node.operator?.toUpperCase?.() ?? node.operator ?? '').replace(/\s+/g, ' ').trim();

      if (op === 'NOT EXISTS' || op === 'EXISTS') {
        const subAst = extractSubquerySelectAst(node.expr);
        return withConditionSpan(
          conditionNode({
            id: nextId('cond'),
            type: 'exists',
            label: subAst ? `${op} ${summarizeSelect(subAst)}` : `${op} (subquery)`,
            nestedQuery: subAst ? buildNestedSelect(subAst) : undefined,
          }),
          node.loc ? node : { loc: notExistsLoc(node) },
        );
      }

      if (op === 'NOT') {
        const child = parseConditionTree(node.expr);
        return withConditionSpan(
          conditionNode({
            id: nextId('cond'),
            type: 'not',
            label: 'NOT',
            operator: 'NOT',
            children: child ? [child] : [],
          }),
          node,
        );
      }
      return withConditionSpan(
        conditionNode({
          id: nextId('cond'),
          type: 'raw',
          label: exprToText(node),
        }),
        node,
      );
    }

    case 'function': {
      const name = resolveFunctionName(node.name);
      const args = extractFunctionArgs(node);

      if (name === 'NOT') {
        const child = args[0] ? parseConditionTree(args[0]) : undefined;
        return withConditionSpan(
          conditionNode({
            id: nextId('cond'),
            type: 'not',
            label: 'NOT',
            operator: 'NOT',
            children: child ? [child] : [],
          }),
          node,
        );
      }

      if (name === 'IN') {
        const left = exprToText(args[0]);
        const values = joinExpr(args.slice(1).map((a: any) => exprToText(a)), ', ');
        return withConditionSpan(
          conditionNode({
            id: nextId('cond'),
            type: 'in',
            label: x`${left} IN (${values})`,
            left,
            right: values,
          }),
          node,
        );
      }

      if (name === 'EXISTS') {
        const subAst = extractSubquerySelectAst(args[0]);
        return withConditionSpan(
          conditionNode({
            id: nextId('cond'),
            type: 'exists',
            label: subAst ? `EXISTS ${summarizeSelect(subAst)}` : 'EXISTS (subquery)',
            nestedQuery: subAst ? buildNestedSelect(subAst) : undefined,
          }),
          node,
        );
      }

      if (name === 'BETWEEN') {
        const expr = exprToText(args[0]);
        const low = exprToText(args[1]);
        const high = exprToText(args[2]);
        return withConditionSpan(
          conditionNode({
            id: nextId('cond'),
            type: 'between',
            label: x`${expr} BETWEEN ${low} AND ${high}`,
            left: expr,
            right: x`${low} AND ${high}`,
          }),
          node,
        );
      }

      return withConditionSpan(
        conditionNode({
          id: nextId('cond'),
          type: 'function',
          label: exprToText(node),
        }),
        node,
      );
    }

    default:
      return withConditionSpan(
        conditionNode({
          id: nextId('cond'),
          type: 'raw',
          label: exprToText(node),
        }),
        node,
      );
  }
}

function enrichConditionTree(node: ConditionNode): ConditionNode {
  let enriched: ConditionNode = node;
  if (node.type === 'comparison' && node.operator?.toUpperCase() === 'LIKE') {
    enriched = { ...node, type: 'like' };
  }
  if (enriched.children?.length) {
    enriched = { ...enriched, children: enriched.children.map(enrichConditionTree) };
  }
  return normalizeConditionTree(enriched);
}

function parseColumns(columns: any[]): SelectColumn[] {
  if (!columns || columns.length === 0) return [{ expression: '*' }];

  return columns.map((col) => {
    if (col === '*' || col.expr?.type === 'star') {
      const sourceSpan = toSourceSpan(col.expr?.loc ?? col.loc);
      const star = col.expr?.table ? x`${refExpr(String(col.expr.table), String(col.expr.table))}.*` : plainExpr('*');
      return {
        expression: star.text,
        sourceSpan,
        exprs: { expression: star },
      };
    }
    const expr = col.expr ? exprToText(col.expr) : exprToText(col);
    const alias = col.as ?? col.alias;
    const sourceSpan = columnEntrySourceSpan(col);
    return { expression: expr.text, alias: alias || undefined, sourceSpan, exprs: { expression: expr } };
  });
}

/** 前処理後の SQL の、文字列・コメント・引用識別子を伏せたもの。列の範囲を補うときに使う */
function maskedProcessedSql(): string {
  if (maskedProcessedFor !== processedSql) {
    // 前処理で引用識別子を `…` にしているので、その中も伏せる
    maskedProcessed = maskNonCode(processedSql).replace(/`[^`]*`/g, (quoted) => ' '.repeat(quoted.length));
    maskedProcessedFor = processedSql;
  }
  return maskedProcessed;
}

function keywordAt(masked: string, pos: number, keyword: string): boolean {
  if (masked.slice(pos, pos + keyword.length).toUpperCase() !== keyword) return false;
  return !/[\w$#.]/.test(masked[pos - 1] ?? '') && !/[\w$#]/.test(masked[pos + keyword.length] ?? '');
}

/**
 * DUAL の範囲。パーサーは DUAL に位置を返さないので、SELECT の範囲の中の括弧の深さ 0 の `FROM DUAL` を探す。
 * 範囲が無いと、JOIN 図のノードや作用説明の行をクリックしても、SQL と連動しない
 */
function fillDualSpan(tables: TableRef[], ast: any): TableRef[] {
  const index = tables.findIndex((t) => t.table === 'dual' && !t.alias && !t.sourceSpan && !t.isDerived);
  if (index < 0) return tables;
  const astStart = ast?.loc?.start?.offset;
  const astEnd = ast?.loc?.end?.offset;
  if (typeof astStart !== 'number' || typeof astEnd !== 'number') return tables;
  const masked = maskedProcessedSql();
  let depth = 0;
  for (let i = astStart; i < astEnd; i++) {
    const ch = masked[i]!;
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    if (depth !== 0 || !keywordAt(masked, i, 'FROM')) continue;
    const dual = /^\s+(DUAL)(?![\w$#])/i.exec(masked.slice(i + 'FROM'.length, astEnd));
    if (!dual) return tables;
    const start = i + 'FROM'.length + dual[0].length - dual[1]!.length;
    return tables.map((t, k) => (k === index ? { ...t, sourceSpan: { start, end: start + dual[1]!.length } } : t));
  }
  return tables;
}

/**
 * パーサが位置（loc）を返さない列（CASE 式・文字列や数値・NULL など）の範囲を補う。
 * 範囲が無いと、その列をクリックしても、エディタのカーソルを置いても、SQL と連動しない。
 * SELECT の範囲の中で、括弧の深さ 0 の SELECT から FROM までを、深さ 0 のカンマで区切る
 * （WITH の定義やサブクエリは括弧の中にあるので数えない）。
 * 区切った数が列の数と合わないときは補わない
 */
function fillMissingColumnSpans(columns: SelectColumn[], ast: any): SelectColumn[] {
  if (columns.every((column) => column.sourceSpan)) return columns;
  const astStart = ast?.loc?.start?.offset;
  const astEnd = ast?.loc?.end?.offset;
  if (typeof astStart !== 'number' || typeof astEnd !== 'number') return columns;
  const masked = maskedProcessedSql();

  let listStart: number | undefined;
  let listEnd: number | undefined;
  const commas: number[] = [];
  let depth = 0;
  for (let i = astStart; i < astEnd; i++) {
    const ch = masked[i]!;
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    if (depth !== 0) continue;
    if (listStart === undefined) {
      if (keywordAt(masked, i, 'SELECT')) {
        listStart = i + 'SELECT'.length;
        const modifier = /^\s*(?:DISTINCT|UNIQUE|ALL)\b/i.exec(masked.slice(listStart, astEnd));
        if (modifier) listStart += modifier[0].length;
        i = listStart - 1;
      }
    } else if (ch === ',') {
      commas.push(i);
    } else if (keywordAt(masked, i, 'FROM')) {
      listEnd = i;
      break;
    }
  }
  if (listStart === undefined || listEnd === undefined) return columns;

  const bounds = [listStart, ...commas, listEnd];
  if (bounds.length - 1 !== columns.length) return columns;
  return columns.map((column, index) => {
    if (column.sourceSpan) return column;
    let start = index === 0 ? bounds[0]! : bounds[index]! + 1;
    let end = bounds[index + 1]!;
    // 文字列の中も伏せてあるので、空白かどうかは前処理後の SQL の文字で見る。
    // 範囲の後ろのコメントは trimParsedQuerySpanEnds が除く
    for (;;) {
      while (start < end && /\s/.test(processedSql[start]!)) start += 1;
      const comment = /^(?:--[^\n]*|\/\*[\s\S]*?\*\/)/.exec(processedSql.slice(start, end));
      if (!comment) break;
      start += comment[0].length;
    }
    while (end > start && /\s/.test(processedSql[end - 1]!)) end -= 1;
    return end > start ? { ...column, sourceSpan: { start, end } } : column;
  });
}

/**
 * インラインビューの範囲（`(SELECT …) v`）。パーサは FROM の項目としての位置を返さないので、
 * 中の SELECT の範囲から、囲む括弧と後ろの別名まで広げる。範囲が無いと、JOIN 図のノードや
 * 作用の説明の行をクリックしても、SQL と連動しない
 */
function derivedTableSourceSpan(inner: SourceSpan | undefined, alias: string | undefined): SourceSpan | undefined {
  if (!inner) return undefined;
  const masked = maskedProcessedSql();
  // 中の SELECT の前に続く「(」のうち、いちばん外のものがインラインビューの始まり。
  // `((SELECT …) UNION ALL (SELECT …)) d` では、中の SELECT の範囲の前に「(」が 2 つ並ぶ
  let open = -1;
  for (let i = inner.start - 1; i >= 0; i--) {
    const ch = masked[i]!;
    if (/\s/.test(ch)) continue;
    if (ch !== '(') break;
    open = i;
  }
  if (open < 0) return inner;
  const close = readBalancedParenEnd(masked, open);
  if (close == null) return inner;
  if (!alias) return { start: open, end: close };
  // 括弧と別名のあいだの空白・コメント・AS を飛ばす（伏せた SQL では、コメントは空白になっている）
  let pos = close;
  const skipBlank = () => {
    while (pos < masked.length && /\s/.test(masked[pos]!) && processedSql[pos] !== '`') pos += 1;
  };
  skipBlank();
  const as = /^AS(?![\w$#])/i.exec(masked.slice(pos));
  if (as) {
    pos += as[0].length;
    skipBlank();
  }
  const name = /^(?:`(?:[^`]|``)*`|[^\s,()]+)/.exec(processedSql.slice(pos))?.[0];
  // 取り出した語が別名と違うとき（`… ) UNION` のように、括弧の後ろが別名でないとき）は、別名を範囲に入れない
  const unquoted = name?.startsWith('`') ? name.slice(1, -1).replace(/``/g, '`') : name;
  if (!name || unquoted?.toUpperCase() !== alias.toUpperCase()) return { start: open, end: close };
  return { start: open, end: pos + name.length };
}

const PARENTHESIZED_JOIN_MESSAGE =
  '括弧でまとめた JOIN（例: a LEFT JOIN (b JOIN c ON …) ON …）には対応していません';

function buildTableRef(entry: any, index: number): TableRef {
  const sourceSpan = toSourceSpan(entry.loc);

  // `a LEFT JOIN (b JOIN c ON …) ON …` は括弧の中が配列で来る。
  // 1 つのテーブルとして読むと b と c が図から消え、`table_1` という実在しない名前が出る
  if (Array.isArray(entry.expr)) throw new Error(PARENTHESIZED_JOIN_MESSAGE);

  // Oracle の DUAL は 1 行 1 列のダミー表。パーサは table 名を持たない特別なノードを返す
  if (entry.type === 'dual') {
    return {
      id: nextId('tbl'),
      table: 'dual',
      displayName: 'dual（1行のダミー表）',
      sourceSpan,
    };
  }

  if (entry.expr?.ast?.type === 'select') {
    // Oracle はインラインビューに別名を付けなくてよい（`SELECT * FROM (SELECT …) WHERE ROWNUM <= 10`）。
    // 別名が無いときは、画面で読める名前を付ける。内部の仮の名前（derived_0）は SQL にも画面にも無い語になる
    // 別名が無いときは別名を持たせない。SQL に無い別名を JOIN 図や別名のツールチップに出さないため
    const givenAlias = entry.as ?? entry.alias;
    const name = givenAlias ?? `派生テーブル${index + 1}`;
    const derivedQuery = buildNestedSelect(entry.expr.ast);
    const span = toSourceSpan(entry.expr?.loc) ?? derivedQuery.sourceSpan;
    if (givenAlias && JOIN_GROUP_ALIAS_RE.test(givenAlias)) {
      const label = joinGroupLabel(derivedQuery, (table) => table.alias ?? formatTableName(table.schema, table.table));
      const groupSpan = sourceSpan ?? derivedTableSourceSpan(span, givenAlias);
      return {
        id: nextId('tbl'),
        table: label,
        displayName: label,
        isDerived: true,
        joinGroupNames: derivedQuery.tables.flatMap((table) => table.joinGroupNames ?? [table.alias ?? table.table]),
        derivedQuery: { ...derivedQuery, sourceSpan: groupSpan },
        sourceSpan: groupSpan,
      };
    }
    return {
      id: nextId('tbl'),
      table: name,
      alias: givenAlias,
      displayName: givenAlias ? `${name}（派生テーブル）` : `${name}（別名なし）`,
      isDerived: true,
      isLateral: /^LATERAL$/i.test(String(entry.prefix ?? '')) || undefined,
      derivedQuery: span ? { ...derivedQuery, sourceSpan: span } : derivedQuery,
      sourceSpan: sourceSpan ?? derivedTableSourceSpan(span, givenAlias),
    };
  }

  const table = entry.table ?? entry.name ?? `table_${index}`;
  const schema = entry.db ?? entry.schema;
  const alias = entry.as ?? entry.alias;
  const displayName = alias || formatTableName(schema, table);
  return {
    id: nextId('tbl'),
    schema: schema || undefined,
    table,
    alias: alias || undefined,
    displayName,
    sourceSpan,
  };
}

interface ParsedJoinCondition {
  condition: string;
  parts?: { left: string; operator: string; right: string };
  conditionRoot?: ConditionNode;
  exprs?: JoinEdgeExprs;
}

function parseJoinCondition(on: any): ParsedJoinCondition {
  if (!on) return { condition: NO_JOIN_CONDITION };

  let conditionRoot = parseConditionTree(on);
  if (conditionRoot) conditionRoot = enrichConditionTree(conditionRoot);
  const conditionExpr = conditionRoot ? formatJoinConditionExpr(conditionRoot) : exprToText(on);
  const condition = conditionExpr.text;

  if (on.type === 'binary_expr' && on.operator === '=') {
    const left = exprToText(on.left);
    const right = exprToText(on.right);
    return {
      condition,
      conditionRoot,
      parts: { left: left.text, operator: '=', right: right.text },
      exprs: { condition: conditionExpr, left, right },
    };
  }

  return { condition, conditionRoot, exprs: { condition: conditionExpr } };
}

function tableJoinQualifier(table: TableRef): string {
  return table.alias ?? table.table;
}

function parseUsingColumnName(entry: unknown): string {
  if (typeof entry === 'string') return entry;
  if (entry && typeof entry === 'object') {
    const value = (entry as { value?: unknown; column?: unknown }).value
      ?? (entry as { column?: unknown }).column;
    if (typeof value === 'string') return value;
  }
  return '';
}

function formatUsingClause(columns: string[]): string {
  return `USING (${columns.join(', ')})`;
}

function buildUsingComparison(
  column: string,
  source: TableRef,
  target: TableRef,
): ConditionNode {
  const qualified = (table: TableRef) => x`${refExpr(tableJoinQualifier(table), tableJoinQualifier(table))}.${column}`;
  const left = qualified(source);
  const right = qualified(target);
  return conditionNode({
    id: nextId('cond'),
    type: 'comparison',
    label: x`${left} = ${right}`,
    operator: '=',
    left,
    right,
  });
}

function parseUsingJoinCondition(
  using: unknown[],
  source: TableRef,
  target: TableRef,
): ParsedJoinCondition {
  const columns = using.map(parseUsingColumnName).filter(Boolean);
  if (columns.length === 0) return { condition: NO_JOIN_CONDITION };

  const comparisons = columns.map((col) => buildUsingComparison(col, source, target));
  const conditionRoot = enrichConditionTree(
    comparisons.length === 1
      ? comparisons[0]!
      : {
          id: nextId('cond'),
          type: 'and',
          label: 'AND',
          operator: 'AND',
          children: comparisons,
        },
  );

  const first = comparisons[0]!;
  const parts =
    comparisons.length === 1
      ? { left: first.left!, operator: '=', right: first.right! }
      : undefined;

  return {
    condition: formatUsingClause(columns),
    conditionRoot,
    parts,
    exprs: {
      condition: plainExpr(formatUsingClause(columns)),
      ...(parts ? { left: first.exprs?.left, right: first.exprs?.right } : {}),
    },
  };
}

function parseJoinConditionFromEntry(
  entry: any,
  source: TableRef,
  target: TableRef,
): ParsedJoinCondition {
  const using = toArray(entry?.using);
  if (using.length > 0) {
    return parseUsingJoinCondition(using, source, target);
  }
  return parseJoinCondition(entry.on);
}

interface FromClauseResult {
  tables: TableRef[];
  joins: JoinEdge[];
  /** カンマ結合で並べられたテーブル（結合条件は WHERE 句にある） */
  commaJoinedIndexes: number[];
}

function parseFromClause(from: any[]): FromClauseResult {
  const tables: TableRef[] = [];
  const joins: JoinEdge[] = [];
  const commaJoinedIndexes: number[] = [];

  // `FROM (a JOIN b ON …)` のように FROM 句全体を括弧で囲むと、配列ではなく 1 つのオブジェクトで来る
  if (from && !Array.isArray(from)) throw new Error(PARENTHESIZED_JOIN_MESSAGE);
  if (!from || from.length === 0) return { tables, joins, commaJoinedIndexes };

  from.forEach((entry, index) => {
    const tableRef = buildTableRef(entry, index);
    tables.push(tableRef);

    if (index === 0) return;

    // JOIN キーワードが無い＝カンマ結合。結合条件は WHERE 句にあるので後段で組み立てる
    if (!entry.join) {
      commaJoinedIndexes.push(index);
      return;
    }

    const joinType = normalizeJoinType(entry.join);
    const prevTable = tables[index - 1]!;
    const prevEntry = from[index - 1];
    const isNatural = isNaturalJoinEntry(entry, tableRef, prevEntry, prevTable);
    let { condition, parts, conditionRoot, exprs } = parseJoinConditionFromEntry(entry, prevTable, tableRef);

    // NATURAL JOIN は同じ名前の列で結ぶので、ON も USING も書けない（構文図 outer_join_clause・inner_cross_join_clause）
    if (isNatural && (entry.on || entry.using)) {
      throw new Error(`「${tableRef.alias ?? tableRef.table}」との NATURAL JOIN には、ON も USING も書けません`);
    }
    if (isNatural && condition === NO_JOIN_CONDITION) {
      condition = 'NATURAL JOIN';
      exprs = undefined;
    }

    // Oracle の [INNER] JOIN と外部結合には ON か USING が要る。書けるのは CROSS JOIN と NATURAL JOIN だけ
    // （Oracle Database 23 SQL Language Reference の構文図 inner_cross_join_clause / outer_join_clause）。
    // 受け付けると、Oracle では動かない SQL を直積や結合条件の無い外部結合として説明してしまう
    if (condition === NO_JOIN_CONDITION && joinType !== 'CROSS JOIN') {
      const name = tableRef.alias ?? tableRef.table;
      throw new Error(
        joinType === 'INNER JOIN' || joinType === 'JOIN'
          ? `「${name}」との JOIN に ON（結合条件）がありません。すべての組み合わせを作るなら CROSS JOIN と書いてください`
          : `「${name}」との ${joinType} に ON（結合条件）がありません。ON か USING で結合条件を書いてください`,
      );
    }

    joins.push({
      id: nextId('join'),
      type: joinType,
      sourceId: prevTable.id,
      targetId: tableRef.id,
      condition,
      conditionParts: parts,
      conditionRoot,
      isNatural: isNatural || undefined,
      sourceSpan: toSourceSpan(entry.on?.loc ?? entry.loc),
      ...(exprs ? { exprs } : {}),
    });
  });

  return { tables, joins, commaJoinedIndexes };
}

// ---------------------------------------------------------------------------
// カンマ結合 + WHERE 句の結合条件（Oracle の旧式結合）を JOIN として組み立てる
// ---------------------------------------------------------------------------

function tableQualifierKey(table: TableRef): string {
  return (table.alias ?? table.table).toUpperCase();
}

/** 名前の 1 つ分（`"E E"` のような引用識別子か、引用符なしの名前） */
const NAME_PART_SOURCE = String.raw`(?:"(?:[^"]|"")*"|[\p{L}\p{N}\p{M}_$#]+)`;
/** 式の先頭の表の参照の前に書けるもの（空白と、schema 付きの参照の `sch.`） */
const LEADING_SCHEMA_RE = new RegExp(String.raw`^\s*(?:${NAME_PART_SOURCE}\s*\.\s*)?$`, 'u');

function unquoteNamePart(part: string): string {
  return part.startsWith('"') ? part.slice(1, -1).replace(/""/g, '"') : part;
}

/**
 * `e.deptno` のような修飾付き参照から、対応するテーブルの添字を引く。式の先頭にある表の参照だけを見る。
 * 参照は、式を組み立てたときに記録したもの（ExprText）を使う。式の文字列を読み直すと、
 * パッケージの関数の呼び出し（`p.f(1)` の p）を表の参照と取り違える
 */
function tableIndexOfExpression(expression: ExprText, tables: TableRef[]): number {
  const ref = expression.refs[0];
  if (!ref) return -1;
  const before = expression.text.slice(0, ref.start);
  if (ref.schema === undefined ? before.trim() !== '' : !LEADING_SCHEMA_RE.test(before)) return -1;
  const qualifier = ref.name.toUpperCase();
  const schema = ref.schema?.toUpperCase();
  return tables.findIndex((entry) =>
    expandJoinGroups([entry]).some(
      (table) =>
        tableQualifierKey(table) === qualifier &&
        (schema === undefined || (!table.alias && (table.schema ?? '').toUpperCase() === schema)),
    ),
  );
}

/** 条件の左辺か右辺の式。記録した式が無いときや表示と食い違うときは、表示の文字列から参照を読む */
function nodeSideExpr(node: ConditionNode, side: 'left' | 'right'): ExprText {
  return exprForText(node[side] ?? '', node.exprs?.[side], findQualifierReferences);
}

/** AND で連結された最上位の条件だけを集める（OR の下は結合条件として扱わない） */
function collectAndedConditions(node: ConditionNode | undefined, out: ConditionNode[] = []): ConditionNode[] {
  if (!node) return out;
  if (node.type === 'and') {
    for (const child of node.children ?? []) collectAndedConditions(child, out);
    return out;
  }
  out.push(node);
  return out;
}

interface DerivedJoinGroup {
  sourceIndex: number;
  targetIndex: number;
  nodes: ConditionNode[];
  /** 行が補われる側（(+) が付いた側） */
  optionalSide?: 'source' | 'target';
}

function groupJoinConditions(
  conditions: ConditionNode[],
  tables: TableRef[],
  eligible: Set<number>,
): DerivedJoinGroup[] {
  const groups = new Map<string, DerivedJoinGroup>();

  for (const node of conditions) {
    if (node.type !== 'comparison' && node.type !== 'like') continue;
    const leftIndex = tableIndexOfExpression(nodeSideExpr(node, 'left'), tables);
    const rightIndex = tableIndexOfExpression(nodeSideExpr(node, 'right'), tables);
    if (leftIndex < 0 || rightIndex < 0 || leftIndex === rightIndex) continue;
    if (!eligible.has(leftIndex) && !eligible.has(rightIndex)) continue;

    const sourceIndex = Math.min(leftIndex, rightIndex);
    const targetIndex = Math.max(leftIndex, rightIndex);
    const key = `${sourceIndex}-${targetIndex}`;
    const group = groups.get(key) ?? { sourceIndex, targetIndex, nodes: [] };
    group.nodes.push(node);

    if (node.outerJoinSide) {
      const markedIndex = node.outerJoinSide === 'left' ? leftIndex : rightIndex;
      group.optionalSide = markedIndex === sourceIndex ? 'source' : 'target';
    }
    groups.set(key, group);
  }

  return [...groups.values()].sort((a, b) => a.targetIndex - b.targetIndex || a.sourceIndex - b.sourceIndex);
}

/**
 * `b.fiscal_year(+) = 2024` のような (+) 付きの片側条件を、その表を補われる側に持つ結合へ足す。
 * Oracle はこれを結合条件の一部として扱う（ANSI の `ON … AND b.fiscal_year = 2024` 相当）ので、
 * 行の絞り込みではなく結合条件として見せる
 */
function attachOuterJoinFilters(
  conditions: ConditionNode[],
  tables: TableRef[],
  groups: DerivedJoinGroup[],
): void {
  if (groups.length === 0) return;

  for (const node of conditions) {
    if (!node.outerJoinSide) continue;
    if (node.type !== 'comparison' && node.type !== 'like') continue;

    const leftIndex = tableIndexOfExpression(nodeSideExpr(node, 'left'), tables);
    const rightIndex = tableIndexOfExpression(nodeSideExpr(node, 'right'), tables);
    // 両辺が表を指すものは結合条件として groupJoinConditions が既に取り込んでいる
    if (leftIndex >= 0 && rightIndex >= 0) continue;

    const markedIndex = node.outerJoinSide === 'left' ? leftIndex : rightIndex;
    if (markedIndex < 0) continue;

    const group = groups.find(
      (g) =>
        (g.optionalSide === 'source' && g.sourceIndex === markedIndex) ||
        (g.optionalSide === 'target' && g.targetIndex === markedIndex),
    );
    if (group) group.nodes.push(node);
  }
}

function combineConditionNodes(nodes: ConditionNode[]): ConditionNode {
  if (nodes.length === 1) return nodes[0]!;
  return {
    id: nextId('cond'),
    type: 'and',
    label: 'AND',
    operator: 'AND',
    children: nodes,
  };
}

/**
 * カンマ結合されたテーブルについて、WHERE 句の結合条件から JOIN 辺を作る。
 * `(+)` が付いた側が「行を補われる側」なので、外部結合の向きはそこから決まる
 */
function deriveJoinsFromWhere(
  tables: TableRef[],
  commaJoinedIndexes: number[],
  where: ConditionNode | undefined,
): JoinEdge[] {
  if (commaJoinedIndexes.length === 0) return [];

  const eligible = new Set(commaJoinedIndexes);
  const conditions = collectAndedConditions(where);
  const groups = groupJoinConditions(conditions, tables, eligible);
  attachOuterJoinFilters(conditions, tables, groups);
  const joins: JoinEdge[] = [];
  const connected = new Set<number>();

  for (const group of groups) {
    const source = tables[group.sourceIndex]!;
    const target = tables[group.targetIndex]!;
    const conditionRoot = combineConditionNodes(group.nodes);
    const conditionExpr = formatJoinConditionExpr(conditionRoot);
    const first = group.nodes[0]!;
    const type: JoinType =
      group.optionalSide === 'target'
        ? 'LEFT JOIN'
        : group.optionalSide === 'source'
          ? 'RIGHT JOIN'
          : 'INNER JOIN';

    joins.push({
      id: nextId('join'),
      type,
      sourceId: source.id,
      targetId: target.id,
      condition: conditionExpr.text,
      conditionParts:
        group.nodes.length === 1 && first.left && first.right && first.operator
          ? { left: first.left, operator: first.operator, right: first.right }
          : undefined,
      conditionRoot,
      fromWhereClause: true,
      isOuterJoinOperator: group.optionalSide ? true : undefined,
      sourceSpan: first.sourceSpan,
      exprs: {
        condition: conditionExpr,
        ...(group.nodes.length === 1 && first.left && first.right && first.operator
          ? { left: first.exprs?.left, right: first.exprs?.right }
          : {}),
      },
    });
    connected.add(group.sourceIndex);
    connected.add(group.targetIndex);
  }

  // 条件で結ばれなかったカンマ結合は直積。直前のテーブルへ CROSS JOIN として繋ぐ
  for (const index of commaJoinedIndexes) {
    if (connected.has(index)) continue;
    const target = tables[index]!;
    const source = tables[index - 1]!;
    joins.push({
      id: nextId('join'),
      type: 'CROSS JOIN',
      sourceId: source.id,
      targetId: target.id,
      condition: NO_JOIN_CONDITION,
      fromWhereClause: true,
    });
  }

  return joins;
}

/** 1 本の SELECT（UNION の 1 ブランチ）を解析する。UNION と WITH は呼び出し側が扱う */
function buildSelectParsed(ast: any): ParsedQuery {
  return collectEmbeddedSubqueries(() => buildSelectParsedCore(ast));
}

function buildSelectParsedCore(ast: any): ParsedQuery {
  const { tables, joins, commaJoinedIndexes } = parseFromClause(ast.from);

  let where = parseConditionTree(ast.where);
  if (where) where = enrichConditionTree(where);

  let having = parseConditionTree(ast.having);
  if (having) having = enrichConditionTree(having);

  const derivedJoins = deriveJoinsFromWhere(tables, commaJoinedIndexes, where);

  const groupEntries = toArray<any>(ast.groupby?.columns ?? ast.groupby);
  const groupSpans = groupEntries.some((g: any) => !g?.loc) ? clauseItemSpans(ast, 'GROUP', groupEntries.length) : [];
  const groupBy: SqlFragment[] = groupEntries.map((g: any, index: number) => {
    const expr = exprToText(g);
    return { text: expr.text, sourceSpan: toSourceSpan(g.loc) ?? groupSpans[index], exprs: { text: expr } };
  });

  const orderBy = parseOrderByEntries(ast.orderby, ast);

  const hints = hintsForAst(ast);

  return {
    rawSql: '',
    sourceSpan: toSourceSpan(ast?.loc),
    statementType: 'SELECT',
    tables: fillDualSpan(tables, ast),
    joins: [...joins, ...derivedJoins],
    where,
    having,
    columns: fillMissingColumnSpans(parseColumns(ast.columns), ast),
    windows: parseWindows(ast),
    groupBy,
    orderBy,
    ...rowLimitForAst(ast),
    distinct: Boolean(ast.distinct),
    hints,
    hintSpan: hints?.[0]?.sourceSpan,
    hierarchical: hierarchicalForAst(ast),
  };
}

/**
 * GROUP BY / ORDER BY の項目の範囲（前処理後の SQL の座標）を、SQL の文から求める。SQL パーサーは数値（`ORDER BY 2`）や
 * CASE 式に位置を返さないので、その項目は作用説明をクリックしても SQL を選べなかった。この SELECT の範囲の中で、括弧の外にある
 * 最後のキーワードから、括弧の外の `,` で項目を区切る。区切った数が項目の数と合わないときは使わない
 */
function clauseItemSpans(ast: any, keyword: 'GROUP' | 'ORDER', count: number): Array<SourceSpan | undefined> {
  const start = locStartOffset(ast);
  const end = ast?.loc?.end?.offset;
  if (start == null || typeof end !== 'number' || count === 0) return [];
  const masked = maskedProcessedSql();
  const keywordRe = keyword === 'GROUP' ? /^GROUP\s+BY\b/i : /^ORDER\s+(?:SIBLINGS\s+)?BY\b/i;
  const stopRe = /^(?:HAVING|ORDER|UNION|INTERSECT|MINUS|EXCEPT|FETCH|OFFSET|LIMIT|FOR|WINDOW|LOCK|INTO|WITH)\b/i;
  const atWord = (i: number) => /[A-Za-z]/.test(masked[i] ?? '') && !/[\w$#]/.test(masked[i - 1] ?? ' ');
  let depth = 0;
  let clauseStart = -1;
  for (let i = start; i < end; i += 1) {
    const ch = masked[i]!;
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (depth === 0 && atWord(i)) {
      const hit = keywordRe.exec(masked.slice(i, i + 24));
      if (hit) clauseStart = i + hit[0].length;
    }
  }
  if (clauseStart < 0) return [];
  const spans: Array<SourceSpan | undefined> = [];
  const pushItem = (from: number, to: number) => {
    const text = masked.slice(from, to);
    const lead = text.length - text.trimStart().length;
    const body = text.trim();
    spans.push(body ? { start: from + lead, end: from + lead + body.length } : undefined);
  };
  depth = 0;
  let itemStart = clauseStart;
  let i = clauseStart;
  for (; i < masked.length; i += 1) {
    const ch = masked[i]!;
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      if (depth === 0) break;
      depth -= 1;
    } else if (depth === 0 && ch === ',') {
      pushItem(itemStart, i);
      itemStart = i + 1;
    } else if (depth === 0 && (ch === ';' || (keyword === 'GROUP' && atWord(i) && stopRe.test(masked.slice(i, i + 12))))) {
      break;
    }
  }
  pushItem(itemStart, i);
  return spans.length === count ? spans : [];
}

function parseOrderByEntries(entries: any, ownerAst?: any): SqlFragment[] {
  const list = toArray<any>(entries);
  const itemSpans = ownerAst && list.some((o: any) => !o?.expr?.loc) ? clauseItemSpans(ownerAst, 'ORDER', list.length) : [];
  return list.map((o: any, index: number) => {
    const span = orderByEntrySourceSpan(o, processedSql) ?? itemSpans[index];
    const nulls = nullsOrderFor(o, ownerAst);
    // NULLS FIRST / LAST は前処理で空白に置き換わり、AST の範囲の外にある。項目の範囲はその終わりまで延ばす
    const nullsEnd = nulls ? nulls.processedPos + nulls.processedLength : undefined;
    const expr = formatOrderItem(o, ownerAst);
    return {
      text: expr.text,
      sourceSpan:
        span && nullsEnd !== undefined && nullsEnd > span.end ? { start: span.start, end: nullsEnd } : span,
      exprs: { text: expr },
    };
  });
}

/**
 * `(SELECT …) UNION (SELECT …) ORDER BY 1 FETCH FIRST 3 ROWS ONLY` のように、括弧で囲んだ最後のブランチの
 * 後ろに書いた行制限句。前処理で取り除いた位置が、最後のブランチの閉じ括弧の外（集合演算の全体）にあるものを返す。
 * 閉じ括弧の数で見るのは、派生テーブルの外（`(… UNION (…)) d FETCH …`）の行制限句と区別するため
 */
function compoundTailRowLimit(lastAst: any): RowLimitInfo | undefined {
  const lastEnd = lastAst?.loc?.end?.offset;
  if (typeof lastEnd !== 'number') return undefined;
  return rowLimits.find((record) => {
    if (record.processedPos < lastEnd) return false;
    const between = maskNonCode(processedSql.slice(lastEnd, record.processedPos));
    if (between.includes(';')) return false;
    const closes = (between.match(/\)/g) ?? []).length;
    const opens = (between.match(/\(/g) ?? []).length;
    return closes - opens === 1;
  });
}

/**
 * 入れ子の SELECT（派生テーブル・CTE の本体・サブクエリ）を解析する。
 * buildSelectParsed だけだと 2 本目以降の UNION ブランチと WITH 句を捨ててしまうので、
 * 最上位と同じ手順で組み立てる
 */
function buildNestedSelect(ast: any): ParsedQuery {
  return parseSelectQuery(ast, '');
}

function parseSelectQuery(ast: any, rawSql: string): ParsedQuery {
  const ctes = parseWithClause(ast.with);
  const branches = collectUnionBranches(ast);
  /** `(WITH d AS (…) SELECT …) UNION …` の WITH は、括弧の中のブランチだけのもの */
  const isBranchWith = (branchAst: any) => branches.length > 1 && Boolean(branchAst.with && branchAst.parentheses_symbol);
  const outerCtes = isBranchWith(ast) ? [] : ctes;
  let main = applyCtesToQuery(buildSelectParsed(branches[0].ast), ctes);
  main.rawSql = rawSql;

  if (branches.length > 1) {
    // 最初のブランチに付いた ORDER BY / 行制限句（`(SELECT … FETCH FIRST 1 ROWS ONLY) UNION …`）は、
    // そのブランチだけのもの。文全体の並び順と行数は、下で最後のブランチの後ろから拾う
    main = {
      ...main,
      orderBy: [],
      limit: undefined,
      limitSpan: undefined,
      offset: undefined,
      offsetSpan: undefined,
      rowLimitPercent: undefined,
      rowLimitWithTies: undefined,
      rowLimitSpan: undefined,
    };
    // Oracle では、括弧の無い最後のブランチの後ろの ORDER BY / 行制限句は集合演算の結果全体に効く。
    // パーサは最後のブランチに載せるので、文レベルへ引き上げ、そのブランチからは外す。
    // 外さないと、作用説明でそのブランチだけが「最大 3 行」のように絞られて見える。
    // 括弧で囲んだ最後のブランチの ORDER BY / 行制限句は、そのブランチだけに効く
    const lastAst = branches[branches.length - 1]!.ast;
    const last = lastAst?.parentheses_symbol ? null : buildSelectParsed(lastAst);
    // 括弧で囲んだブランチの後ろの ORDER BY は、パーサーが先頭の AST の _orderby に入れる
    if (lastAst?.parentheses_symbol) {
      if (ast._orderby && main.orderBy.length === 0) main.orderBy = parseOrderByEntries(ast._orderby);
      const tail = compoundTailRowLimit(lastAst);
      if (tail && main.limit == null && main.offset == null) Object.assign(main, rowLimitFields(tail));
    }
    if (last && main.orderBy.length === 0 && last.orderBy.length > 0) main.orderBy = last.orderBy;
    if (last && main.limit == null && main.offset == null && (last.limit != null || last.offset != null)) {
      main.limit = last.limit;
      main.limitSpan = last.limitSpan;
      main.offset = last.offset;
      main.offsetSpan = last.offsetSpan;
      main.rowLimitPercent = last.rowLimitPercent;
      main.rowLimitWithTies = last.rowLimitWithTies;
      main.rowLimitSpan = last.rowLimitSpan;
    }

    main.unionBranches = branches.map((branch, index) => {
      const branchCtes =
        index === 0 ? ctes : isBranchWith(branch.ast) ? [...outerCtes, ...parseWithClause(branch.ast.with)] : outerCtes;
      let branchQuery = applyCtesToQuery(buildSelectParsed(branch.ast), branchCtes);
      if (last && branch.ast === lastAst) {
        branchQuery = {
          ...branchQuery,
          orderBy: [],
          limit: undefined,
          limitSpan: undefined,
          offset: undefined,
          offsetSpan: undefined,
          rowLimitPercent: undefined,
          rowLimitWithTies: undefined,
          rowLimitSpan: undefined,
        };
      }
      const sourceSpan = toSourceSpan(branch.ast?.loc);
      return {
        id: nextId('union'),
        operator: index === 0 ? undefined : branch.unionOp,
        sourceSpan,
        query: {
          ...branchQuery,
          rawSql: '',
          sourceSpan: sourceSpan ?? branchQuery.sourceSpan,
        },
      };
    });
  }

  return main;
}

/** SQL に書かれた集合演算子の数（maskNonCode 済みの SQL を渡す） */
function countSetOperatorKeywords(masked: string): number {
  return masked.match(/\b(?:UNION|MINUS|EXCEPT|INTERSECT)\b/gi)?.length ?? 0;
}

/** AST が持つ集合演算の数。サブクエリ・派生テーブル・CTE の中も数える */
function countSetOperatorsInAst(node: any, seen: Set<unknown> = new Set()): number {
  if (!node || typeof node !== 'object' || seen.has(node)) return 0;
  seen.add(node);
  let count = !Array.isArray(node) && node._next ? 1 : 0;
  for (const [key, value] of Object.entries(node)) {
    if (key !== 'loc') count += countSetOperatorsInAst(value, seen);
  }
  return count;
}

/** SET の値が、2 列以上を返すサブクエリそのものなら、その列の数 */
function multiColumnSubqueryWidth(value: any): number {
  const inner = value?.type === 'subquery' ? (value.subquery?.ast ?? value.subquery) : value?.ast;
  if (inner?.type !== 'select') return 0;
  const width = toArray<any>(inner.columns).length;
  return width > 1 ? width : 0;
}

function parseSetClauses(set: any[]): SetClause[] {
  if (!set || set.length === 0) return [];

  // 前処理は `SET (a, b) = (SELECT x, y …)` を `SET a = (SELECT x, y …), b = (SELECT x, y …)` に展開する
  // （expandMultiColumnUpdateSet）。そのまま書くと、どの列も 2 列のサブクエリ全体を代入するように読めるので、
  // 何列目を代入するかを書く。同じサブクエリが列の数だけ続くものを、展開したものとみなす
  const valueExprs = set.map((entry) => exprToText(entry.value));
  const values = valueExprs.map((expr) => expr.text);
  const positions: number[] = set.map(() => 0);
  for (let i = 0; i < set.length; ) {
    const width = multiColumnSubqueryWidth(set[i].value);
    let runEnd = i + 1;
    while (width > 0 && runEnd < set.length && values[runEnd] === values[i] && multiColumnSubqueryWidth(set[runEnd].value) === width) {
      runEnd += 1;
    }
    if (width > 0 && (runEnd - i) % width === 0) {
      for (let k = i; k < runEnd; k++) positions[k] = ((k - i) % width) + 1;
    }
    i = runEnd;
  }

  return set.map((entry, index) => {
    const column = entry.column ?? '';
    const table = entry.table || undefined;
    const value = positions[index] ? x`${valueExprs[index]!} の ${String(positions[index])} 列目` : valueExprs[index]!;
    // 表と列の名前は、式の表示と同じく、引用符の要る名前を引用符で囲む
    const qualified = table
      ? x`${refExpr(displayIdentifier(table), table)}.${displayIdentifier(column)}`
      : plainExpr(displayIdentifier(column));
    const label = x`${qualified} = ${value}`;
    return {
      column,
      table,
      value: value.text,
      label: label.text,
      exprs: { label, value },
    };
  });
}

/**
 * 前処理が SET の左辺から取り除いたスキーマ名（`SET s.o.v = 1` の s）を、表と列の名前が同じ SET の項目に戻す。
 * 引用符なしの名前は Oracle が大文字にして扱うので、大文字にして比べる
 */
function attachSetColumnSchemas(query: ParsedQuery, schemas: readonly SetColumnSchema[]): ParsedQuery {
  if (!schemas.length || !query.setClauses) return query;
  const sameName = (a: string, b: string) => a.toUpperCase() === b.toUpperCase();
  return {
    ...query,
    setClauses: query.setClauses.map((set) => {
      const found = schemas.find((entry) => set.table && sameName(entry.table, set.table) && sameName(entry.column, set.column));
      if (!found) return set;
      const label = set.exprs?.label?.text === set.label ? set.exprs.label : undefined;
      // 左辺の表の参照（label の先頭）に、スキーマ名を持たせる
      const withSchema = label
        ? concatExpr(`${displayIdentifier(found.schema)}.`, {
            ...label,
            refs: label.refs.map((ref) => (ref.start === 0 ? { ...ref, schema: found.schema } : ref)),
          })
        : undefined;
      return {
        ...set,
        schema: found.schema,
        label: `${displayIdentifier(found.schema)}.${set.label}`,
        exprs: { ...set.exprs, label: withSchema },
      };
    }),
  };
}

function parseUpdateAst(ast: any, rawSql: string): ParsedQuery {
  return collectEmbeddedSubqueries(() => parseUpdateAstCore(ast, rawSql));
}

function parseUpdateAstCore(ast: any, rawSql: string): ParsedQuery {
  const { tables, joins, commaJoinedIndexes } = parseFromClause(ast.table);

  let where = parseConditionTree(ast.where);
  if (where) where = enrichConditionTree(where);

  const derivedJoins = deriveJoinsFromWhere(tables, commaJoinedIndexes, where);
  const hints = hintsForAst(ast);

  return {
    rawSql,
    statementType: 'UPDATE',
    tables,
    joins: [...joins, ...derivedJoins],
    where,
    columns: [],
    setClauses: parseSetClauses(ast.set),
    groupBy: [],
    orderBy: [],
    distinct: false,
    hints,
    hintSpan: hints?.[0]?.sourceSpan,
    hierarchical: hierarchicalForAst(ast),
  };
}

function parseDeleteTargets(targets: any[], tables: TableRef[]): DeleteTarget[] {
  return toArray(targets).map((entry) => {
    // `DELETE FROM (SELECT …) WHERE …` の対象はインラインビュー。名前を持たないので、派生テーブルとして探す
    const derived = entry?.expr?.ast?.type === 'select';
    const matched = derived
      ? tables.find((t) => t.isDerived && (entry.as ? t.alias === entry.as : !t.alias))
      : tables.find((t) => t.alias === (entry.table ?? entry.as) || t.table === (entry.table ?? entry.as) || t.displayName === (entry.table ?? entry.as));
    const name = derived ? (matched?.table ?? '') : (entry.table ?? entry.as ?? '');
    const label = matched
      ? matched.alias
        ? `${matched.table} AS ${matched.alias}`
        : matched.schema
          ? `${matched.schema}.${matched.table}`
          : matched.table
      : name;
    return { name, label };
  });
}

function parseDeleteAst(ast: any, rawSql: string): ParsedQuery {
  return collectEmbeddedSubqueries(() => parseDeleteAstCore(ast, rawSql));
}

function parseDeleteAstCore(ast: any, rawSql: string): ParsedQuery {
  const { tables, joins, commaJoinedIndexes } = parseFromClause(ast.from);

  let where = parseConditionTree(ast.where);
  if (where) where = enrichConditionTree(where);

  const derivedJoins = deriveJoinsFromWhere(tables, commaJoinedIndexes, where);
  const hints = hintsForAst(ast);

  return {
    rawSql,
    statementType: 'DELETE',
    tables,
    joins: [...joins, ...derivedJoins],
    where,
    columns: [],
    deleteTargets: parseDeleteTargets(ast.table ?? ast.from, tables),
    groupBy: [],
    orderBy: [],
    distinct: false,
    hints,
    hintSpan: hints?.[0]?.sourceSpan,
    hierarchical: hierarchicalForAst(ast),
  };
}

/**
 * 解析できない Oracle 構文。素の構文エラーを見せても原因が分からないので、
 * 何が未対応なのかを日本語で返す
 */
const UNSUPPORTED_SYNTAX: Array<{ pattern: RegExp; message: string }> = [
  { pattern: /\bPIVOT\s*\(/i, message: 'PIVOT 句は未対応です' },
  { pattern: /\bUNPIVOT\s*(?:INCLUDE\s+NULLS\s*|EXCLUDE\s+NULLS\s*)?\(/i, message: 'UNPIVOT 句は未対応です' },
  { pattern: /\bGROUPING\s+SETS\s*\(/i, message: 'GROUP BY GROUPING SETS は未対応です' },
  { pattern: /\b(?:CROSS|OUTER)\s+APPLY\b/i, message: 'CROSS APPLY / OUTER APPLY は未対応です' },
  { pattern: /\bMODEL\s+(?:DIMENSION|PARTITION|MEASURES)\b/i, message: 'MODEL 句は未対応です' },
  { pattern: /\bMATCH_RECOGNIZE\s*\(/i, message: 'MATCH_RECOGNIZE は未対応です' },
  // 分析関数の結果で絞る QUALIFY 句（「Analytic Functions」: … can appear only in the select list, QUALIFY clause, or the ORDER BY clause）
  { pattern: /\bQUALIFY\b/i, message: 'QUALIFY 句は未対応です' },
  // 構文図 group_by_clause の `GROUP BY ALL`
  { pattern: /\bGROUP\s+BY\s+ALL\b/i, message: 'GROUP BY ALL は未対応です' },
  // 構文図 values_clause の `(VALUES (…), (…)) t (列, …)`
  { pattern: /(?:\bFROM|\bJOIN|,)\s*\(\s*VALUES\b/i, message: 'FROM 句の (VALUES …)（値を並べて表にする書き方）は未対応です' },
  // WITH 句に書く PL/SQL の FUNCTION / PROCEDURE の宣言
  { pattern: /^\s*WITH\s+(?:FUNCTION|PROCEDURE)\b/i, message: 'WITH 句の FUNCTION / PROCEDURE（PL/SQL の宣言）は未対応です' },
  // flashback_query_clause の VERSIONS。AS OF は読める
  {
    pattern: /(?:\bFROM|\bJOIN|,)\s*[^\s,()]+\s+VERSIONS\s+(?:PERIOD\s+FOR|BETWEEN)\b/i,
    message: 'VERSIONS BETWEEN（行の変更の履歴を読む書き方）は未対応です',
  },
  { pattern: /(?:\bFROM|\bJOIN)\s+ONLY\s*\(/i, message: 'FROM ONLY (ビュー)（下位のビューの行を除く書き方）は未対応です' },
  { pattern: /\bLIKE[C24]\b/i, message: 'LIKEC / LIKE2 / LIKE4 は未対応です' },
  // コレクションの条件と演算（「Multiset Conditions」「Multiset Operators」）と、オブジェクト型の条件（「IS OF type Condition」）
  {
    pattern: /\bMEMBER\s+OF\b|\bSUBMULTISET\b|\bMULTISET\s+(?:UNION|INTERSECT|EXCEPT)\b|\bIS\s+(?:NOT\s+)?A\s+SET\b/i,
    message: 'コレクションの条件と演算（MEMBER OF・SUBMULTISET・MULTISET UNION・IS A SET など）は未対応です',
  },
  // オブジェクト型の列の属性（「Object Access Expressions」）。表の列は schema.table.column の 3 つまで
  {
    pattern: /(?<![\p{L}\p{N}_$#.])\p{L}[\p{L}\p{N}_$#]*(?:\s*\.\s*\p{L}[\p{L}\p{N}_$#]*){3,}(?![\p{L}\p{N}_$#]|\s*[.(])/u,
    message: '「.」を 3 つ以上続けた名前（オブジェクト型の列の属性）は未対応です',
  },
  { pattern: /\bAPPROX_RANK\s*\(/i, message: 'APPROX_RANK は未対応です' },
  { pattern: /\)\s*OVERLAPS\s*\(/i, message: 'OVERLAPS（期間が重なるかを調べる条件）は未対応です' },
  { pattern: /\bIS\s+(?:NOT\s+)?OF\b/i, message: 'IS OF（オブジェクトの型を調べる条件）は未対応です' },
  {
    pattern: /\bIS\s+(?:NOT\s+)?JSON\s*(?:\(|(?:STRICT|LAX|VALUE|ARRAY|OBJECT|SCALAR|ALLOW|DISALLOW|WITH|WITHOUT|FORMAT|VALIDATE)\b)/i,
    message: 'IS JSON の後ろの STRICT や WITH UNIQUE KEYS などの指定は未対応です',
  },
  { pattern: /\bWHERE\s+CURRENT\s+OF\b/i, message: 'WHERE CURRENT OF（PL/SQL のカーソルが指す行を更新・削除する書き方）は未対応です' },
  { pattern: /\bXMLTABLE\s*\(|\bJSON_TABLE\s*\(/i, message: 'XMLTABLE / JSON_TABLE は未対応です' },
  {
    pattern: /(?:\bFROM|\bJOIN|,)\s*TABLE\s*\(/i,
    message: 'FROM 句の TABLE(…)（コレクションや関数の結果を表として読む書き方）は未対応です',
  },
  {
    // CYCLE 句は `CYCLE 列 [, 列]… SET 印の列 TO 値 DEFAULT 値`。`SET … TO` まで見る。
    // `UPDATE (SELECT …) cycle SET cycle.sal = 1` の別名 cycle と取り違えない
    pattern:
      /\)\s*(?:SEARCH\s+(?:DEPTH|BREADTH)\s+FIRST\s+BY|CYCLE\s+[^;()]*?\bSET\s+[^;()=]*?\bTO\b)/i,
    message: '再帰的な WITH の SEARCH 句と CYCLE 句は未対応です',
  },
  { pattern: /\bRETURNING\b[^;]*\bINTO\b/i, message: 'RETURNING … INTO 句は未対応です' },
  // error_logging_clause（LOG ERRORS [INTO 表] [(式)] [REJECT LIMIT …]）。Oracle Database 23ai の SQL 言語リファレンスの UPDATE・DELETE。
  // log という列に errors という別名を付けた SELECT（SELECT log errors FROM …）と区別するため、後ろに続く語まで見る
  {
    pattern: /\bLOG\s+ERRORS\s*(?:INTO\b|\(|REJECT\b|;|$)/i,
    message: 'LOG ERRORS 句（エラーになった行を表に記録する書き方）は未対応です',
  },
];

/** 文の種類。SELECT / UPDATE / DELETE 以外は解析対象外として名前で返す */
const STATEMENT_KEYWORDS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /^\s*MERGE\b/i, label: 'MERGE' },
  { pattern: /^\s*INSERT\b/i, label: 'INSERT' },
  { pattern: /^\s*CREATE\b/i, label: 'CREATE' },
  { pattern: /^\s*ALTER\b/i, label: 'ALTER' },
  { pattern: /^\s*DROP\b/i, label: 'DROP' },
  { pattern: /^\s*TRUNCATE\b/i, label: 'TRUNCATE' },
  { pattern: /^\s*GRANT\b|^\s*REVOKE\b/i, label: '権限操作' },
  { pattern: /^\s*(?:DECLARE|BEGIN)\b/i, label: 'PL/SQL ブロック' },
  { pattern: /^\s*CALL\b|^\s*EXEC(?:UTE)?\b/i, label: 'プロシージャ呼び出し' },
];

/** AST の中の SELECT・UPDATE・DELETE をすべて集める（サブクエリ・UNION のブランチ・WITH の中を含む） */
function statementAsts(node: any, out: any[] = [], seen = new Set<any>()): any[] {
  if (!node || typeof node !== 'object' || seen.has(node)) return out;
  seen.add(node);
  if (Array.isArray(node)) {
    node.forEach((item) => statementAsts(item, out, seen));
    return out;
  }
  if (node.type === 'select' || node.type === 'update' || node.type === 'delete') out.push(node);
  for (const [key, value] of Object.entries(node)) {
    if (key !== 'loc') statementAsts(value, out, seen);
  }
  return out;
}

/** 前処理で空白にした INTERSECT・MINUS・EXCEPT の ALL を、構文木の演算子に戻す。allStarts は演算子の始まり */
function restoreSetOperatorAll(ast: any, allStarts: readonly number[]): void {
  if (allStarts.length === 0) return;
  const masked = maskedProcessedSql();
  for (const node of statementAsts(ast)) {
    const nextStart = node._next?.loc?.start.offset;
    // 次の SELECT の前には、演算子と、SELECT を囲む括弧だけがある
    const before = nextStart === undefined ? null : /(?:INTERSECT|MINUS|EXCEPT)[\s(]*$/i.exec(masked.slice(0, nextStart));
    if (before && allStarts.includes(before.index)) node.set_op = `${node.set_op} all`;
  }
}

/**
 * 集合演算でない SELECT の、_orderby に入った ORDER BY を、その SELECT のものにする。
 * SQL パーサーは WINDOW 句の後ろの ORDER BY と、`(SELECT …) ORDER BY …` のように括弧の外に書いたものを、
 * 集合演算の全体に掛かるものと同じ所に入れる。そのままだと、並び順が画面から消える
 */
function mergeTrailingOrder(ast: any): void {
  const masked = maskedProcessedSql();
  for (const node of statementAsts(ast)) {
    if (node.type !== 'select' || node._next) continue;
    if (recordsOwnedBySelect(node, rowLimits).length > 0 && (node._orderby ? node.parentheses_symbol : parenthesizedSelectTailRowLimit(node))) {
      throw new Error('行数を制限した SELECT を括弧で囲み、その後ろにさらに ORDER BY や FETCH FIRST を書く書き方（(SELECT … FETCH FIRST 5 ROWS ONLY) ORDER BY a）には対応していません');
    }
    if (!node._orderby) continue;
    node.orderby = node._orderby;
    delete node._orderby;
    if (!node.loc || node.parentheses_symbol) continue;
    // SELECT の範囲に後ろの ORDER BY を入れる。前処理で取り除いた行制限句も、範囲で SELECT を見分ける
    let end = node.loc.end.offset;
    for (let depth = 0; end < masked.length && masked[end] !== ';'; end += 1) {
      if (masked[end] === '(') depth += 1;
      else if (masked[end] === ')' && --depth < 0) break;
    }
    node.loc = { ...node.loc, end: { ...node.loc.end, offset: end } };
  }
}

/** 1 つの問い合わせのブロックの中で、条件に合う AST のノードを探す。サブクエリ（別の SELECT）の中には入らない */
function findInBlockAst(node: any, match: (n: any) => boolean): any | undefined {
  if (!node || typeof node !== 'object') return undefined;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findInBlockAst(item, match);
      if (found) return found;
    }
    return undefined;
  }
  if (node.type === 'select' || node.ast) return undefined;
  if (match(node)) return node;
  for (const [key, value] of Object.entries(node)) {
    if (key === 'loc') continue;
    const found = findInBlockAst(value, match);
    if (found) return found;
  }
  return undefined;
}

/**
 * SQL パーサー（MySQL ビルド）は読めるが、Oracle では書けない形（Oracle Database 23 SQL Language Reference）。
 * 受け付けると、Oracle では動かない SQL を説明するうえに、LIMIT のように読んだ指定を作用説明から黙って落とす。
 * - LIMIT は無い（行制限句は OFFSET … / FETCH FIRST …）
 * - UPDATE と DELETE に ORDER BY と LIMIT は無く、UPDATE の表の後ろに JOIN は書けない（構文図 UPDATE・DELETE）
 * - WHERE に集約関数は書けない（ORA-00934: group function is not allowed here）
 * - 分析関数は SELECT の列・QUALIFY・ORDER BY にだけ書ける（「Analytic Functions」）
 * - USING の列には表の名前を付けられない（ORA-25154: column part of USING clause cannot have qualifier）
 */
function oracleOnlyAstError(ast: any, sql: string, processedToInput: number[]): ParseResult | null {
  const errorAtLoc = (loc: any, message: string): ParseResult => {
    const start = processedToInput[loc?.start?.offset ?? -1];
    const endIndex = (loc?.end?.offset ?? 0) - 1;
    const end = processedToInput[endIndex];
    if (start === undefined || end === undefined) return { success: false, error: { message } };
    // パーサーの位置は後ろの空白まで延びるので、範囲から除く
    let spanEnd = end + 1;
    while (spanEnd > start + 1 && /\s/.test(sql[spanEnd - 1] ?? '')) spanEnd -= 1;
    const at = lineColumnAt(sql, start);
    return { success: false, error: { message: `${at.line} 行 ${at.column} 列の${message}`, position: start, span: { start, end: spanEnd } } };
  };
  /** loc の始まりの直前にあるキーワード（`ORDER BY`・`JOIN`）を示すエラー */
  const masked = maskNonCode(sql);
  const errorAtKeywordBefore = (loc: any, keyword: RegExp, message: string): ParseResult => {
    const from = processedToInput[loc?.start?.offset ?? -1];
    const hit = from === undefined ? null : keyword.exec(masked.slice(0, from));
    if (!hit) return { success: false, error: { message } };
    const start = hit.index;
    const end = start + hit[0].trimEnd().length;
    const at = lineColumnAt(sql, start);
    return { success: false, error: { message: `${at.line} 行 ${at.column} 列の${message}`, position: start, span: { start, end } } };
  };
  for (const statement of statementAsts(ast)) {
    const kind = statement.type === 'select' ? 'SELECT' : statement.type === 'update' ? 'UPDATE' : 'DELETE';
    if (statement.limit?.value?.length) {
      return errorAtLoc(
        statement.limit.loc,
        kind === 'SELECT'
          ? '「LIMIT」は Oracle にありません。FETCH FIRST n ROWS ONLY と書いてください'
          : `「LIMIT」は Oracle の ${kind} にありません。対象の行は WHERE で絞ってください`,
      );
    }
    // DELETE の ORDER BY は、Oracle Database 23ai Free も構文の誤り（ORA-03048）にする。UPDATE の ORDER BY は、23ai Free が
    // 受け付け、列の名前も確かめる（実行して確かめた）。UPDATE には書けないと案内せず、対応していないと書く
    if (kind !== 'SELECT' && statement.orderby?.length) {
      return errorAtKeywordBefore(
        statement.orderby[0]?.expr?.loc,
        /\bORDER\s+BY\s*$/i,
        kind === 'UPDATE' ? '「ORDER BY」を書いた UPDATE には対応していません' : `「ORDER BY」は Oracle の ${kind} にありません`,
      );
    }
    if (kind === 'UPDATE') {
      const joined = toArray<any>(statement.table).find((entry) => entry?.join);
      if (joined) {
        return errorAtKeywordBefore(
          joined.loc,
          /\b(?:(?:INNER|LEFT|RIGHT|FULL|CROSS)\s+(?:OUTER\s+)?)?JOIN\s*$/i,
          '「JOIN」は、Oracle の UPDATE では更新する表の後ろに書けません',
        );
      }
    }
    const aggregate = findInBlockAst(statement.where, (n) => n.type === 'aggr_func' && !n.over);
    if (aggregate) {
      return errorAtLoc(aggregate.loc, '集約関数は WHERE に書けません。集約した値で絞るなら HAVING に書いてください');
    }
    const analytic = findInBlockAst(statement.where, (n) => Boolean(n.over));
    if (analytic) {
      return errorAtLoc(analytic.loc, '分析関数（OVER (…)）は WHERE に書けません。サブクエリの外側で絞ってください');
    }
    const usingColumns = new Set(
      toArray<any>(statement.from).flatMap((entry) => toArray<any>(entry?.using).map((u) => String(u?.value ?? u).toUpperCase())),
    );
    if (usingColumns.size > 0) {
      const qualified = findInBlockAst(
        [statement.columns, statement.where, statement.groupby, statement.having, statement.orderby],
        (n) => n.type === 'column_ref' && Boolean(n.table) && usingColumns.has(formatIdentifier(n.column).toUpperCase()),
      );
      if (qualified) {
        return errorAtLoc(
          qualified.loc,
          `「${formatIdentifier(qualified.table)}.${formatIdentifier(qualified.column)}」は USING で結合した列なので、表の名前を付けずに書いてください`,
        );
      }
    }
  }
  return null;
}

/** 後ろに続くと XOR を別名として読む語（`SELECT x xor FROM t` の xor は列の別名） */
const CLAUSE_WORD_AFTER = String.raw`(?!\s+(?:FROM|WHERE|GROUP|ORDER|HAVING|UNION|INTERSECT|MINUS|EXCEPT|FETCH|OFFSET|FOR|CONNECT|START|JOIN|INNER|LEFT|RIGHT|FULL|CROSS|NATURAL|ON|USING)\b)`;

/**
 * MySQL の書き方で、Oracle には無いもの。SQL パーサー（MySQL ビルド）は読めるので、受け付けると Oracle では動かない SQL を
 * 説明する（LOCK IN SHARE MODE や WITH ROLLUP は、作用説明から黙って落としていた）。読めずに原因の分からない構文エラーにするものもある。
 * いずれも Oracle Database 23 SQL Language Reference で確かめた。論理演算は
 * NOT・AND・OR だけ（「Logical Conditions」）、INTERVAL の値は引用符で囲む（構文図 interval_day_to_second）、
 * GROUP BY に WITH ROLLUP は無い（構文図 group_by_clause・rollup_cube_clause）。group は位置を示す部分。
 * <=> は、Oracle Database 23ai Free が受け付ける（実行して確かめた。23ai からの、
 * ベクトルのコサイン距離の演算子で、SQL Language Reference の「Shorthand Operators for Distances」にある）。
 * Oracle に無いとは書かず、対応していないと書く
 */
const MYSQL_ONLY_SYNTAX: Array<{ pattern: RegExp; message: (m: RegExpExecArray) => string; group?: number }> = [
  { pattern: /`/, message: () => '「`」は Oracle では使えません。名前を囲むなら「"」で囲んでください' },
  {
    pattern: /<=>/,
    message: () => '「<=>」（23ai のベクトルのコサイン距離）には対応していません。NULL どうしを比べるなら IS NULL で書いてください',
  },
  { pattern: /&&/, message: () => '「&&」は Oracle にありません。AND と書いてください' },
  { pattern: /(?<![\p{L}\p{N}_$#"])#/u, message: () => '「#」は Oracle ではコメントになりません。コメントは -- か /* */ で書いてください' },
  { pattern: /\bSTRAIGHT_JOIN\b/i, message: () => '「STRAIGHT_JOIN」は Oracle にありません。結合の順は /*+ LEADING(…) */ のヒントで指定してください' },
  { pattern: /\b(?:USE|FORCE|IGNORE)\s+(?:INDEX|KEY)\b/i, message: () => '索引の指定（USE INDEX など）は Oracle にありません。/*+ INDEX(…) */ のヒントで書いてください' },
  { pattern: /\bWITH\s+ROLLUP\b/i, message: () => '「WITH ROLLUP」は Oracle にありません。GROUP BY ROLLUP (…) と書いてください' },
  { pattern: /\bLOCK\s+IN\s+SHARE\s+MODE\b/i, message: () => '「LOCK IN SHARE MODE」は Oracle にありません。行をロックするなら FOR UPDATE と書いてください' },
  { pattern: /\bFOR\s+SHARE\b/i, message: () => '「FOR SHARE」は Oracle にありません。行をロックするなら FOR UPDATE と書いてください' },
  { pattern: /\b(?:REGEXP|RLIKE)\b/i, message: () => '「REGEXP」演算子は Oracle にありません。REGEXP_LIKE(列, パターン) と書いてください' },
  { pattern: /\bLIKE\s+BINARY\b/i, message: () => '「LIKE BINARY」は Oracle にありません。Oracle の LIKE は、既定で大文字と小文字を区別して比べます' },
  { pattern: /\bINTERVAL\s+(?=[\d-])/i, message: () => '「INTERVAL」の値は、Oracle では引用符で囲みます（INTERVAL \'1\' DAY）' },
  {
    pattern: /\bSELECT\s+(?:(?:ALL|DISTINCT)\s+)?(SQL_\w+|DISTINCTROW|HIGH_PRIORITY)\b/i,
    message: (m) => `「${m[1]!.toUpperCase()}」は Oracle にありません`,
    group: 1,
  },
  {
    pattern: /\b(?:UPDATE|DELETE)\s+(IGNORE|LOW_PRIORITY|QUICK)\b/i,
    message: (m) => `「${m[1]!.toUpperCase()}」は Oracle の UPDATE と DELETE にありません`,
    group: 1,
  },
  { pattern: /\bINTO\s+@/i, message: () => '「INTO @変数」は MySQL の書き方で、Oracle にはありません' },
  {
    pattern: new RegExp(String.raw`(?<=[\p{L}\p{N}_)'"]\s+)XOR${CLAUSE_WORD_AFTER}(?=\s+[\p{L}\p{N}_('":])`, 'iu'),
    message: () => '「XOR」は Oracle にありません。(a AND NOT b) OR (NOT a AND b) のように書いてください',
  },
];

function mysqlOnlySyntaxError(sql: string, leadingTrim: number, inputSql: string): ParseResult | null {
  // 文字列・コメント・引用識別子の中は伏せる（`"A #B"` の # はコメントではなく名前の一部）
  const code = maskNonCode(sql);
  const found = MYSQL_ONLY_SYNTAX.map((entry) => {
    const match = entry.pattern.exec(code);
    if (!match) return null;
    const part = entry.group ? match[entry.group]! : match[0];
    const at = match.index + (entry.group ? match[0].indexOf(part) : 0);
    return { at, length: part.trimEnd().length || 1, message: entry.message(match) };
  })
    .filter((hit): hit is { at: number; length: number; message: string } => hit !== null)
    .sort((a, b) => a.at - b.at)[0];
  if (!found) return null;
  const start = found.at + leadingTrim;
  const { line, column } = lineColumnAt(inputSql, start);
  return {
    success: false,
    error: {
      message: `${line} 行 ${column} 列の${found.message}`,
      position: start,
      span: { start, end: start + found.length },
    },
  };
}

/**
 * 表の別名の前の AS。Oracle の構文図 table_reference は `[ t_alias ]` で、AS を書けない（列の別名には書ける）。
 * SQL パーサーは受け付けるので、表の範囲の終わりが `AS 別名` になっているかで調べる
 */
function tableAliasAsError(query: ParsedQuery, sql: string): ParseResult | null {
  const masked = maskNonCode(sql);
  for (const block of queryBlocksOf(query)) {
    for (const table of block.tables) {
      if (!table.alias || !table.sourceSpan) continue;
      const text = masked.slice(table.sourceSpan.start, table.sourceSpan.end);
      const as = /\bAS\s+\S+\s*$/i.exec(text);
      if (!as || /^AS\s+OF\b/i.test(as[0])) continue;
      const start = table.sourceSpan.start + as.index;
      const { line, column } = lineColumnAt(sql, start);
      return {
        success: false,
        error: {
          message: `${line} 行 ${column} 列の「AS」は、Oracle では表の別名の前に書けません。「AS」を消してください`,
          position: start,
          span: { start, end: start + 2 },
        },
      };
    }
  }
  return null;
}

/** 解析前に、未対応と分かっている構文をはっきりしたメッセージで弾く */
function detectUnsupportedSyntax(sql: string): string | null {
  const masked = maskNonCode(sql);

  for (const { pattern, label } of STATEMENT_KEYWORDS) {
    if (pattern.test(masked)) {
      return `現在 SELECT / UPDATE / DELETE 文のみ対応しています（検出: ${label}）`;
    }
  }
  for (const { pattern, message } of UNSUPPORTED_SYNTAX) {
    if (pattern.test(masked)) return message;
  }
  if (hasDmlFromUsingClause(masked)) return 'UPDATE と DELETE の FROM / USING で表を結合する書き方は未対応です';
  return null;
}

/**
 * UPDATE と DELETE の from_using_clause（構文図 UPDATE・DELETE: `… [ t_alias ] update_set_clause [ from_using_clause ]`、
 * `DELETE [ FROM ] … [ t_alias ] [ from_using_clause ]`）。括弧の外で、対象の表より後ろにある FROM か USING を探す。
 * SET の値やWHERE のサブクエリの中の FROM は括弧の中なので数えない
 */
function hasDmlFromUsingClause(masked: string): boolean {
  const head = /^\s*(UPDATE|DELETE)\b(\s+FROM\b)?/i.exec(masked);
  if (!head) return false;
  let depth = 0;
  for (let i = head[0].length; i < masked.length; i += 1) {
    const ch = masked[i]!;
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (depth === 0 && /[FfUu]/.test(ch) && !/[\w$#]/.test(masked[i - 1] ?? ' ') && /^(?:FROM|USING)\b/i.test(masked.slice(i, i + 6))) {
      return true;
    }
  }
  return false;
}

export function parseOracleQuery(sql: string): ParseResult {
  resetIds();

  const trimmed = sql.trim();
  if (!trimmed) {
    return { success: false, error: { message: 'SQLを入力してください' } };
  }

  const unsupported = detectUnsupportedSyntax(trimmed);
  if (unsupported) {
    return { success: false, error: { message: unsupported } };
  }
  const mysqlOnly = mysqlOnlySyntaxError(trimmed, sql.length - sql.trimStart().length, sql);
  if (mysqlOnly) return mysqlOnly;

  // 位置（sourceSpan）は呼び出し元が渡した sql 上のオフセットで返す。
  // 解析は前後の空白を取り除いた文字列で行うので、先頭の空白の分だけ後ろへずらす。
  // ずらさないと、空行や字下げで始まる SQL でエディタの強調位置がその分だけ手前にずれる
  const leadingTrim = sql.length - sql.trimStart().length;
  /** 前処理後の SQL 上のオフセットと、入力 sql 上のオフセットの対応表。構文エラーの位置を戻すのに使う */
  let processedToInputForError: number[] | null = null;

  try {
    const preprocessResult = preprocessSqlForParser(trimmed);
    const preprocessed = preprocessResult.sql;
    const processedToOriginal = preprocessResult.processedToOriginal;
    processedToInputForError = processedToOriginal.map((offset) => offset + leadingTrim);
    renamedFunctions = preprocessResult.renamedFunctions;
    keywordForms = preprocessResult.keywordForms;
    naturalJoinStarts = preprocessResult.naturalJoinStarts;
    outerJoinMarkers = preprocessResult.outerJoinMarkers;
    hierarchicalClauses = preprocessResult.hierarchicalClauses;
    rowLimits = preprocessResult.rowLimits;
    optimizerHints = preprocessResult.hints;
    nullsOrders = preprocessResult.nullsOrders;
    castTypes = preprocessResult.castTypes;
    aggregateClauses = preprocessResult.aggregateClauses;
    windowParts = preprocessResult.windowParts;
    processedSql = preprocessed;
    const ast = parser.astify(preprocessed, {
      database: 'MySQL',
      parseOptions: { includeLocations: true },
    });
    splitMergedArguments(ast);
    restoreSetOperatorAll(ast, preprocessResult.setOperatorAllStarts);
    mergeTrailingOrder(ast);
    // パーサーは WHERE などの中で AND と OR を同じ優先順位で結び付けるので、Oracle の優先順位で組み直す
    fixLogicalOperatorPrecedence(ast);
    const oracleOnly = oracleOnlyAstError(ast, sql, processedToInputForError);
    if (oracleOnly) return oracleOnly;
    // 先頭 `;` などで astify が type を持たない空要素を返すことがある。文数に数えない
    const statements = (Array.isArray(ast) ? ast : [ast]).filter((statement) => statement?.type);
    const first = statements[0];

    if (!first) {
      return { success: false, error: { message: '解析できるSQLが見つかりません' } };
    }

    // 2 文目以降を黙って捨てると、貼り付けミスに気づけないまま 1 文目の解析結果を見てしまう
    if (statements.length > 1) {
      return {
        success: false,
        error: {
          message: `複数の文が含まれています（${statements.length} 文）。1 文ずつ入力してください`,
        },
      };
    }

    // 前後の空白を除いた SQL の座標へ戻し、入力 sql の座標へずらしてから、範囲の後ろの空白とコメントを除く
    // 前処理で取り除いた句の範囲。式の範囲がこれらの句まで延びないよう、位置を戻すときに切る
    const removedClauseSpans = [
      ...preprocessResult.hierarchicalClauses.map((c) => c.sourceSpan),
      ...preprocessResult.rowLimits.map((r) => r.sourceSpan),
      ...(preprocessResult.lockingClause ? [preprocessResult.lockingClause.sourceSpan] : []),
    ];
    // 表の後ろの SAMPLE・PARTITION・AS OF・@dblink は、範囲を入力 sql の座標にずらしてから、直前の表に持たせる
    const tableModifiers = preprocessResult.tableModifiers.map((m) => ({
      ...m,
      sourceSpan: { start: m.sourceSpan.start + leadingTrim, end: m.sourceSpan.end + leadingTrim },
    }));
    const orderSiblingsSpans = preprocessResult.orderSiblingsSpans.map((span) => ({
      start: span.start + leadingTrim,
      end: span.end + leadingTrim,
    }));
    const remap = (query: ParsedQuery) =>
      attachOrderSiblings(attachTableModifiers(extendParsedQuerySpansOverOuterJoinMarks(
        trimParsedQuerySpanEnds(
          shiftParsedQuerySpans(
            remapParsedQuerySpansWithRemovedClauses(processedToOriginal, labelNestedCteReferences(query), trimmed, removedClauseSpans),
            leadingTrim,
          ),
          sql,
        ),
        sql,
      ), tableModifiers), orderSiblingsSpans);

    if (first.type === 'select') {
      // 括弧の付け方によっては、右側のブランチがエラーにならずに AST から消えるか、別の形に化ける（`SELECT … UNION (SELECT …)`。
      // この形は前処理で読める形にしている）。そのまま解析すると集合演算の無い SELECT として表示してしまう
      if (countSetOperatorKeywords(maskNonCode(preprocessed)) > countSetOperatorsInAst(first)) {
        return {
          success: false,
          error: {
            message:
              '集合演算（UNION / MINUS / INTERSECT）の一部のブランチを解析できませんでした。この括弧の付け方には対応していません。両側を括弧で囲むか、括弧を外すと、解析できることがあります',
          },
        };
      }
      const parsed = parseSelectQuery(first, sql);
      const locking = preprocessResult.lockingClause;
      // 行ロックの指定は、書いたとおりに表示する（OF の後ろの列名を大文字にしない）。範囲は前処理の時点で元 SQL の座標なので、remap では動かさない
      const query = locking
        ? { ...parsed, lockingClause: locking.text, lockingClauseSpan: locking.sourceSpan }
        : parsed;
      return oracleRestrictionResult(remap(query), sql);
    }

    if (first.type === 'update') {
      const query = attachSetColumnSchemas(parseUpdateAst(first, sql), preprocessResult.setColumnSchemas);
      return oracleRestrictionResult(remap(query), sql);
    }

    if (first.type === 'delete') {
      const query = parseDeleteAst(first, sql);
      return oracleRestrictionResult(remap(query), sql);
    }

    return {
      success: false,
      error: {
        message: `現在 SELECT / UPDATE / DELETE 文のみ対応しています（検出: ${first.type?.toUpperCase() ?? 'unknown'}）`,
      },
    };
  } catch (err) {
    // 式や括弧の入れ子をたどる途中でスタックが足りなくなった（AND や OR を何千もつないだ SQL など）
    if (err instanceof RangeError) {
      return {
        success: false,
        error: { message: 'つないだ条件か入れ子が多すぎて、解析できませんでした。条件の一部を外すか、同じ列を比べる OR を IN (…) にまとめると、解析できることがあります' },
      };
    }
    const message = err instanceof Error ? err.message : 'SQLの解析に失敗しました';
    const rawSpan = processedToInputForError
      ? syntaxErrorSpan(err, processedToInputForError, sql)
      : undefined;
    if (!rawSpan) {
      const reservedAlias = reservedAliasSpan(sql, message);
      return {
        success: false,
        error: {
          message: translateParserMessage(message),
          ...(reservedAlias ? { position: reservedAlias.start, span: reservedAlias } : {}),
        },
      };
    }
    const cause = likelySyntaxErrorCause(sql, rawSpan.start, syntaxErrorFound(message) === null);
    if (cause) {
      return {
        success: false,
        error: { message: cause.message, detail: message, position: cause.span.start, span: cause.span },
      };
    }
    // SQL パーサーは、式の中のサブクエリ（IN・比較の右辺・SELECT 列など）で、括弧で囲んだ SELECT を
    // 集合演算でつなぐ形（IN ((SELECT …) UNION (SELECT …))）を読めず、集合演算の語の位置でエラーにする。
    // Oracle では書ける（Oracle Database SQL Language Reference の SELECT の構文 subquery::= に ( subquery ) の項があり、
    // UNION・INTERSECT・MINUS・EXCEPT でつなげる）
    const branchOperator = parenthesizedBranchOperatorInExpression(maskNonCode(sql), rawSpan.start);
    if (branchOperator) {
      const at = lineColumnAt(sql, branchOperator.start);
      const { keyword, inFromClause } = branchOperator;
      // FROM の派生テーブルは、括弧が 1 組なら読める（FROM ((SELECT …) UNION (SELECT …)) d）
      const message_ = inFromClause
        ? `${at.line} 行 ${at.column} 列: FROM の派生テーブルで、括弧で囲んだ SELECT を「${keyword}」でつないだものを` +
          'さらに括弧で囲む書き方（例: FROM (((SELECT …) UNION (SELECT …))) d）には対応していません。外側の括弧を 1 組にすると解析できます'
        : `${at.line} 行 ${at.column} 列: 式の中のサブクエリで、括弧で囲んだ SELECT を「${keyword}」でつなぐ書き方` +
          '（例: IN ((SELECT …) UNION (SELECT …))）には対応していません。' +
          'SELECT ごとに ORDER BY や行数の制限（FETCH FIRST など）を書いていなければ、各 SELECT の括弧を外すと解析できます';
      return {
        success: false,
        error: {
          message: message_,
          detail: message,
          position: branchOperator.start,
          span: { start: branchOperator.start, end: branchOperator.end },
        },
      };
    }
    // 前処理（unwrapRedundantSetOperationParens）は、内側の集合演算が自分の ORDER BY や行数の制限を持つときは括弧を外せない
    const stackedTail = stackedSetOperationTailAt(maskNonCode(sql), rawSpan.start);
    if (stackedTail) {
      const at = lineColumnAt(sql, stackedTail.start);
      return {
        success: false,
        error: {
          message:
            `${at.line} 行 ${at.column} 列: ORDER BY や行数の制限（FETCH FIRST など）を最後に書いた集合演算を括弧で囲み、` +
            'その後ろにさらに ORDER BY や行数の制限を続ける書き方' +
            '（例: ((SELECT … UNION SELECT … FETCH FIRST 5 ROWS ONLY) ORDER BY 1)）には対応していません',
          detail: message,
          position: stackedTail.start,
          span: stackedTail,
        },
      };
    }
    // パーサーは 1 文字だけを指すので、語の途中で切れていたら語の終わりまで広げる（「ROW」を「R」とだけ示さない）
    const span = extendSpanToWordEnd(sql, rawSpan);
    const { line, column } = lineColumnAt(sql, span.start);
    const found = syntaxErrorFound(message);
    // 見つかった文字は、パーサーの文（前処理で書き換えたあとの SQL）からではなく、元の SQL のエラーの範囲から取る
    const foundText = sql.slice(span.start, span.end).trim();
    const summary =
      found === undefined
        ? `${line} 行 ${column} 列で構文を解釈できません（${message}）`
        : found === null
          ? `${line} 行 ${column} 列で構文を解釈できません（SQL が途中で終わっています）`
          : foundText
            ? `${line} 行 ${column} 列の「${foundText}」で構文を解釈できません`
            : `${line} 行 ${column} 列で構文を解釈できません`;
    return {
      success: false,
      error: {
        message: summary,
        ...(found === undefined ? {} : { detail: message }),
        position: span.start,
        span,
      },
    };
  }
}

const OUTER_JOIN_MARK_RE = /\(\s*\+\s*\)/;

/**
 * 旧式外部結合 (+) の制限に反する書き方をエラーにする（Oracle Database 23 SQL Language Reference「Joins」）。
 * - (+) を含む条件は、OR でほかの条件とつなげない
 * - (+) を付けた列を、IN で比べられない
 * - (+) は、FROM 句に JOIN の構文（JOIN … ON、CROSS JOIN、NATURAL JOIN など）がある問い合わせでは使えない（ORA-25156）
 * - 1 つの条件で (+) を付けられるのは 1 つの表だけ（`e.id(+) = d.id(+)` は ORA-01468）
 * そのまま解析すると、OR の下の結合条件を結合として拾えず、「直積」と説明してしまう。
 * JOIN の構文と混ぜたものや両側に付けたものは、Oracle では動かない SQL を、内部結合や片側の外部結合として説明してしまう
 */
function outerJoinRestrictionResult(query: ParsedQuery, sql: string): ParseResult {
  const masked = maskNonCode(sql);
  // 表の名前を読むときは、引用識別子（"E E"）を伏せない
  const withNames = maskLiteralsAndComments(sql);
  const errorAt = (start: number, end: number, message: string): ParseResult => {
    const at = lineColumnAt(sql, start);
    return { success: false, error: { message: `${at.line} 行 ${at.column} 列の${message}`, position: start, span: { start, end } } };
  };
  /** 条件の範囲の中で、最初の (+) の位置 */
  const markIn = (node: ConditionNode): SourceSpan | undefined => {
    if (!node.sourceSpan) return undefined;
    const inside = OUTER_JOIN_MARK_RE.exec(masked.slice(node.sourceSpan.start, node.sourceSpan.end));
    if (!inside) return undefined;
    const start = node.sourceSpan.start + inside.index;
    return { start, end: start + inside[0].length };
  };
  const inMatch = /\(\s*\+\s*\)\s*(?:NOT\s+)?IN\b/i.exec(masked);
  if (inMatch) {
    const mark = OUTER_JOIN_MARK_RE.exec(inMatch[0])!;
    return errorAt(inMatch.index, inMatch.index + mark[0].length, '「(+)」を付けた列は IN で比べられません。外部結合は LEFT JOIN … ON で書いてください');
  }
  for (const block of queryBlocksOf(query)) {
    const marked = blockConditions(block).filter((node) => node.outerJoinSide);
    for (const node of marked) {
      const tables = outerJoinMarkedQualifiers(withNames, node.sourceSpan);
      if (tables.length >= 2) {
        const span = markIn(node) ?? node.sourceSpan!;
        return errorAt(
          span.start,
          span.end,
          `条件で「(+)」を 2 つの表（${tables.join('、')}）に付けています。NULL で埋める側の表 1 つだけに付けてください`,
        );
      }
    }
    const firstMarked = marked[0];
    if (firstMarked && block.joins.some((join) => !join.fromWhereClause)) {
      const span = markIn(firstMarked) ?? firstMarked.sourceSpan;
      if (span) {
        return errorAt(
          span.start,
          span.end,
          '「(+)」は、FROM 句に JOIN を書いた SELECT では使えません。外部結合は LEFT JOIN … ON で書いてください',
        );
      }
    }
  }
  const underOr = findOuterJoinUnderOr(query);
  if (underOr?.sourceSpan) {
    const inside = OUTER_JOIN_MARK_RE.exec(masked.slice(underOr.sourceSpan.start, underOr.sourceSpan.end));
    const start = underOr.sourceSpan.start + (inside?.index ?? 0);
    const end = inside ? start + inside[0].length : underOr.sourceSpan.end;
    return errorAt(start, end, '「(+)」を含む条件は OR でつなげません。外部結合は LEFT JOIN … ON で書いてください');
  }
  return { success: true, query };
}

/**
 * JOIN の ON から、FROM 句でその JOIN より後ろにある表を参照していないか。ON で参照できるのは、その JOIN までに出てきた表と
 * 外側の問い合わせの表だけで、後ろの表を参照すると Oracle はエラーにする（ORA-00904: invalid identifier）。SQL パーサーは
 * 受け付けるので、Oracle では動かない SQL を説明してしまう。正しい SQL をエラーにしないよう、ほかの問い合わせのブロックにも
 * ある名前（外側の問い合わせやサブクエリの表）は調べない
 */
function forwardJoinReferenceError(query: ParsedQuery, sql: string): ParseResult | null {
  const withNames = maskLiteralsAndComments(sql);
  const blocks = queryBlocksOf(query);
  const key = (t: TableRef) => (t.alias ?? t.table).toUpperCase();
  const reference = new RegExp(String.raw`(?<![\p{L}\p{N}\p{M}_$#".])(${NAME_PART_SOURCE})\s*\.\s*${NAME_PART_SOURCE}`, 'gu');
  for (const block of blocks) {
    const elsewhere = new Set(blocks.filter((b) => b !== block).flatMap((b) => b.tables.map(key)));
    for (const join of block.joins) {
      if (join.fromWhereClause || !join.sourceSpan) continue;
      const targetIndex = block.tables.findIndex((t) => t.id === join.targetId);
      if (targetIndex < 0) continue;
      const visible = new Set(block.tables.slice(0, targetIndex + 1).map(key));
      const later = new Set(block.tables.slice(targetIndex + 1).map(key));
      const text = withNames.slice(join.sourceSpan.start, join.sourceSpan.end);
      for (const match of text.matchAll(reference)) {
        const name = unquoteNamePart(match[1]!).toUpperCase();
        if (!later.has(name) || visible.has(name) || elsewhere.has(name)) continue;
        const start = join.sourceSpan.start + match.index!;
        const { line, column } = lineColumnAt(sql, start);
        return {
          success: false,
          error: {
            message: `${line} 行 ${column} 列の「${match[0]}」は、この JOIN より後ろの表を参照しています。ON では、それまでに結合した表だけを参照できます`,
            position: start,
            span: { start, end: start + match[0].length },
          },
        };
      }
    }
  }
  return null;
}

/** 解析結果で確かめる Oracle の制限。(+) の制限と、表の別名の前の AS */
function oracleRestrictionResult(query: ParsedQuery, sql: string): ParseResult {
  const outerJoin = outerJoinRestrictionResult(query, sql);
  if (!outerJoin.success) return outerJoin;
  return tableAliasAsError(query, sql) ?? forwardJoinReferenceError(query, sql) ?? outerJoin;
}

/**
 * OR の下にある (+) 付きの条件。WHERE と HAVING の条件木を、派生テーブル・サブクエリ・UNION の中までたどる。
 * 結合の条件（JoinEdge）は WHERE の条件ノードを共有するので、たどらない（OR の下かどうかが分からなくなる）
 */
function findOuterJoinUnderOr(query: ParsedQuery): ConditionNode | undefined {
  const inCondition = (node: ConditionNode | undefined, underOr: boolean): ConditionNode | undefined => {
    if (!node) return undefined;
    if (underOr && node.outerJoinSide) return node;
    for (const child of node.children ?? []) {
      const hit = inCondition(child, underOr || node.type === 'or');
      if (hit) return hit;
    }
    // サブクエリは別の問い合わせなので、OR の下かどうかを数え直す
    return node.nestedQuery ? inQuery(node.nestedQuery) : undefined;
  };
  const inQuery = (q: ParsedQuery): ConditionNode | undefined =>
    inCondition(q.where, false) ??
    inCondition(q.having, false) ??
    q.tables.map((t) => (t.derivedQuery ? inQuery(t.derivedQuery) : undefined)).find(Boolean) ??
    q.unionBranches?.map((b) => inQuery(b.query)).find(Boolean) ??
    q.ctes?.map((c) => inQuery(c.query)).find(Boolean) ??
    q.embeddedSubqueries?.map(inQuery).find(Boolean);
  return inQuery(query);
}

/**
 * 解析結果に含まれる問い合わせのブロック（SELECT の 1 つずつ）。派生テーブル・サブクエリ・UNION のブランチ・WITH の中までたどる。
 * 再帰的な WITH は、自分を参照する表が自分の定義を持つので、一度たどったものは飛ばす
 */
function queryBlocksOf(query: ParsedQuery): ParsedQuery[] {
  const blocks: ParsedQuery[] = [];
  const seen = new Set<ParsedQuery>();
  const visitCondition = (node: ConditionNode | undefined): void => {
    if (!node) return;
    node.children?.forEach(visitCondition);
    if (node.nestedQuery) visitQuery(node.nestedQuery);
  };
  const visitQuery = (q: ParsedQuery): void => {
    if (seen.has(q)) return;
    seen.add(q);
    blocks.push(q);
    visitCondition(q.where);
    visitCondition(q.having);
    q.joins.forEach((join) => visitCondition(join.conditionRoot));
    q.tables.forEach((table) => table.derivedQuery && visitQuery(table.derivedQuery));
    q.unionBranches?.forEach((branch) => visitQuery(branch.query));
    q.ctes?.forEach((cte) => visitQuery(cte.query));
    q.embeddedSubqueries?.forEach(visitQuery);
  };
  visitQuery(query);
  return blocks;
}

/**
 * 前処理で取り除いた表の後ろの指定（SAMPLE・PARTITION・AS OF・@dblink）を、その表に持たせる。
 * 構文図 query_table_expression では、これらは表の名前のすぐ後ろ（別名の前）に書くので、
 * 指定より前から始まる表のうち、いちばん近いものの指定とする。UNION の最上位の問い合わせのように、
 * 同じ表を別のオブジェクトとして持つことがあるので、同じ位置から始まる表すべてに持たせる
 */
function attachTableModifiers(query: ParsedQuery, modifiers: TableModifier[]): ParsedQuery {
  if (modifiers.length === 0) return query;
  const tables = queryBlocksOf(query).flatMap((block) => block.tables).filter((t) => t.sourceSpan);
  for (const modifier of modifiers) {
    let best: number | undefined;
    for (const table of tables) {
      const start = table.sourceSpan!.start;
      if (start <= modifier.sourceSpan.start && (best === undefined || start > best)) best = start;
    }
    if (best === undefined) continue;
    for (const table of tables) {
      if (table.sourceSpan!.start !== best) continue;
      if (!table.modifiers?.includes(modifier)) table.modifiers = [...(table.modifiers ?? []), modifier];
    }
  }
  return query;
}

/**
 * 取り除いた `ORDER SIBLINGS BY` の SIBLINGS を、その ORDER BY を持つ SELECT に持たせる。
 * SIBLINGS の位置を範囲に含む問い合わせのブロックのうち、いちばん内側のもの（範囲がいちばん狭いもの）とする
 */
function attachOrderSiblings(query: ParsedQuery, spans: SourceSpan[]): ParsedQuery {
  if (spans.length === 0) return query;
  const blocks = queryBlocksOf(query).filter((block) => block.sourceSpan && block.orderBy.length > 0);
  for (const span of spans) {
    let owner: ParsedQuery | undefined;
    for (const block of blocks) {
      const s = block.sourceSpan!;
      if (s.start > span.start || span.end > s.end) continue;
      if (!owner || s.end - s.start < owner.sourceSpan!.end - owner.sourceSpan!.start) owner = block;
    }
    if (owner) owner.orderSiblingsSpan = span;
  }
  return query;
}

/** 1 つの問い合わせのブロックの条件（WHERE・HAVING・JOIN の ON）。サブクエリの中は別のブロックなので含めない */
function blockConditions(query: ParsedQuery): ConditionNode[] {
  const nodes: ConditionNode[] = [];
  const seen = new Set<ConditionNode>();
  const visit = (node: ConditionNode | undefined): void => {
    if (!node || seen.has(node)) return;
    seen.add(node);
    nodes.push(node);
    node.children?.forEach(visit);
  };
  visit(query.where);
  visit(query.having);
  query.joins.forEach((join) => visit(join.conditionRoot));
  return nodes;
}

/** `e.id(+)` のように (+) を付けた列の表（別名）を、範囲の中から重複なしで集める。表の分からない列（`id(+)`）は数えない */
function outerJoinMarkedQualifiers(sqlWithNames: string, span: SourceSpan | undefined): string[] {
  if (!span) return [];
  const text = sqlWithNames.slice(span.start, span.end);
  const re = new RegExp(
    String.raw`(?<![\p{L}\p{N}\p{M}_$#"])(${NAME_PART_SOURCE})\s*\.\s*${NAME_PART_SOURCE}\s*\(\s*\+\s*\)`,
    'gu',
  );
  const found = new Map<string, string>();
  for (const match of text.matchAll(re)) {
    const name = match[1]!;
    const key = unquoteNamePart(name).toUpperCase();
    if (!found.has(key)) found.set(key, name);
  }
  return [...found.values()];
}

/** span の始まりが語（識別子・キーワード）の文字なら、終わりを語の終わりまで広げる */
function extendSpanToWordEnd(sql: string, span: SourceSpan): SourceSpan {
  if (!isWordChar(sql[span.start])) return span;
  let end = Math.max(span.end, span.start);
  while (end < sql.length && isWordChar(sql[end])) end++;
  return end === span.end ? span : { start: span.start, end };
}

const RESERVED_ALIAS_MESSAGE_RE = /^Error: "(.+)" is a reserved word, can not as alias clause$/;

/** 予約語を別名にしたエラーは位置を持たないので、`AS 予約語` を元の SQL から探してエディタで示せるようにする */
function reservedAliasSpan(sql: string, message: string): SourceSpan | undefined {
  const reserved = RESERVED_ALIAS_MESSAGE_RE.exec(message);
  if (!reserved) return undefined;
  const word = reserved[1]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`\\bAS\\s+(${word})(?![\\w$#])`, 'i').exec(maskNonCode(sql));
  if (!match) return undefined;
  const start = match.index + match[0].length - match[1]!.length;
  return { start, end: start + match[1]!.length };
}

/** 全角の空白と、半角に対応する全角の記号（，（）＝ など）。英数字の全角（ａ、１）は名前に使えるので含めない */
const FULL_WIDTH_SEPARATOR_RE = /[　！-／：-＠［-｀｛-～]/;

const UNCLOSED_LITERAL_LABELS: Record<string, string> = {
  "'": '文字列',
  '"': '引用識別子',
  '/*': 'コメント',
};

/**
 * パーサーのエラー位置より手前にある、本当の原因と考えられる所。
 * - 閉じていない文字列・代替引用符・引用識別子・コメント。パーサーは SQL の末尾を指し、「途中で終わっています」のエラーになる
 * - 全角の空白や記号。パーサーは全角の文字を名前の一部として読むので、`t　WHERE` は 1 つの名前になり、エラーはその先の語で出る
 */
function likelySyntaxErrorCause(
  sql: string,
  errorStart: number,
  endedEarly: boolean,
): { message: string; span: SourceSpan } | null {
  const unclosed = findUnclosedLiteral(sql);
  // `q'[abc` はパーサーが q を名前として読み、直後の `'` でエラーにする。エラーの位置が開始の記号の中にあるときも原因とみなす
  const insideOpener =
    unclosed !== null && errorStart >= unclosed.start && errorStart < unclosed.start + unclosed.opener.length;
  if (unclosed && (endedEarly || insideOpener)) {
    const at = lineColumnAt(sql, unclosed.start);
    const what = UNCLOSED_LITERAL_LABELS[unclosed.opener] ?? '文字列（代替引用符）';
    return {
      message: `${at.line} 行 ${at.column} 列の「${unclosed.opener}」で始まる${what}が閉じていません`,
      span: { start: unclosed.start, end: unclosed.start + unclosed.opener.length },
    };
  }
  const masked = maskNonCode(sql);
  const index = masked.slice(0, errorStart + 1).search(FULL_WIDTH_SEPARATOR_RE);
  if (index < 0) {
    return (
      missingSelectItemCause(sql, masked, errorStart) ??
      nestedSetOperationCause(masked) ??
      missingOperandCause(sql, masked, errorStart) ??
      unbalancedParenCause(sql, masked, errorStart, endedEarly)
    );
  }
  const ch = masked[index]!;
  const at = lineColumnAt(sql, index);
  const message =
    ch === '　'
      ? `${at.line} 行 ${at.column} 列に全角の空白があります。この解析では全角の空白を語の区切りとして読めず、前後の語とつながった名前として扱います。半角の空白にしてください`
      : `${at.line} 行 ${at.column} 列の「${ch}」は全角の文字です。SQL の記号は半角（「${String.fromCharCode(ch.charCodeAt(0) - 0xfee0)}」）で書いてください`;
  return { message, span: { start: index, end: index + 1 } };
}

/**
 * 構文エラーの位置 pos が集合演算の語で、その前が式の括弧の中の括弧付きの SELECT（`IN ((SELECT …) UNION`）か。
 * masked は maskNonCode を通した SQL（文字列とコメントを伏せて、長さを保つ）。
 * FROM の派生テーブル（`FROM ((SELECT …) UNION …)`）と EXISTS はパーサーが読めるので、ここには来ない
 */
function parenthesizedBranchOperatorInExpression(
  masked: string,
  pos: number,
): (SourceSpan & { keyword: string; inFromClause: boolean }) | null {
  const keyword = /^(?:UNION|INTERSECT|MINUS|EXCEPT)(?:\s+(?:ALL|DISTINCT))?\b/i.exec(masked.slice(pos));
  if (!keyword) return null;
  // 語の直前の閉じ括弧から、対応する開き括弧へ戻る
  let i = pos - 1;
  while (i >= 0 && /\s/.test(masked[i]!)) i -= 1;
  if (masked[i] !== ')') return null;
  let depth = 0;
  for (; i >= 0; i -= 1) {
    if (masked[i] === ')') depth += 1;
    else if (masked[i] === '(' && --depth === 0) break;
  }
  if (i < 0 || !/^\(\s*(?:SELECT\b|\()/i.test(masked.slice(i))) return null;
  // その開き括弧の前も開き括弧なら、括弧付きの SELECT は式の括弧の中にある
  let before = i - 1;
  while (before >= 0 && /\s/.test(masked[before]!)) before -= 1;
  if (masked[before] !== '(') return null;
  return {
    start: pos,
    end: pos + keyword[0].length,
    keyword: keyword[0].replace(/\s+/g, ' ').toUpperCase(),
    inFromClause: parenIsInFromClause(masked, before),
  };
}

const CLAUSE_KEYWORD_BEFORE_RE =
  /\b(FROM|JOIN|WHERE|ON|USING|SELECT|SET|HAVING|BY|FETCH|WITH|WHEN|THEN|ELSE|VALUES|IN|ANY|SOME|ALL|EXISTS)\s*$/i;

/**
 * openPos の開き括弧（重ねた括弧は外側まで戻る）が、FROM の表の位置（FROM・JOIN・FROM のカンマの後ろ）にあるか。
 * 括弧の外側を同じ深さで後ろから読み、最初に見つかった句の語で決める
 */
function parenIsInFromClause(masked: string, openPos: number): boolean {
  let i = openPos;
  for (let j = i - 1; j >= 0; j -= 1) {
    if (masked[j] === '(') i = j;
    else if (!/\s/.test(masked[j]!)) break;
  }
  let depth = 0;
  for (let j = i - 1; j >= 0; j -= 1) {
    const ch = masked[j]!;
    if (ch === ')') depth += 1;
    else if (ch === '(') {
      if (depth === 0) return false;
      depth -= 1;
    } else if (depth === 0 && /[A-Za-z_]/.test(ch) && !/[A-Za-z0-9_$]/.test(masked[j + 1] ?? '')) {
      const clause = CLAUSE_KEYWORD_BEFORE_RE.exec(masked.slice(0, j + 1));
      if (clause) return /JOIN|FROM/i.test(clause[1]!);
    }
  }
  return false;
}

/**
 * pos を含む `((SELECT … UNION SELECT … FETCH FIRST 5 ROWS ONLY) ORDER BY 1)` の形の、外側の括弧の範囲。
 * 内側の括弧の中の集合演算が最後に ORDER BY や行数の制限を持ち、内側の括弧の後ろにも ORDER BY や行数の制限が続く形
 */
function stackedSetOperationTailAt(masked: string, pos: number): SourceSpan | null {
  for (let open = 0; open < masked.length; open += 1) {
    if (masked[open] !== '(') continue;
    const outerEnd = readBalancedParenEnd(masked, open);
    if (outerEnd == null || pos < open || pos >= outerEnd) continue;
    let innerOpen = open + 1;
    while (innerOpen < outerEnd && /\s/.test(masked[innerOpen]!)) innerOpen += 1;
    if (masked[innerOpen] !== '(') continue;
    const innerEnd = readBalancedParenEnd(masked, innerOpen);
    if (innerEnd == null || !/^\s*(?:ORDER\s+BY|OFFSET|FETCH)\b/i.test(masked.slice(innerEnd, outerEnd - 1))) continue;
    let body = masked.slice(innerOpen + 1, innerEnd - 1);
    for (let previous = ''; previous !== body; ) {
      previous = body;
      body = body.replace(/\([^()]*\)/g, (group) => ' '.repeat(group.length));
    }
    if (/^\s*SELECT\b/i.test(body) && NESTED_SET_OPERATOR_RE.test(body) && /\b(?:ORDER\s+BY|OFFSET|FETCH)\b/i.test(body)) {
      return { start: open, end: outerEnd };
    }
  }
  return null;
}

const NESTED_SET_OPERATOR_RE = /\b(?:UNION|MINUS|INTERSECT|EXCEPT)\b/i;
const SET_OPERAND_PREFIX_RE = /(?:^|\b(?:UNION|MINUS|INTERSECT|EXCEPT)(?:\s+(?:ALL|DISTINCT))?)\s*$/i;

/**
 * 集合演算の項にした括弧の中に、さらに集合演算を書いた形（`SELECT … MINUS (SELECT … UNION SELECT …)`）。外しても結果の変わらない括弧は、前処理が外してある。
 * SQL パーサーはこの括弧を読めず、括弧の中の 2 つ目の SELECT でエラーにするので、エラーの位置だけでは原因が分からない
 */
function nestedSetOperationCause(masked: string): { message: string; span: SourceSpan } | null {
  let depth = 0;
  for (let i = 0; i < masked.length; i++) {
    const ch = masked[i];
    if (ch === ')') depth -= 1;
    if (ch !== '(') continue;
    depth += 1;
    if (depth !== 1 || !SET_OPERAND_PREFIX_RE.test(masked.slice(0, i))) continue;
    const end = readBalancedParenEnd(masked, i);
    if (end == null) continue;
    let inner = masked.slice(i + 1, end - 1);
    if (!/^\s*(?:SELECT\b|\()/i.test(inner)) continue;
    // 括弧を重ねていれば（((SELECT … UNION SELECT …))）、いちばん内側の中身で決める
    for (let trimmed = inner.trim(); trimmed.startsWith('(') && readBalancedParenEnd(trimmed, 0) === trimmed.length; ) {
      trimmed = trimmed.slice(1, -1).trim();
      inner = trimmed;
    }
    // 括弧の中の括弧（サブクエリなど）を除いてから、集合演算の語を探す
    for (let previous = ''; previous !== inner; ) {
      previous = inner;
      inner = inner.replace(/\([^()]*\)/g, (group) => ' '.repeat(group.length));
    }
    if (!NESTED_SET_OPERATOR_RE.test(inner)) continue;
    return {
      message: '括弧の中で集合演算をまとめる書き方（SELECT … MINUS (SELECT … UNION SELECT …)）には対応していません',
      span: { start: i, end },
    };
  }
  return null;
}

/**
 * 括弧の数が合わないとき、閉じていない「(」か、対応する「(」の無い「)」。
 * 対応する「(」の無い「)」は、パーサーがそこでエラーにしたときだけ原因とみなす
 */
function unbalancedParenCause(
  sql: string,
  masked: string,
  errorStart: number,
  endedEarly: boolean,
): { message: string; span: SourceSpan } | null {
  const opens: number[] = [];
  for (let i = 0; i < masked.length; i++) {
    if (masked[i] === '(') opens.push(i);
    else if (masked[i] === ')') {
      if (opens.length > 0) {
        opens.pop();
        continue;
      }
      if (i !== errorStart) return null;
      const at = lineColumnAt(sql, i);
      return {
        message: `${at.line} 行 ${at.column} 列の「)」に対応する「(」がありません`,
        span: { start: i, end: i + 1 },
      };
    }
  }
  if (!endedEarly || opens.length === 0) return null;
  const open = opens[opens.length - 1]!;
  const at = lineColumnAt(sql, open);
  return { message: `${at.line} 行 ${at.column} 列の「(」が閉じていません`, span: { start: open, end: open + 1 } };
}

/** 後ろに来ると、前の語の項目や条件が抜けていると分かる語 */
const CLAUSE_WORDS =
  'AND|OR|WHERE|GROUP|ORDER|HAVING|FROM|JOIN|INNER|LEFT|RIGHT|FULL|CROSS|NATURAL|UNION|MINUS|INTERSECT|EXCEPT|FETCH|OFFSET|LIMIT|ON|SET';

/**
 * 項目や条件を書き忘れた形。パーサーは次の語を名前として読み、さらに後ろの語でエラーにするので、
 * エラーの位置だけでは原因が分からない。エラーの位置がその形のすぐ後ろ（次の語まで）にあるときだけ原因とみなす
 */
const MISSING_OPERAND_RULES: Array<{ re: RegExp; message: (word: string) => string }> = [
  {
    // `GROUP BY a,` や `SET a = 1, WHERE`。`, FROM` は missingSelectItemCause が先に扱う
    re: new RegExp(String.raw`,\s*(?=$|\)|\b(?:${CLAUSE_WORDS})\b)`, 'gi'),
    message: () => '「,」の後ろに項目がありません。余分な「,」を消してください',
  },
  {
    // `IS NOT` の NOT は条件ではなく NULL などを取るので、次の規則で扱う
    re: new RegExp(String.raw`\b(WHERE|AND|OR|ON|HAVING|(?<!\bIS\s+)NOT)\b\s*(?=$|\)|\b(?:${CLAUSE_WORDS})\b)`, 'gi'),
    message: (word) => `「${word.toUpperCase()}」の後ろに条件がありません`,
  },
  {
    re: new RegExp(String.raw`\b(IS(?:\s+NOT)?)\b\s*(?=$|\)|\b(?:${CLAUSE_WORDS})\b)`, 'gi'),
    message: (word) => `「${word.toUpperCase().replace(/\s+/g, ' ')}」の後ろに NULL などがありません`,
  },
  {
    re: new RegExp(String.raw`\bSET\b\s*(?=$|\b(?:WHERE)\b)`, 'gi'),
    message: () => '「SET」の後ろに、更新する列と値がありません',
  },
  {
    re: new RegExp(String.raw`\bFROM\b\s*(?=$|\b(?:${CLAUSE_WORDS})\b)`, 'gi'),
    message: () => '「FROM」の後ろにテーブルがありません',
  },
  {
    re: new RegExp(String.raw`\bBY\b\s*(?=$|\b(?:${CLAUSE_WORDS})\b)`, 'gi'),
    message: () => '「BY」の後ろに項目がありません',
  },
  {
    // `WITHIN GROUP (ORDER BY …)` の GROUP は BY を取らない
    re: /(?<!\bWITHIN\s+)\b(GROUP|ORDER)\b(?!\s+(?:SIBLINGS\s+)?BY\b)/gi,
    message: (word) => `「${word.toUpperCase()}」の後ろに BY がありません`,
  },
  {
    re: /\bIN\s*\(\s*\)/gi,
    message: () => '「IN ( )」の括弧の中に値がありません',
  },
];

function missingOperandCause(
  sql: string,
  masked: string,
  errorStart: number,
): { message: string; span: SourceSpan } | null {
  for (const { re, message } of MISSING_OPERAND_RULES) {
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(masked)) !== null) {
      if (match.index > errorStart) break;
      // 一致の後ろの語（エラーの原因になった語）の終わりと、その後ろの空白まで
      let end = match.index + match[0].length;
      end += /^(?:[\w$#]+|\))?/.exec(masked.slice(end))![0].length;
      end += /^\s*/.exec(masked.slice(end))![0].length;
      if (errorStart > end) continue;
      const at = lineColumnAt(sql, match.index);
      const word = (match[1] ?? match[0]).trim();
      return {
        message: `${at.line} 行 ${at.column} 列の${message(word)}`,
        span: { start: match.index, end: match.index + Math.max(1, word.length) },
      };
    }
  }
  return null;
}

/**
 * 列を書き忘れた SELECT（`SELECT FROM t`、`SELECT a, FROM t`）。パーサーは FROM を列の名前として読み、
 * その後ろの語でエラーにするので、エラーの位置だけでは原因が分からない
 */
function missingSelectItemCause(
  sql: string,
  masked: string,
  errorStart: number,
): { message: string; span: SourceSpan } | null {
  const re = /\bSELECT(\s+(?:(?:DISTINCT|UNIQUE|ALL)\s+)?)FROM\b|,(\s*)FROM\b/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(masked)) !== null) {
    if (match.index > errorStart) break;
    const at = lineColumnAt(sql, match.index);
    if (match[0].startsWith(',')) {
      return {
        message: `${at.line} 行 ${at.column} 列の「,」の後ろに列がありません。最後の列の後ろの「,」を消してください`,
        span: { start: match.index, end: match.index + 1 },
      };
    }
    return {
      message: `${at.line} 行 ${at.column} 列の SELECT の後ろに、表示する列がありません。列の名前か * を書いてください`,
      span: { start: match.index, end: match.index + 'SELECT'.length },
    };
  }
  return null;
}

/**
 * 位置を持たない英語のエラーの文のうち、意味の分かるものを日本語にする。分からないものはそのまま返す。
 * 予約語を別名の位置に書くと、node-sql-parser は位置の無いエラーを投げる。
 * 予約語の一覧は SQL パーサー（MySQL ビルド）のもので、Oracle の予約語と同じとは限らない
 */
export function translateParserMessage(message: string): string {
  const reserved = RESERVED_ALIAS_MESSAGE_RE.exec(message);
  if (reserved) {
    return `「${reserved[1]}」はこの解析では予約語として扱うので、そのままでは別名に使えません。別名にするなら二重引用符（"）で囲んでください`;
  }
  return message;
}

/**
 * node-sql-parser（peggy）の構文エラーの文 `Expected "#", "$", ... but "x" found.` から、見つかった文字を取り出す。
 * 入力の終わりで止まったときは null、この形の文でなければ undefined を返す。
 * 文の大半は期待していた字句の一覧（数百文字の英語）で、そのまま出すと読めず、スクリーンリーダーも全部読み上げる
 */
export function syntaxErrorFound(message: string): string | null | undefined {
  const match = /^Expected .* but (end of input|"((?:[^"\\]|\\.)*)") found\.$/s.exec(message);
  if (!match) return undefined;
  if (match[1] === 'end of input') return null;
  try {
    return JSON.parse(`"${match[2]}"`) as string;
  } catch {
    return match[2];
  }
}

/** オフセットを 1 始まりの行・列に変える */
export function lineColumnAt(text: string, offset: number): { line: number; column: number } {
  const before = text.slice(0, offset);
  const lastNewline = before.lastIndexOf('\n');
  return { line: before.split('\n').length, column: offset - lastNewline };
}

/**
 * node-sql-parser の構文エラー（location 付き）を、入力 sql 上の範囲に変える。
 * location は前処理後の SQL 上のオフセットなので、対応表で入力の座標へ戻す。
 * 入力の末尾で文が途切れたときは、最後の空白でない 1 文字を範囲にする（長さ 0 だとエディタに印を描けない）
 */
function syntaxErrorSpan(
  err: unknown,
  processedToInput: number[],
  sql: string,
): SourceSpan | undefined {
  const location = (err as { location?: { start?: { offset?: unknown }; end?: { offset?: unknown } } })
    ?.location;
  const startOffset = location?.start?.offset;
  if (typeof startOffset !== 'number') return undefined;
  const endOffset = typeof location?.end?.offset === 'number' ? location.end.offset : startOffset;

  const contentEnd = sql.trimEnd().length;
  if (contentEnd === 0) return undefined;
  const toInput = (offset: number): number =>
    offset < processedToInput.length ? processedToInput[offset]! : contentEnd;

  const start = toInput(startOffset);
  if (start >= contentEnd) return { start: contentEnd - 1, end: contentEnd };
  const end = Math.min(Math.max(toInput(endOffset), start + 1), contentEnd);
  return { start, end };
}

export const SAMPLE_SQL = `SELECT /*+ LEADING(u o) USE_NL(o) */
  u.user_id,
  u.user_name,
  u.email,
  o.order_no,
  o.total_amount,
  p.product_name,
  NVL(c.category_name, '未分類') AS category_name,
  lm.metric_score,
  hot.order_cnt
FROM users u
INNER JOIN orders o ON o.user_id = u.user_id
LEFT JOIN order_items oi ON oi.order_id = o.order_id
INNER JOIN products p ON p.product_id = oi.product_id AND (p.status = 'ACTIVE' OR p.clearance_flg = 1)
LEFT JOIN line_metrics lm ON lm.user_id = u.user_id AND lm.order_id = o.order_id AND lm.product_id = p.product_id
LEFT JOIN categories c ON c.category_id = p.category_id
INNER JOIN (
  SELECT user_id, COUNT(*) AS order_cnt
  FROM orders
  GROUP BY user_id
  HAVING COUNT(*) >= 2
) hot ON hot.user_id = u.user_id
WHERE u.status = 'ACTIVE'
  AND o.created_at >= TO_DATE('2024-01-01', 'YYYY-MM-DD')
  AND (
    o.total_amount > 1000
    OR u.email LIKE '%@example.com'
  )
  AND p.category_id IN (
    SELECT c2.category_id FROM categories c2
    WHERE c2.active_flg = 1
      AND EXISTS (
        SELECT 1 FROM category_stats cs
        WHERE cs.category_id = c2.category_id AND cs.product_cnt > 0
      )
  )
  AND oi.quantity BETWEEN 1 AND 10
  AND EXISTS (
    SELECT 1 FROM payments pay
    INNER JOIN payment_methods pm ON pm.method_id = pay.method_id
    WHERE pay.order_id = o.order_id AND pay.status = 'PAID' AND pm.enabled_flg = 1
  )
  AND u.user_id NOT IN (
    SELECT bu.user_id FROM banned_users bu
    WHERE bu.banned_at >= TO_DATE('2023-01-01', 'YYYY-MM-DD')
      OR bu.reason IN (SELECT code FROM ban_reasons WHERE severity = 'HIGH')
  )
GROUP BY u.user_id, u.user_name, u.email, o.order_no, o.total_amount, p.product_name, c.category_name, lm.metric_score, hot.order_cnt
HAVING SUM(oi.quantity) > (
  SELECT AVG(item_cnt) FROM (
    SELECT COUNT(*) AS item_cnt FROM order_items GROUP BY order_id
  ) avg_items
)
ORDER BY o.created_at DESC, o.total_amount DESC NULLS LAST
FETCH FIRST 100 ROWS ONLY`;

export const UPDATE_SAMPLE_SQL = `UPDATE users u
SET
  u.status = 'INACTIVE',
  u.updated_at = SYSDATE,
  u.last_order_amount = (
    SELECT MAX(o.total_amount)
    FROM orders o
    WHERE o.user_id = u.user_id
  )
WHERE u.last_login_at < TO_DATE('2023-01-01', 'YYYY-MM-DD')
  AND (
    u.status IN ('PENDING', 'HOLD')
    OR u.email LIKE '%@deprecated.example'
  )
  AND EXISTS (
    SELECT 1
    FROM orders o
    WHERE o.user_id = u.user_id
      AND o.total_amount > 0
  )`;

export const DELETE_SAMPLE_SQL = `DELETE FROM order_items oi
WHERE oi.quantity IS NULL
  AND EXISTS (
    SELECT 1
    FROM orders o
    INNER JOIN users u ON u.user_id = o.user_id
    WHERE o.order_id = oi.order_id
      AND o.created_at < TO_DATE('2022-01-01', 'YYYY-MM-DD')
      AND u.status = 'DELETED'
  )
  AND oi.order_id NOT IN (
    SELECT s.order_id FROM shipments s WHERE s.shipped_at IS NOT NULL
  )`;

export const UNION_SAMPLE_SQL = `SELECT
  u.user_id,
  u.user_name,
  u.email,
  o.order_no,
  o.total_amount,
  'ACTIVE' AS source
FROM users u
INNER JOIN orders o ON o.user_id = u.user_id
LEFT JOIN order_items oi ON oi.order_id = o.order_id
INNER JOIN products p ON p.product_id = oi.product_id
WHERE u.status = 'ACTIVE'
  AND o.created_at >= TO_DATE('2024-01-01', 'YYYY-MM-DD')
  AND o.total_amount > (
    SELECT AVG(total_amount) FROM orders WHERE status = 'COMPLETED'
  )
GROUP BY u.user_id, u.user_name, u.email, o.order_no, o.total_amount
HAVING COUNT(oi.item_id) > 0

UNION ALL

SELECT
  au.user_id,
  au.user_name,
  au.email,
  NULL AS order_no,
  0 AS total_amount,
  'ARCHIVED' AS source
FROM archived_users au
LEFT JOIN user_profiles up ON up.user_id = au.user_id
INNER JOIN (
  SELECT user_id, MAX(archived_at) AS last_archived
  FROM audit_log
  WHERE action = 'ARCHIVE'
  GROUP BY user_id
) al ON al.user_id = au.user_id
WHERE au.archived_at IS NOT NULL

MINUS

SELECT
  g.user_id,
  g.user_name,
  g.email,
  NULL AS order_no,
  0 AS total_amount,
  'GUEST' AS source
FROM guest_users g
LEFT JOIN guest_sessions gs ON gs.guest_id = g.user_id
WHERE g.trial_ends_at < SYSDATE
  AND gs.last_seen_at < SYSDATE - 30
  AND NOT EXISTS (
    SELECT 1 FROM orders o WHERE o.user_id = g.user_id
  )`;

/** 旧式（Oracle 独自）の外部結合演算子 `(+)` を使ったサンプル */
export const LEGACY_JOIN_SAMPLE_SQL = `SELECT
  e.emp_no,
  e.emp_name,
  d.dept_name,
  m.emp_name AS manager_name,
  NVL(b.bonus_amount, 0) AS bonus_amount
FROM employees e, departments d, employees m, bonuses b
WHERE e.dept_no = d.dept_no
  AND e.manager_no = m.emp_no(+)
  AND e.emp_no = b.emp_no(+)
  AND b.fiscal_year(+) = 2024
  AND d.location IN ('TOKYO', 'OSAKA')
  AND e.hired_at >= TO_DATE('2015-04-01', 'YYYY-MM-DD')
ORDER BY d.dept_name, e.emp_no`;

/** 階層問い合わせ（CONNECT BY / START WITH）のサンプル */
export const HIERARCHICAL_SAMPLE_SQL = `SELECT
  LEVEL AS depth,
  e.emp_no,
  e.emp_name,
  e.manager_no,
  d.dept_name,
  SYS_CONNECT_BY_PATH(e.emp_name, '/') AS path
FROM employees e
INNER JOIN departments d ON d.dept_no = e.dept_no
WHERE e.retired_flg = 0
START WITH e.manager_no IS NULL
CONNECT BY NOCYCLE PRIOR e.emp_no = e.manager_no
ORDER BY LEVEL, e.emp_no
FETCH FIRST 50 ROWS ONLY`;

export { exprToString };

import { tableNamesOf } from './join-group';
import type { ConditionNode, JoinEdge, JoinType, ParsedQuery, TableRef } from './types';
import { NO_JOIN_CONDITION, joinConditionDisplayText, resolveJoinConditionExpression } from './join-condition';
import { exprForText, type ExprText } from './expr-text';
import { findQualifierReferences, maskLiteralsAndComments, readBalancedParenEnd } from './sql-lex';

export interface EffectiveInnerReason {
  kind: 'inner_join' | 'where' | 'having';
  label: string;
  /** kind === 'inner_join' のときの結合種別 */
  joinType?: JoinType;
  /** kind === 'inner_join' で、後続の結合が SQL 上は外部結合で、実質 INNER JOIN になっているもの */
  viaEffectiveInner?: boolean;
}

export interface EffectiveInnerAnalysis {
  joinId: string;
  reasons: EffectiveInnerReason[];
  /** 実質 INNER 判定の根拠となった nullable 側テーブル id（RIGHT JOIN は左側の複数可） */
  nullableTableIds: string[];
}

/**
 * NULL を受け取っても NULL 以外を返しうる構文。
 * これを含む式は、nullable 側の列が NULL でも真になりうるので、NULL 行を除外する根拠にしない。
 * 例: `CASE WHEN o.x IS NULL THEN 1 ELSE 0 END = 1`、`a.x IN (o.y, 1)`、`o.x || 'a' = 'a'`。
 * Oracle の `||` は、片方が NULL でももう片方の値を返す（Oracle Database 23 SQL Language Reference
 * 「Concatenation Operator」: null can result only from the concatenation of two null strings）。
 * 関数（NVL・DECODE など）は、引数の位置まで見て別に判定する（referencesTableOnlyInsideNonPropagatingCalls）
 */
const NULL_SWALLOWING_RE = /\b(?:case|exists|select|is|in|or|and)\b|\|\|/i;

/** 集約関数の呼び出し（Oracle Database 23 SQL Language Reference「Aggregate Functions」） */
const AGGREGATE_CALL_RE =
  /\b(?:count|sum|avg|min|max|stddev|stddev_pop|stddev_samp|variance|var_pop|var_samp|median|listagg|collect|corr|covar_pop|covar_samp|regr_\w+|approx_count_distinct|any_value|grouping|grouping_id)\s*\(/i;

/**
 * 値がすべて NULL のグループでも NULL を返さない集約として扱うもの。HAVING の根拠にしない。
 * COUNT と REGR_COUNT は数か 0 を返す（「Aggregate Functions」: COUNT and REGR_COUNT never return null）。
 * GROUPING・GROUPING_ID・APPROX_COUNT_DISTINCT は、NULL を返すかをリファレンスで確かめていないので、
 * 根拠にしない側に入れている
 */
const NON_NULL_AGGREGATE_CALL_RE = /\b(?:count|regr_count|grouping|grouping_id|approx_count_distinct)\s*\(/i;

/** 両辺のどちらかが NULL でも真偽や値が決まる演算子。葉として来ても NULL 行を除外する根拠にしない */
const NON_NULL_PROPAGATING_OPERATORS = new Set(['||', 'OR', 'AND']);

function tableIdentifiers(table: TableRef): string[] {
  if (table.joinGroupNames) return tableNamesOf(table);
  const ids = [table.alias, table.table, table.displayName].filter(Boolean) as string[];
  return [...new Set(ids)];
}

/** SQL 本文でこのテーブル参照を指す名前。別名を付けたら別名でしか参照できない。結合のまとまりは、中の表の数だけある */
function primaryIdentifiers(table: TableRef): string[] {
  const names = table.joinGroupNames ?? [table.alias || table.table || table.displayName];
  return names.filter(Boolean).map((name) => name.toLowerCase());
}

/**
 * 式の中でこのテーブル参照だけを指す識別子。
 *
 * tableIdentifiers は主名のほかに、別名解決後のテキスト（`u.` が `users.` になる）用に
 * 実テーブル名も候補に含む。自己結合ではこの副次名が別インスタンスと衝突するため、
 * `FROM users LEFT JOIN users u2` の `users.` を u2 への参照と誤読していた。
 *
 * そこで副次名は、他の参照の主名でも他の参照の副次名でもないときだけ採用する。
 * 主名（上の例の無別名 `users`）はそのインスタンスを一意に指すので落とさない。
 */
function tableReferenceIdentifiers(table: TableRef, allTables: TableRef[]): string[] {
  const primaryCounts = new Map<string, number>();
  const secondaryCounts = new Map<string, number>();

  for (const other of allTables) {
    const primaries = primaryIdentifiers(other);
    for (const primary of primaries) primaryCounts.set(primary, (primaryCounts.get(primary) ?? 0) + 1);
    for (const id of tableIdentifiers(other)) {
      const key = id.toLowerCase();
      if (primaries.includes(key)) continue;
      secondaryCounts.set(key, (secondaryCounts.get(key) ?? 0) + 1);
    }
  }

  const own = primaryIdentifiers(table);
  return tableIdentifiers(table).filter((id) => {
    const key = id.toLowerCase();
    // 主名は、他の参照と重複していなければそのインスタンスを一意に指す
    if (own.includes(key)) return (primaryCounts.get(key) ?? 0) === 1;
    // 副次名は、他の参照の主名・副次名と衝突したら誰を指すか決められない
    if ((primaryCounts.get(key) ?? 0) > 0) return false;
    return (secondaryCounts.get(key) ?? 0) === 1;
  });
}

/**
 * 関数の呼び出しや語を正規表現で探す前に、文字列リテラル・コメントと、二重引用符で囲んだ名前の中身を空白へ潰す。
 * `WHERE u.note = 'o.id'` の `'o.id'` や、名前 `"x or y"` の中の語を SQL の一部と読むと、判定を誤る。
 * 名前を囲む二重引用符は残す（`"my func"(…)` を関数の呼び出しと分かるようにする）。
 * 長さを保つので、マスク後の位置は元の式の位置と一致する。表の参照は、式が持つ参照の位置（ExprText）で探す
 */
function maskExprLiterals(expr: string): string {
  return maskLiteralsAndComments(expr).replace(/"(?:[^"]|"")*"/g, (name) => `"${' '.repeat(name.length - 2)}"`);
}

/**
 * 条件の label・left・right の式。解析のときに記録した表の参照の位置を使う。記録が無いとき（文字列だけを
 * 書き換えた条件など）は、文字列を読み直して参照を探す
 */
function nodeExpr(node: ConditionNode, field: 'label' | 'left' | 'right'): ExprText | undefined {
  const text = node[field];
  if (text === undefined) return undefined;
  return exprForText(text, node.exprs?.[field], findQualifierReferences);
}

/** 式の中の、このテーブルを指す参照の位置 */
function tableRefStartPositions(expr: ExprText, identifiers: string[]): number[] {
  const names = new Set(identifiers.map((id) => id.toLowerCase()));
  return expr.refs.filter((ref) => names.has(ref.name.toLowerCase())).map((ref) => ref.start);
}

function expressionReferencesTable(expr: ExprText, identifiers: string[]): boolean {
  return tableRefStartPositions(expr, identifiers).length > 0;
}

export function isInnerJoinType(type: JoinType): boolean {
  return type === 'INNER JOIN' || type === 'JOIN';
}

/** ON / USING があるか（直積の CROSS JOIN と INNER 相当の CROSS JOIN ON を区別する） */
export function joinHasOnCondition(join: JoinEdge): boolean {
  if (join.conditionRoot) return true;
  const condition = join.condition.trim();
  return condition.length > 0 && condition !== NO_JOIN_CONDITION;
}

/**
 * すべての行の組み合わせ（直積）を作る結合か。ON / USING の無い CROSS JOIN と、
 * カンマで並べただけのテーブル（WHERE に結合条件が無いもの。解析では CROSS JOIN として持つ）
 */
export function isCartesianJoin(join: JoinEdge): boolean {
  return (join.type === 'CROSS JOIN' || isInnerJoinType(join.type)) && !joinHasOnCondition(join);
}

/**
 * 結果行を絞り込む INNER 相当（ON / USING 付き CROSS JOIN を含む）。
 * 直積の CROSS JOIN は含めない。端点の可換比較は query-result-diff の isCommutativeJoinType。
 */
export function isInnerLikeJoin(join: JoinEdge): boolean {
  if (isInnerJoinType(join.type)) return true;
  return join.type === 'CROSS JOIN' && joinHasOnCondition(join);
}

function isOuterJoinWithNullableSide(type: JoinType): boolean {
  return type === 'LEFT JOIN' || type === 'RIGHT JOIN';
}

function tableIndexInFrom(tables: TableRef[], tableId: string): number {
  return tables.findIndex((t) => t.id === tableId);
}

/** 外部結合で NULL 埋めされうる側のテーブル（RIGHT JOIN はターゲットより左の全体） */
function nullableSideTables(join: JoinEdge, tables: TableRef[]): TableRef[] {
  if (join.type === 'LEFT JOIN') {
    const target = tables.find((t) => t.id === join.targetId);
    return target ? [target] : [];
  }
  if (join.type === 'RIGHT JOIN') {
    const targetIdx = tableIndexInFrom(tables, join.targetId);
    if (targetIdx < 0) return [];
    return tables.filter((_, i) => i < targetIdx);
  }
  return [];
}

function tableDisplayLabel(table: TableRef): string {
  if (table.cteName) {
    return table.alias && table.alias !== table.cteName ? `${table.cteName}（CTE、${table.alias}）` : `${table.cteName}（CTE）`;
  }
  if (table.joinGroupNames) return table.displayName;
  if (table.isDerived) {
    if (/派生テーブル/.test(table.displayName)) return table.displayName;
    return `${table.displayName}（派生テーブル）`;
  }
  const physical = table.schema ? `${table.schema}.${table.table}` : table.table;
  if (table.alias && table.alias !== table.table) {
    return `${physical}（${table.alias}）`;
  }
  return physical;
}

function innerJoinReasonLabel(join: JoinEdge, tables: TableRef[]): string {
  const target = tables.find((t) => t.id === join.targetId);
  const name = target ? tableDisplayLabel(target) : join.targetId;
  const typeLabel = join.type === 'JOIN' ? 'INNER JOIN' : join.type;
  return `${typeLabel} ${name}`;
}

/**
 * 引数が NULL なら NULL を返す関数。ここに無い関数は、NULL を受け取っても NULL 以外を返しうるものとして扱う
 * （NVL・NVL2・COALESCE・DECODE・NULLIF・LNNVL は NULL を別の値に置き換え、REPLACE と CONCAT は引数の一部が
 * NULL でも残りの引数から値を返し、利用者が作ったファンクションは何を返すか分からない）。
 *
 * 根拠（Oracle Database 23 SQL Language Reference）:
 * - TRIM・LENGTH・TO_NUMBER・TRANSLATE は、各関数のページに「引数が null なら null を返す」と書かれている
 * - ほかのスカラー関数は、各ページに記述が無い。「About SQL Functions」の
 *   「Most scalar functions return null when given a null argument」と、一般に知られた動作に基づく推定
 * - 集約関数は「Aggregate Functions」の、値がすべて null なら null を返す、という記述に基づく
 *   （COUNT など NULL を返さない集約は isGroupLevelNullRejecting で除く）
 * NOT は関数ではないが、同じく NULL をそのまま伝える
 */
const NULL_PROPAGATING_FUNCTIONS = new Set([
  'upper', 'lower', 'initcap', 'trim', 'ltrim', 'rtrim', 'substr', 'instr', 'length', 'lpad', 'rpad', 'translate',
  'abs', 'ceil', 'floor', 'round', 'trunc', 'mod', 'sign', 'sqrt', 'power',
  'to_char', 'to_number', 'to_date', 'to_timestamp', 'add_months', 'months_between', 'last_day',
  'cast', 'greatest', 'least',
  'not',
  'sum', 'avg', 'min', 'max', 'stddev', 'stddev_pop', 'stddev_samp', 'variance', 'var_pop', 'var_samp', 'median',
]);

/**
 * 関数の呼び出し（名前と開き括弧）。名前には日本語の文字セットの文字（U+0080〜U+FFFF）も含める。
 * 二重引用符で囲んだ名前の呼び出し（maskExprLiterals で中身を空白にした `` "   "( ``）も探す。名前が分からないので、
 * NULL を伝えると確かめていない関数として扱う
 */
const FUNCTION_CALL_RE = /(?<![\w$#\u0080-\uFFFF"])("[ ]*"|[\w$#\u0080-\uFFFF]+)\s*\(/gu;

/** NULL を伝えると確かめていない関数の、引数の範囲（開き括弧の直後〜閉じ括弧の直前） */
function findNonPropagatingCallArgSpans(rawExpr: string): Array<{ start: number; end: number }> {
  const expr = maskExprLiterals(rawExpr);
  const spans: Array<{ start: number; end: number }> = [];
  for (const match of expr.matchAll(FUNCTION_CALL_RE)) {
    // `pkg.upper(x)` は、そのパッケージやスキーマのファンクション。名前が組み込みの関数と同じでも別の関数になる
    const qualified = expr[match.index - 1] === '.';
    if (!qualified && NULL_PROPAGATING_FUNCTIONS.has(match[1]!.toLowerCase())) continue;
    const openParen = match.index + match[0].length - 1;
    const callEnd = readBalancedParenEnd(expr, openParen);
    spans.push({ start: openParen + 1, end: callEnd === null ? expr.length : callEnd - 1 });
  }
  return spans;
}

/**
 * nullable 側への参照がすべて、NULL を伝えると確かめていない関数の引数の中にあるか。
 * 例: `NVL(o.total, 0) = 0` や `DECODE(o.x, NULL, 1, 0) = 1` は、未結合行（列が NULL）でも真になりうるので実質 INNER にしない。
 * 引数の外に参照が 1 つでもあれば（`f(a.x) = o.y`）、その列が NULL の行では式全体も NULL になる
 */
function referencesTableOnlyInsideNonPropagatingCalls(
  expr: ExprText,
  identifiers: string[],
): boolean {
  if (!expressionReferencesTable(expr, identifiers)) return false;
  const spans = findNonPropagatingCallArgSpans(expr.text);
  if (spans.length === 0) return false;
  const refs = tableRefStartPositions(expr, identifiers);
  if (refs.length === 0) return false;
  return refs.every((pos) => spans.some((span) => pos >= span.start && pos < span.end));
}

/**
 * 式がこのテーブルの列を読み、その列が NULL なら式全体も NULL になるか。
 * 式の中身までは解析せず、NULL を別の値に変えうる構文が 1 つでもあれば false にする。
 */
function expressionPropagatesNull(expr: ExprText | undefined, identifiers: string[]): boolean {
  if (!expr || !expressionReferencesTable(expr, identifiers)) return false;
  if (NULL_SWALLOWING_RE.test(maskExprLiterals(expr.text))) return false;
  // 参照が、NULL を伝えると確かめていない関数の引数の中にしか無いときは、未結合行を残しうる
  if (referencesTableOnlyInsideNonPropagatingCalls(expr, identifiers)) return false;
  return true;
}

/**
 * WHERE 由来の結合（旧式 `(+)`）へ取り込まれた条件ノードの id。
 *
 * ANSI では結合条件は ON 句にあるので WHERE を走査しても出てこないが、`(+)` では
 * `WHERE e.dept_no = d.dept_no(+)` のように WHERE に残ったままで JoinEdge が組まれる。
 * 除外しないと、その結合自身の結合条件を「NULL 行を弾く絞り込み」と読んでしまう。
 */
function joinDerivedConditionIds(joins: JoinEdge[]): Set<string> {
  const ids = new Set<string>();
  const walk = (node: ConditionNode | undefined): void => {
    if (!node) return;
    ids.add(node.id);
    for (const child of node.children ?? []) walk(child);
  };
  for (const join of joins) {
    if (!join.fromWhereClause) continue;
    walk(join.conditionRoot);
  }
  return ids;
}

/**
 * 結合条件として表示済みのノードを WHERE ツリーから取り除く。
 *
 * 旧式 `(+)` は結合条件が WHERE に残るため、そのまま描くと「行の絞り込み」へ結合条件が
 * 並んでしまう（ANSI なら ON 句にあり出てこない）。AND / OR は子が減った結果 1 件なら畳む。
 */
export function conditionTreeWithoutJoinConditions(
  where: ConditionNode | undefined,
  joins: JoinEdge[],
): ConditionNode | undefined {
  if (!where) return undefined;
  const excluded = joinDerivedConditionIds(joins);
  if (excluded.size === 0) return where;

  const prune = (node: ConditionNode): ConditionNode | undefined => {
    if (excluded.has(node.id)) return undefined;
    if (node.type !== 'and' && node.type !== 'or') return node;
    const children = (node.children ?? [])
      .map(prune)
      .filter((child): child is ConditionNode => child !== undefined);
    if (children.length === 0) return undefined;
    if (children.length === 1) return children[0];
    return { ...node, children };
  };

  return prune(where);
}

/**
 * `(+)` が付いた側がこのテーブルを指す比較か。
 *
 * Oracle は `b.fiscal_year(+) = 2024` を結合条件の一部として扱い、未結合行を残す
 * （ANSI の `LEFT JOIN b ON … AND b.fiscal_year = 2024` 相当）。絞り込みとして数えない。
 */
function isOuterJoinMarkedForTable(node: ConditionNode, identifiers: string[]): boolean {
  if (!node.outerJoinSide) return false;
  const marked = nodeExpr(node, node.outerJoinSide === 'left' ? 'left' : 'right');
  return !!marked && expressionReferencesTable(marked, identifiers);
}

/**
 * この葉の条件が、nullable 側の列がすべて NULL の行（未結合行）では決して真にならないか。
 * negated は NOT の内側にあるとき true。値が NULL になる条件は NOT を付けても NULL のままだが、
 * `IS NOT NULL` や `IN (サブクエリ)` は NOT を付けると未結合行で真になる。
 */
function isNullRejectingLeaf(
  node: ConditionNode,
  identifiers: string[],
  negated: boolean,
  joinDerivedIds: Set<string>,
): boolean {
  if (joinDerivedIds.has(node.id)) return false;
  if (isOuterJoinMarkedForTable(node, identifiers)) return false;
  const operator = (node.operator ?? '').replace(/\s+/g, ' ').trim().toUpperCase();

  switch (node.type) {
    case 'comparison':
    case 'like': {
      if (NON_NULL_PROPAGATING_OPERATORS.has(operator)) return false;
      if (operator === 'IS' || operator === 'IS NOT') {
        return isTestRejectsNull(node, identifiers, operator === 'IS NOT' ? !negated : negated);
      }
      const quantifier = /^(ALL|ANY|SOME)\s*\(/i.exec((node.right ?? '').trim())?.[1]?.toUpperCase();
      if (quantifier) {
        // サブクエリが 0 行のとき、`x <> ALL (…)` は x が NULL でも真、`x = ANY (…)` は偽になる
        // （Oracle Database 23 SQL Language Reference「Comparison Conditions」）。1 行以上なら x が NULL のときはどちらも NULL。
        // 真にならないのは ALL を否定したときと、ANY を否定しないとき
        if ((quantifier === 'ALL') !== negated) return false;
        return expressionPropagatesNull(nodeExpr(node, 'left'), identifiers);
      }
      return (
        expressionPropagatesNull(nodeExpr(node, 'left'), identifiers) ||
        expressionPropagatesNull(nodeExpr(node, 'right'), identifiers)
      );
    }
    case 'between':
      // 境界側だけが NULL のとき、NOT BETWEEN は真になりうる（`5 NOT BETWEEN NULL AND 1`）。左辺だけを見る
      return expressionPropagatesNull(nodeExpr(node, 'left'), identifiers);
    case 'in':
      // `NULL NOT IN (空のサブクエリ)` は真。サブクエリ相手は否定の無い IN だけを根拠にする
      if (node.nestedQuery && (negated || operator !== 'IN')) return false;
      // リスト側にだけ参照があるとき（`a.x IN (o.y, 1)`）は未結合行でも真になりうる。左辺だけを見る
      return expressionPropagatesNull(nodeExpr(node, 'left'), identifiers);
    case 'subquery':
      if (NON_NULL_PROPAGATING_OPERATORS.has(operator)) return false;
      return expressionPropagatesNull(nodeExpr(node, 'left'), identifiers);
    case 'function':
    case 'raw':
      return expressionPropagatesNull(nodeExpr(node, 'label'), identifiers);
    case 'is_null':
      return isTestRejectsNull(node, identifiers, negated);
    default:
      // exists は根拠にしない
      return false;
  }
}

/**
 * `x IS NULL` / `x IS NOT NULL` などで、x が NULL の行では決して真にならないか。
 * inverted は IS NOT と外側の NOT を合わせて、否定が奇数回掛かっているとき true。
 * x が NULL のとき `IS NULL` は真、`IS TRUE` / `IS FALSE` は偽になる（否定するとそれぞれ逆）
 */
function isTestRejectsNull(node: ConditionNode, identifiers: string[], inverted: boolean): boolean {
  const target = (node.right ?? '').trim().toUpperCase();
  let rejects: boolean;
  if (target === 'NULL' || target === 'UNKNOWN') rejects = inverted;
  else if (target === 'TRUE' || target === 'FALSE') rejects = !inverted;
  else return false;
  return rejects && expressionPropagatesNull(nodeExpr(node, 'left'), identifiers);
}

interface NullRejectingLeaf {
  node: ConditionNode;
  /** NOT の内側にある葉。理由に出すときは NOT を付けて、元の条件と同じ意味の文にする */
  negated: boolean;
}

/** 条件木を、理由の文に書く SQL の形にする（AND / OR の入れ子は括弧で囲む） */
function conditionText(node: ConditionNode): string {
  if (node.type === 'not') return `NOT (${(node.children ?? []).map(conditionText).join(' AND ')})`;
  if (node.type === 'and' || node.type === 'or') {
    const joiner = node.type === 'and' ? ' AND ' : ' OR ';
    return (node.children ?? [])
      .map((child) => (child.type === 'and' || child.type === 'or' ? `(${conditionText(child)})` : conditionText(child)))
      .join(joiner);
  }
  return node.label;
}

/**
 * 条件木から「未結合行では決して真にならない」葉を集める。
 * AND は、どれか 1 つの枝が真にならなければ全体も真にならない。
 * OR は、すべての枝が真にならないときだけ全体も真にならない（`b.x = 1 OR b.z = 2` は b の無い行で両方とも
 * 真にならない）。そのときは OR 全体を 1 つの葉として返す。1 つでも真になりうる枝があれば根拠にしない。
 * NOT の内側では AND と OR が入れ替わる（`NOT (A AND B)` は `NOT A OR NOT B`）。
 */
function collectNullRejectingLeaves(
  node: ConditionNode | undefined,
  identifiers: string[],
  joinDerivedIds: Set<string>,
  negated = false,
): NullRejectingLeaf[] {
  if (!node) return [];

  if (node.type === 'not') {
    return (node.children ?? []).flatMap((child) =>
      collectNullRejectingLeaves(child, identifiers, joinDerivedIds, !negated),
    );
  }

  if (node.type === 'and' || node.type === 'or') {
    const actsAsOr = (node.type === 'or') !== negated;
    const perChild = (node.children ?? []).map((child) =>
      collectNullRejectingLeaves(child, identifiers, joinDerivedIds, negated),
    );
    if (!actsAsOr) return perChild.flat();
    if (perChild.length === 0 || perChild.some((leaves) => leaves.length === 0)) return [];
    return [{ node: { ...node, label: conditionText(node) }, negated }];
  }

  if (!isNullRejectingLeaf(node, identifiers, negated, joinDerivedIds)) return [];
  return [{ node, negated }];
}

function leafReasonText(leaf: NullRejectingLeaf): string {
  return leaf.negated ? `NOT (${leaf.node.label})` : leaf.node.label;
}

/** `GROUP BY ROLLUP (…)` / `CUBE (…)`。小計・総計の行は、未結合の行と結合できた行を同じグループにまとめる */
function hasSubtotalGrouping(query: ParsedQuery): boolean {
  return query.groupBy.some((fragment) => /^\s*(?:ROLLUP|CUBE|GROUPING\s+SETS)\s*\(/i.test(fragment.text));
}

/** ON の式に列と一緒に書ける語。これ以外の語は、表の名前を付けていない列かもしれない */
const CONDITION_WORDS = new Set(['and', 'or', 'not', 'is', 'null', 'in', 'between', 'like', 'escape', 'true', 'false', 'unknown']);

/** 列の名前（引用符を外して小文字にしたもの） */
function normalizedName(name: string): string {
  return name.replace(/"/g, '').toLowerCase();
}

/**
 * 式が読む列を「表.列」の形で返す。表の名前を付けていない列や、サブクエリ、値の決まり方が分からない関数を含み、
 * どの列で値が決まるかを言い切れないときは null
 */
function qualifiedColumnsOf(expr: ExprText): string[] | null {
  const masked = maskLiteralsAndComments(expr.text);
  const columns: string[] = [];
  let rest = '';
  let pos = 0;
  for (const ref of expr.refs) {
    const column = /^\s*\.\s*("(?:[^"]|"")*"|[\w$#\u0080-\uFFFF]+)/u.exec(masked.slice(ref.end));
    if (!column) return null;
    columns.push(`${ref.name.toLowerCase()}.${normalizedName(column[1]!)}`);
    // `sch.t.c` の sch は、記録した参照では範囲の外に残るので、名前の前の「sch.」も除く
    rest += `${masked.slice(pos, ref.start).replace(/(?:"(?:[^"]|"")*"|[\w$#\u0080-\uFFFF]+)\s*\.\s*$/u, '')} `;
    pos = ref.end + column[0].length;
  }
  rest += masked.slice(pos);
  if (rest.includes('"')) return null;
  for (const match of rest.matchAll(/([\w$#\u0080-\uFFFF]+)\s*(\()?/gu)) {
    const word = match[1]!.toLowerCase();
    if (/^\d/.test(word) || CONDITION_WORDS.has(word)) continue;
    if (!match[2] || !NULL_PROPAGATING_FUNCTIONS.has(word)) return null;
  }
  return columns;
}

/** GROUP BY に書いた「表.列」 */
function groupedColumns(query: ParsedQuery): Set<string> {
  const grouped = new Set<string>();
  for (const { text } of query.groupBy) {
    const column = /^\s*(?:(?:"(?:[^"]|"")*"|[\w$#\u0080-\uFFFF]+)\s*\.\s*)?("(?:[^"]|"")*"|[\w$#\u0080-\uFFFF]+)\s*\.\s*("(?:[^"]|"")*"|[\w$#\u0080-\uFFFF]+)\s*$/u.exec(text);
    if (column) grouped.add(`${normalizedName(column[1]!)}.${normalizedName(column[2]!)}`);
  }
  return grouped;
}

/**
 * 同じグループの行は、相手が見つかった行だけか、見つからなかった行だけになるか。
 * ON が読む列のうち、NULL で埋まらない側の列がすべて GROUP BY にあれば、同じグループの行は、相手が見つかるかどうかも同じになる。
 * `ON o.user_id = u.id GROUP BY u.id` はなる。`GROUP BY u.country` は、注文のある人と無い人が同じグループに入るので、ならない
 */
function groupsSeparateUnmatchedRows(query: ParsedQuery, join: JoinEdge, nullableTables: TableRef[]): boolean {
  if (query.groupBy.length === 0 || hasSubtotalGrouping(query)) return false;
  const nullable = new Set(
    nullableTables.flatMap((table) => tableReferenceIdentifiers(table, query.tables)).map((id) => id.toLowerCase()),
  );
  const grouped = groupedColumns(query);
  const check = (node: ConditionNode): boolean => {
    if (node.nestedQuery) return false;
    if (node.children?.length) return node.children.every(check);
    const columns = qualifiedColumnsOf(nodeExpr(node, 'label')!);
    return columns !== null && columns.every((column) => nullable.has(column.slice(0, column.lastIndexOf('.'))) || grouped.has(column));
  };
  const root = join.layoutConditionRoot ?? join.conditionRoot;
  return root !== undefined && check(root);
}

/**
 * HAVING の葉が、未結合の行のグループを除く根拠になるか。
 *
 * 集約はグループの行をまとめた値なので、次のときは根拠にしない。
 * - NULL だけのグループでも NULL を返さない集約を含む（`HAVING COUNT(o.id) = 0` は未結合の行だけを残す）
 * - 未結合の行と結合できた行が、同じグループ（ROLLUP / CUBE の小計の行を含む）に入ることがある。
 *   未結合の行も COUNT(*) などの集計に入ったまま残る
 */
function isGroupLevelNullRejecting(leaf: NullRejectingLeaf, groupsSeparate: boolean): boolean {
  const text = maskExprLiterals(leaf.node.label);
  if (!AGGREGATE_CALL_RE.test(text)) return true;
  if (NON_NULL_AGGREGATE_CALL_RE.test(text)) return false;
  return groupsSeparate;
}

function collectConditionReasons(
  query: ParsedQuery,
  kind: 'where' | 'having',
  identifiers: string[],
  joinDerivedIds: Set<string>,
  groupsSeparate = false,
): EffectiveInnerReason[] {
  const prefix = kind === 'where' ? 'WHERE' : 'HAVING';
  const leaves = collectNullRejectingLeaves(kind === 'where' ? query.where : query.having, identifiers, joinDerivedIds);
  const usable = kind === 'having' ? leaves.filter((leaf) => isGroupLevelNullRejecting(leaf, groupsSeparate)) : leaves;
  return usable.map((leaf) => ({
    kind,
    label: `${prefix}: ${leafReasonText(leaf)}`,
  }));
}

function findSubsequentInnerJoinReasons(
  joins: JoinEdge[],
  tables: TableRef[],
  joinIndex: number,
  identifiers: string[],
  joinDerivedIds: Set<string>,
  effectiveInnerJoinIds: ReadonlySet<string>,
): EffectiveInnerReason[] {
  const reasons: EffectiveInnerReason[] = [];

  for (let i = joinIndex + 1; i < joins.length; i++) {
    const join = joins[i]!;
    // 後続の外部結合が実質 INNER JOIN なら、その結合条件も行を絞る（`a LEFT JOIN b … LEFT JOIN c ON c.b_id = b.id
    // WHERE c.z > 0` は、c の無い行が除かれ、c と結び付いた b の無い行も残らない）
    const viaEffectiveInner = !isInnerLikeJoin(join);
    if (viaEffectiveInner && !effectiveInnerJoinIds.has(join.id)) continue;
    // ON に nullable 側の列が出てくるだけでは足りない。`ON p.id = o.pid OR p.aid = a.id` や
    // `ON p.id = NVL(o.pid, a.pid)` は未結合行でも成り立つので、WHERE と同じ基準で葉を調べる。
    // WHERE から作った結合（カンマ結合と旧式 (+)）の条件も、結合条件そのものとして調べる
    const root = join.layoutConditionRoot ?? join.conditionRoot;
    const rejects = root
      ? collectNullRejectingLeaves(root, identifiers, join.fromWhereClause ? new Set() : joinDerivedIds).length > 0
      : expressionPropagatesNull(
          exprForText(resolveJoinConditionExpression(join), (join.layoutExprs ?? join.exprs)?.condition, findQualifierReferences),
          identifiers,
        );
    if (!rejects) continue;
    reasons.push({
      kind: 'inner_join',
      label: innerJoinReasonLabel(join, tables),
      joinType: join.type,
      ...(viaEffectiveInner ? { viaEffectiveInner } : {}),
    });
  }

  return reasons;
}

function dedupeReasons(reasons: EffectiveInnerReason[]): EffectiveInnerReason[] {
  const seen = new Set<string>();
  return reasons.filter((reason) => {
    const key = `${reason.kind}:${reason.label}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function reasonsForNullableTable(
  query: ParsedQuery,
  joinIndex: number,
  nullableTable: TableRef,
  joinDerivedIds: Set<string>,
  effectiveInnerJoinIds: ReadonlySet<string>,
  ignoreHavingReasons: boolean,
  groupsSeparate: boolean,
): EffectiveInnerReason[] {
  const identifiers = tableReferenceIdentifiers(nullableTable, query.tables);
  if (identifiers.length === 0) return [];

  const rowReasons = [
    ...findSubsequentInnerJoinReasons(query.joins, query.tables, joinIndex, identifiers, joinDerivedIds, effectiveInnerJoinIds),
    ...collectConditionReasons(query, 'where', identifiers, joinDerivedIds),
  ];
  // 後続の結合か WHERE で未結合の行がもう除かれているなら、残るグループに未結合の行は無いので、HAVING も理由に並べる
  const having = ignoreHavingReasons
    ? []
    : collectConditionReasons(query, 'having', identifiers, joinDerivedIds, groupsSeparate || rowReasons.length > 0);
  return dedupeReasons([...rowReasons, ...having]);
}

export function analyzeEffectiveInnerJoins(
  query: ParsedQuery,
  options?: NormalizeEffectiveInnerOptions,
): EffectiveInnerAnalysis[] {
  const results: EffectiveInnerAnalysis[] = [];
  const joinDerivedIds = joinDerivedConditionIds(query.joins);
  const effectiveInnerJoinIds = new Set<string>();

  // 後ろの結合から順に調べる。ある外部結合が実質 INNER JOIN かどうかは、それより後ろの結合で決まる
  for (let joinIndex = query.joins.length - 1; joinIndex >= 0; joinIndex--) {
    const join = query.joins[joinIndex]!;
    if (!isOuterJoinWithNullableSide(join.type)) continue;

    const sideTables = nullableSideTables(join, query.tables);
    if (sideTables.length === 0) continue;

    const groupsSeparate = groupsSeparateUnmatchedRows(query, join, sideTables);
    const reasons: EffectiveInnerReason[] = [];
    const nullableTableIds: string[] = [];

    for (const nullableTable of sideTables) {
      const tableReasons = reasonsForNullableTable(
        query,
        joinIndex,
        nullableTable,
        joinDerivedIds,
        effectiveInnerJoinIds,
        options?.ignoreHavingReasons ?? false,
        groupsSeparate,
      );
      if (tableReasons.length === 0) continue;
      nullableTableIds.push(nullableTable.id);
      reasons.push(...tableReasons);
    }

    if (reasons.length > 0) {
      effectiveInnerJoinIds.add(join.id);
      results.push({
        joinId: join.id,
        reasons: dedupeReasons(reasons),
        nullableTableIds,
      });
    }
  }

  // 呼び出し元には、結合の順に返す
  return results.reverse();
}

/** FULL JOIN の左右のうち、後続の条件で「相手が無い行」が除かれる側 */
export interface FullJoinNullRejection {
  joinId: string;
  /** 左側（FROM 句で結合先より前の表）の行が無い組み合わせが除かれる */
  leftRejected: boolean;
  /** 結合先の行が無い組み合わせが除かれる */
  rightRejected: boolean;
  /** 左側の根拠 */
  leftReasons: EffectiveInnerReason[];
  /** 結合先の根拠 */
  rightReasons: EffectiveInnerReason[];
}

/**
 * FULL JOIN の左右それぞれについて、WHERE・HAVING・後続の INNER JOIN が、その側の NULL の行を除くかを調べる。
 * `a FULL JOIN b ON … WHERE a.x > 0` は、a の無い（b だけの）行が除かれ、a LEFT JOIN b と同じ行になる。
 * 両側とも除かれれば INNER JOIN と同じ。根拠の基準は LEFT JOIN / RIGHT JOIN の実質 INNER JOIN の判定と同じ
 */
export function analyzeFullJoinNullRejection(query: ParsedQuery): Map<string, FullJoinNullRejection> {
  const result = new Map<string, FullJoinNullRejection>();
  if (!query.joins.some((join) => join.type === 'FULL JOIN')) return result;
  const joinDerivedIds = joinDerivedConditionIds(query.joins);
  const effectiveInnerJoinIds = new Set(analyzeEffectiveInnerJoins(query).map((analysis) => analysis.joinId));
  query.joins.forEach((join, joinIndex) => {
    if (join.type !== 'FULL JOIN') return;
    const targetIdx = tableIndexInFrom(query.tables, join.targetId);
    if (targetIdx < 0) return;
    // FULL JOIN では、片側だけの行がどちらの側にもある。GROUP BY a.id の a.id が NULL のグループには、b だけの行と、
    // a.id が NULL の a だけの行がどちらも入りうるので、HAVING の集約は根拠にしない
    const reasonsOf = (table: TableRef) =>
      reasonsForNullableTable(query, joinIndex, table, joinDerivedIds, effectiveInnerJoinIds, false, false);
    const leftReasons = dedupeReasons(query.tables.slice(0, targetIdx).flatMap(reasonsOf));
    const rightReasons = reasonsOf(query.tables[targetIdx]!);
    result.set(join.id, {
      joinId: join.id,
      leftRejected: leftReasons.length > 0,
      rightRejected: rightReasons.length > 0,
      leftReasons,
      rightReasons,
    });
  });
  return result;
}

/**
 * JOIN 図に出す、結果の行の上で同じになる JOIN の種類。SQL に書いたとおりなら入れない。
 * LEFT JOIN と RIGHT JOIN は実質 INNER JOIN のとき INNER JOIN。FULL JOIN は、WHERE などがどちらの側の NULL の行を除くかで
 * LEFT JOIN・RIGHT JOIN・INNER JOIN になる（analyzeFullJoinNullRejection）。作用説明の「実質 … JOIN」と同じ判定
 */
export function effectiveJoinTypeByJoinId(query: ParsedQuery): Map<string, JoinType> {
  const result = new Map<string, JoinType>();
  for (const joinId of effectiveInnerAnalysisByJoinId(query).keys()) result.set(joinId, 'INNER JOIN');
  for (const [joinId, rejection] of analyzeFullJoinNullRejection(query)) {
    if (rejection.leftRejected && rejection.rightRejected) result.set(joinId, 'INNER JOIN');
    else if (rejection.leftRejected) result.set(joinId, 'LEFT JOIN');
    else if (rejection.rightRejected) result.set(joinId, 'RIGHT JOIN');
  }
  return result;
}

/** 実質の JOIN の種類の短い印（`≈INNER`・`≈LEFT`・`≈RIGHT`） */
export function effectiveJoinTypeMark(type: JoinType): string {
  return `≈${type.replace(/ JOIN$/, '')}`;
}

export function formatEffectiveInnerCausePhrase(reasons: EffectiveInnerReason[]): string {
  const innerReasons = reasons.filter((r) => r.kind === 'inner_join');
  if (innerReasons.length > 0) {
    if (innerReasons.every((r) => r.viaEffectiveInner)) return '後続の実質 INNER JOIN により';
    const types = innerReasons.map((r) => r.joinType ?? 'INNER JOIN');
    const only = types[0];
    if (only && types.every((t) => t === only)) {
      if (only === 'CROSS JOIN') return '後続の CROSS JOIN により';
    }
    return '後続の INNER JOIN により';
  }
  const parts: string[] = [];
  if (reasons.some((r) => r.kind === 'where')) parts.push('WHERE');
  if (reasons.some((r) => r.kind === 'having')) parts.push('HAVING');
  if (parts.length === 0) return '後続条件により';
  if (parts.length === 1) return `${parts[0]!} により`;
  return `${parts.join(' / ')} により`;
}

export function formatEffectiveInnerJoinScopeLine(
  join: JoinEdge,
  preservedLabel: string,
  nullableTable: TableRef,
  reasons: EffectiveInnerReason[],
): string {
  const nullableLabel = tableDisplayLabel(nullableTable);
  const cause = formatEffectiveInnerCausePhrase(reasons);
  return `${preservedLabel} と ${nullableLabel} は実質 INNER JOIN — 結合条件「${joinConditionDisplayText(join.condition)}」を満たす組み合わせのみ残る。SQL 上は ${join.type}（${nullableLabel} が無い行も ${preservedLabel} は残る）だが、${cause} ${nullableLabel} が無い行も除外される`;
}

export function effectiveInnerAnalysisByJoinId(
  query: ParsedQuery,
): Map<string, EffectiveInnerAnalysis> {
  return new Map(analyzeEffectiveInnerJoins(query).map((analysis) => [analysis.joinId, analysis]));
}

export interface NormalizeEffectiveInnerOptions {
  /**
   * HAVING 理由を正規化判定から除外する。
   * 結果セット比較向け: 集約条件（例: COUNT(右表列) >= 0）の過検出で INNER 同等と誤らないため。
   */
  ignoreHavingReasons?: boolean;
}

function analysesForNormalization(
  query: ParsedQuery,
  options?: NormalizeEffectiveInnerOptions,
): EffectiveInnerAnalysis[] {
  // HAVING を除くときは、判定の途中から除く。あとから理由だけを消すと、HAVING で実質 INNER JOIN になった結合を経由して
  // 前の結合を実質 INNER JOIN とした判定（後続の実質 INNER JOIN による）が残る
  return analyzeEffectiveInnerJoins(query, options);
}

/** 実質 INNER JOIN と判定された外部結合を INNER JOIN として比較用に正規化する（CTE・派生・UNION 内も再帰） */
export function normalizeEffectiveInnerJoins(
  query: ParsedQuery,
  options?: NormalizeEffectiveInnerOptions,
): ParsedQuery {
  const effectiveByJoinId = new Map(
    analysesForNormalization(query, options).map((analysis) => [analysis.joinId, analysis]),
  );
  return {
    ...query,
    joins:
      effectiveByJoinId.size === 0
        ? query.joins
        : query.joins.map((join) =>
            effectiveByJoinId.has(join.id) ? { ...join, type: 'INNER JOIN' } : join,
          ),
    tables: query.tables.map((table) =>
      table.derivedQuery
        ? {
            ...table,
            derivedQuery: normalizeEffectiveInnerJoins(table.derivedQuery, options),
          }
        : table,
    ),
    ctes: query.ctes?.map((cte) => ({
      ...cte,
      query: normalizeEffectiveInnerJoins(cte.query, options),
    })),
    unionBranches: query.unionBranches?.map((branch) => ({
      ...branch,
      query: normalizeEffectiveInnerJoins(branch.query, options),
    })),
  };
}

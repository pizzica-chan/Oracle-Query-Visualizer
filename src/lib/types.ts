import type { ExprText } from './expr-text';

export type { ExprRef, ExprText } from './expr-text';

export interface SourceSpan {
  start: number;
  end: number;
}

export interface SqlFragment {
  text: string;
  sourceSpan?: SourceSpan;
  /** text の表の参照の位置（expr-text.ts）。text をあとで書き換えたら、合わなくなるので使わない */
  exprs?: { text?: ExprText };
}

export type JoinType =
  | 'INNER JOIN'
  | 'LEFT JOIN'
  | 'RIGHT JOIN'
  | 'FULL JOIN'
  | 'CROSS JOIN'
  | 'JOIN';

/** オプティマイザヒント `/*+ … *\/` */
export interface OptimizerHint {
  /** `/*+` と `*\/` を除いたヒント本文 */
  text: string;
  sourceSpan?: SourceSpan;
}

/** 階層問い合わせ（CONNECT BY / START WITH） */
export interface HierarchicalQuery {
  startWith?: string;
  connectBy?: string;
  noCycle?: boolean;
  sourceSpan?: SourceSpan;
  startWithSpan?: SourceSpan;
  connectBySpan?: SourceSpan;
}

export interface CteRef {
  name: string;
  /** `WITH c (p, q) AS (…)` の列名リスト。本体の出力列にこの順で名前を付ける */
  columns?: string[];
  /** 自分の再帰のほかに、どこからも読まれていない */
  unused?: boolean;
  query: ParsedQuery;
  sourceSpan?: SourceSpan;
}

export interface TableRef {
  id: string;
  schema?: string;
  table: string;
  alias?: string;
  displayName: string;
  /**
   * WITH で定義した名前を読む表なら、その名前。同じ階層の WITH を読む表は isDerived と derivedQuery も持つ。
   * 内側のサブクエリやほかの CTE から読む表は、isDerived を持たない（nestedCte）
   */
  cteName?: string;
  nestedCte?: boolean;
  /**
   * 結合の右側に書いた結合のまとまり（`a LEFT JOIN (b JOIN c ON …) ON …` の括弧の中）なら、その中の表を指す名前。
   * isDerived と derivedQuery を持つが、派生テーブルと違い、外側の式から `b.x` のように中の表の名前で列を読む（join-group.ts）
   */
  joinGroupNames?: string[];
  /** FROM句の派生テーブル `(SELECT ...) AS t` */
  isDerived?: boolean;
  /** `LATERAL (SELECT …) v`。FROM 句で左にある表の列を参照できるインラインビュー */
  isLateral?: boolean;
  derivedQuery?: ParsedQuery;
  /** 元 SQL 内のテーブル参照位置 */
  sourceSpan?: SourceSpan;
  /** 表の後ろの、読む行を変える指定（`SAMPLE (10)`・`PARTITION (p1)`・`AS OF …`・`@dblink`）。書いた順 */
  modifiers?: TableModifier[];
}

export interface TableModifier {
  kind: 'sample' | 'partition' | 'flashback' | 'dblink';
  /** SQL に書いたとおりの指定（空白は 1 つにまとめる） */
  text: string;
  sourceSpan: SourceSpan;
}

export interface UnionBranch {
  id: string;
  /** 先頭ブランチは undefined */
  operator?: string;
  query: ParsedQuery;
  /** 元 SQL 内のこの SELECT ブランチ全体 */
  sourceSpan?: SourceSpan;
}

export interface JoinEdge {
  id: string;
  type: JoinType;
  sourceId: string;
  targetId: string;
  condition: string;
  conditionParts?: { left: string; operator: string; right: string };
  /** ON 条件の構造化表現（サブクエリ・相関参照を含む） */
  conditionRoot?: ConditionNode;
  /** レイアウト解析用 — エイリアス解決前の ON 条件（表示用 condition とは別） */
  layoutCondition?: string;
  layoutConditionParts?: { left: string; operator: string; right: string };
  layoutConditionRoot?: ConditionNode;
  /** ON 条件の位置 */
  sourceSpan?: SourceSpan;
  /** NATURAL JOIN（同名前列で結合） */
  isNatural?: boolean;
  /** FROM 句のカンマ結合に対し WHERE 句の条件から組み立てた結合 */
  fromWhereClause?: boolean;
  /** 旧式外部結合演算子 `(+)` 由来の外部結合 */
  isOuterJoinOperator?: boolean;
  /** condition と conditionParts の表の参照の位置（expr-text.ts） */
  exprs?: JoinEdgeExprs;
  /** レイアウト解析用 — エイリアス解決前の exprs */
  layoutExprs?: JoinEdgeExprs;
}

export interface JoinEdgeExprs {
  condition?: ExprText;
  left?: ExprText;
  right?: ExprText;
}

export type ConditionNodeType =
  | 'and'
  | 'or'
  | 'not'
  | 'comparison'
  | 'in'
  | 'between'
  | 'like'
  | 'is_null'
  | 'exists'
  | 'subquery'
  | 'function'
  | 'raw';

export interface ConditionNode {
  id: string;
  type: ConditionNodeType;
  label: string;
  operator?: string;
  left?: string;
  right?: string;
  children?: ConditionNode[];
  highlight?: boolean;
  /** 元 SQL 内の条件式位置 */
  sourceSpan?: SourceSpan;
  /** IN / EXISTS / 比較式内のサブクエリ */
  nestedQuery?: ParsedQuery;
  /** 旧式外部結合演算子 `(+)` が付いていた辺（付いた側が「行を補われる側」） */
  outerJoinSide?: 'left' | 'right';
  /** ROWNUM による行数制限条件 */
  isRownum?: boolean;
  /** label・left・right の表の参照の位置（expr-text.ts） */
  exprs?: { label?: ExprText; left?: ExprText; right?: ExprText };
}

export interface SelectColumn {
  expression: string;
  alias?: string;
  sourceSpan?: SourceSpan;
  /** expression の表の参照の位置（expr-text.ts） */
  exprs?: { expression?: ExprText };
}

export interface SetClause {
  column: string;
  table?: string;
  /** 左辺に schema.table.column と書いたときの schema */
  schema?: string;
  value: string;
  label: string;
  /** label・value の表の参照の位置（expr-text.ts） */
  exprs?: { label?: ExprText; value?: ExprText };
}

export interface DeleteTarget {
  name: string;
  label: string;
}

export interface ParsedQuery {
  rawSql: string;
  statementType: 'SELECT' | 'UPDATE' | 'DELETE';
  /** 元 SQL 内のこの SELECT（サブクエリ・UNION ブランチ等）の範囲 */
  sourceSpan?: SourceSpan;
  tables: TableRef[];
  joins: JoinEdge[];
  where?: ConditionNode;
  having?: ConditionNode;
  columns: SelectColumn[];
  setClauses?: SetClause[];
  deleteTargets?: DeleteTarget[];
  groupBy: SqlFragment[];
  orderBy: SqlFragment[];
  /** FETCH FIRST … ROWS ONLY の行数 */
  limit?: string;
  limitSpan?: SourceSpan;
  /** OFFSET … ROWS のスキップ行数 */
  offset?: string;
  offsetSpan?: SourceSpan;
  /** FETCH FIRST n PERCENT ROWS — 件数ではなく割合 */
  rowLimitPercent?: boolean;
  /** FETCH … WITH TIES — 同順位の行も返す */
  rowLimitWithTies?: boolean;
  /** 元 SQL 上の行制限句全体 */
  rowLimitSpan?: SourceSpan;
  distinct: boolean;
  /** オプティマイザヒント */
  hints?: OptimizerHint[];
  /** 元 SQL 上のヒントコメント範囲（先頭のヒント） */
  hintSpan?: SourceSpan;
  /** 行ロックの指定（`FOR UPDATE SKIP LOCKED` など）。文の最上位の SELECT だけが持つ */
  /** WINDOW 句で名前を付けたウィンドウ（`w AS (PARTITION BY c ORDER BY id)`）。列には `OVER w` とだけ出る */
  windows?: SqlFragment[];
  lockingClause?: string;
  lockingClauseSpan?: SourceSpan;
  /** 階層問い合わせ */
  hierarchical?: HierarchicalQuery;
  /** `ORDER SIBLINGS BY` の SIBLINGS の位置。ORDER BY が、階層の順を保って同じ親の行どうしを並べる指定のとき */
  orderSiblingsSpan?: SourceSpan;
  /** UNION / UNION ALL 等の各ブランチ（2本以上のとき） */
  unionBranches?: UnionBranch[];
  /** WITH 句で定義された CTE */
  ctes?: CteRef[];
  /**
   * 式の中に書かれたサブクエリ（SELECT 列・関数の引数・ORDER BY・SET の右辺など）。出現順。
   * 式の表示は `(SELECT 1列 FROM t)` のように要約するので、中身（別名の指す先など）はこちらで見る。
   * 条件木の nestedQuery として持つサブクエリは含めない。
   */
  embeddedSubqueries?: ParsedQuery[];
}

export interface ParseError {
  message: string;
  /** パーサーの元の文（期待していた字句の一覧など）。画面では折りたたんで出す */
  detail?: string;
  /** 構文エラーの開始位置（入力 SQL 上のオフセット） */
  position?: number;
  /** 構文エラーの範囲（入力 SQL 上）。エディタで該当箇所に印を付けるのに使う */
  span?: SourceSpan;
}

export type ParseResult =
  | { success: true; query: ParsedQuery }
  | { success: false; error: ParseError };

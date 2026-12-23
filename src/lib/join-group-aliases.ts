import { buildAliasMap } from './alias-resolver';
import { exprForText, replaceRefs, type ExprText } from './expr-text';
import { expandJoinGroups, joinGroupLabel } from './join-group';
import { displayIdentifier, findQualifierReferences } from './sql-lex';
import type { ConditionNode, JoinEdge, ParsedQuery, SqlFragment, TableRef } from './types';

/** 表を指す名前（小文字）と、置き換えた後の名前 */
type Names = ReadonlyMap<string, string>;

/** 結合のまとまりの中の表を指す名前。alias-resolver.ts は中の表の別名を知らないので、ここで実テーブル名にする */
function joinGroupMemberNames(tables: TableRef[]): Map<string, string> {
  const aliases = buildAliasMap(expandJoinGroups(tables), { keepSelfJoinAliases: true });
  const members = expandJoinGroups(tables.filter((table) => table.joinGroupNames));
  return new Map(
    members.map((table) => {
      const physical = table.schema ? `${displayIdentifier(table.schema)}.${displayIdentifier(table.table)}` : displayIdentifier(table.table);
      return [(table.alias ?? table.table).toLowerCase(), (table.alias && aliases.get(table.alias)) ?? table.alias ?? physical];
    }),
  );
}

function rewriteExpr(text: string, expr: ExprText | undefined, names: Names): ExprText {
  return replaceRefs(exprForText(text, expr, findQualifierReferences), (ref) => {
    // スキーマ名付きの参照（s.b.x）は、別名ではなく表の名前を指す
    const name = ref.schema === undefined ? names.get(ref.name.toLowerCase()) : undefined;
    return name === undefined ? undefined : { text: name, refs: [{ ...ref, name, start: 0, end: name.length }] };
  });
}

function rewriteFragment(fragment: SqlFragment, names: Names): SqlFragment {
  const text = rewriteExpr(fragment.text, fragment.exprs?.text, names);
  return { ...fragment, text: text.text, exprs: { text } };
}

function rewriteCondition(node: ConditionNode, names: Names): ConditionNode {
  const label = rewriteExpr(node.label, node.exprs?.label, names);
  const left = node.left === undefined ? undefined : rewriteExpr(node.left, node.exprs?.left, names);
  const right = node.right === undefined ? undefined : rewriteExpr(node.right, node.exprs?.right, names);
  return {
    ...node,
    label: label.text,
    left: left?.text,
    right: right?.text,
    exprs: { label, ...(left ? { left } : {}), ...(right ? { right } : {}) },
    children: node.children?.map((child) => rewriteCondition(child, names)),
    nestedQuery: node.nestedQuery && rewriteQuery(node.nestedQuery, names),
  };
}

function rewriteJoin(join: JoinEdge, names: Names): JoinEdge {
  const condition = rewriteExpr(join.condition, join.exprs?.condition, names);
  const parts = join.conditionParts;
  const left = parts && rewriteExpr(parts.left, join.exprs?.left, names);
  const right = parts && rewriteExpr(parts.right, join.exprs?.right, names);
  return {
    ...join,
    condition: condition.text,
    exprs: { condition, ...(left ? { left } : {}), ...(right ? { right } : {}) },
    conditionParts: parts && { ...parts, left: left!.text, right: right!.text },
    conditionRoot: join.conditionRoot && rewriteCondition(join.conditionRoot, names),
  };
}

/**
 * 結合のまとまりの中の表の別名（`a LEFT JOIN (b x JOIN c ON …) ON a.i = x.i` の x）を、外側の式でも実テーブル名にする。
 * 「別名を実テーブル名で表示」のときに、alias-resolver.ts の前に使う
 */
export function resolveJoinGroupAliases(query: ParsedQuery): ParsedQuery {
  return rewriteQuery(query, new Map());
}

/** 結合のまとまりの表示名も、中の表の別名を置き換えた名前にそろえる */
function relabelJoinGroup(table: TableRef, names: Names): TableRef {
  const label = joinGroupLabel(table.derivedQuery!, (member) => names.get((member.alias ?? member.table).toLowerCase()) ?? member.displayName);
  return { ...table, table: label, displayName: label };
}

function rewriteQuery(query: ParsedQuery, outer: Names): ParsedQuery {
  // 内側の表が同じ名前なら、外側の表は見えない
  const own = new Set(query.tables.map((table) => (table.alias ?? table.table).toLowerCase()));
  const names = new Map([...[...outer].filter(([name]) => !own.has(name)), ...joinGroupMemberNames(query.tables)]);
  return {
    ...query,
    tables: query.tables.map((table) => {
      if (!table.derivedQuery) return table;
      const inner = { ...table, derivedQuery: rewriteQuery(table.derivedQuery, names) };
      return table.joinGroupNames ? relabelJoinGroup(inner, names) : inner;
    }),
    joins: query.joins.map((join) => rewriteJoin(join, names)),
    where: query.where && rewriteCondition(query.where, names),
    having: query.having && rewriteCondition(query.having, names),
    columns: query.columns.map((column) => {
      const expression = rewriteExpr(column.expression, column.exprs?.expression, names);
      return { ...column, expression: expression.text, exprs: { expression } };
    }),
    setClauses: query.setClauses?.map((set) => {
      const label = rewriteExpr(set.label, set.exprs?.label, names);
      const value = rewriteExpr(set.value, set.exprs?.value, names);
      return { ...set, label: label.text, value: value.text, exprs: { label, value } };
    }),
    groupBy: query.groupBy.map((fragment) => rewriteFragment(fragment, names)),
    orderBy: query.orderBy.map((fragment) => rewriteFragment(fragment, names)),
    windows: query.windows?.map((fragment) => rewriteFragment(fragment, names)),
    // 集合演算のブランチは内側ではなく隣にあるので、この問い合わせの名前を渡さない
    unionBranches: query.unionBranches?.map((branch) => ({ ...branch, query: rewriteQuery(branch.query, outer) })),
    ctes: query.ctes?.map((cte) => ({ ...cte, query: rewriteQuery(cte.query, outer) })),
    embeddedSubqueries: query.embeddedSubqueries?.map((sub) => rewriteQuery(sub, names)),
  };
}

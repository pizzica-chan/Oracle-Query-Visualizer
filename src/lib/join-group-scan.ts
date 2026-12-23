import { maskLiteralsAndComments, maskNonCode, readBalancedParenEnd } from './sql-lex';
import type { SourceSpan } from './types';

/**
 * FROM 句の、結合のまとまり。括弧で囲んだもの（`a LEFT JOIN (b JOIN c ON …) ON …`）と、
 * 括弧を書かずに ON を続けたもの（`a LEFT JOIN b JOIN c ON … ON …` の `b JOIN c ON …`）がある
 */
export interface JoinGroup {
  /** 開き括弧。括弧の無い形は、中身の始まりの長さ 0 の範囲 */
  open: SourceSpan;
  /** 閉じ括弧。括弧の無い形は、中身の終わりの長さ 0 の範囲 */
  close: SourceSpan;
  /** 結合の左端か、表が 1 つだけで、括弧が無くても同じ意味になる */
  redundant: boolean;
}

/** 結合の始まり。NATURAL は、後ろに条件を書かない */
const JOIN_START_RE =
  /(?:(NATURAL)\s+)?(?:(?:INNER|CROSS|(?:LEFT|RIGHT|FULL)(?:\s+OUTER)?)\s+)?JOIN\b|(?:CROSS|OUTER)\s+APPLY\b/iy;
const CONDITION_START_RE = /(?:ON|USING)\b/iy;
/** 表の並びの後ろに続く句 */
const CLAUSE_START_RE =
  /(?:WHERE|GROUP|HAVING|ORDER|CONNECT|START|UNION|MINUS|INTERSECT|EXCEPT|FETCH|OFFSET|FOR|WINDOW|MODEL|QUALIFY|SET|RETURNING)\b/iy;
const QUERY_START_RE = /\(\s*(?:SELECT|WITH)\b/iy;
/** 括弧で囲んだ問い合わせの後ろに、まだ同じ問い合わせが続く書き方。別名や JOIN が続けば、括弧の中は表の並び */
const QUERY_TAIL_RE = /(?:\)|UNION|MINUS|INTERSECT|EXCEPT|ORDER|OFFSET|FETCH)/iy;
const WORD_CHAR_RE = /[\p{L}\p{N}_$#]/u;

function matchAt(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(text);
}

class JoinGroupScanner {
  readonly groups: JoinGroup[] = [];

  constructor(private readonly masked: string) {}

  /** FROM の後ろの表の並びを読む。表の並びとして読めない所で止まる */
  scanList(start: number): void {
    let at = start;
    for (;;) {
      const found = this.groups.length;
      const end = this.tableReference(at);
      if (end === null) {
        this.groups.length = found;
        return;
      }
      at = this.skipBlank(end.at);
      if (this.masked[at] !== ',') return;
      at += 1;
    }
  }

  private skipBlank(at: number): number {
    while (at < this.masked.length && /\s/.test(this.masked[at]!)) at += 1;
    return at;
  }

  /** 結合。ON と USING は、まだ条件の無い、いちばん近い結合に付く */
  private tableReference(start: number): { at: number; joins: number } | null {
    /** 条件を待っている結合。start は右側の表の始まり、joins はその結合までの数 */
    const pending: { start: number; joins: number }[] = [];
    let joins = 0;
    let at = this.operand(start, true);
    while (at !== null) {
      at = this.skipBlank(at);
      const condition = matchAt(CONDITION_START_RE, this.masked, at);
      if (condition) {
        const join = pending.pop();
        if (!join) return null;
        // 右側の表の後ろに別の結合があって、その条件のほうを先に書いている。右側は、その結合の結果になる
        if (joins > join.joins) {
          this.groups.push({ open: { start: join.start, end: join.start }, close: { start: at, end: at }, redundant: false });
        }
        at = this.skipOperandText(at + condition[0].length);
        continue;
      }
      const join = matchAt(JOIN_START_RE, this.masked, at);
      if (!join) return { at, joins };
      joins += 1;
      const right = this.skipBlank(at + join[0].length);
      if (!/^(?:NATURAL|CROSS|OUTER)\b/i.test(join[0])) pending.push({ start: right, joins });
      at = this.operand(right, false);
    }
    return null;
  }

  /** 結合の片側。表か派生テーブルなら別名まで、まとまりなら閉じ括弧までを読む */
  private operand(start: number, leftmost: boolean): number | null {
    const open = this.skipBlank(start);
    if (this.masked[open] !== '(' || this.startsQuery(open)) return this.skipOperandText(open);
    const close = readBalancedParenEnd(this.masked, open);
    if (close === null) return null;
    const inner = this.tableReference(open + 1);
    // 中身を表の結合として最後まで読めなければ、書き換えない
    if (!inner || this.skipBlank(inner.at) !== close - 1) return null;
    this.groups.push({
      open: { start: open, end: open + 1 },
      close: { start: close - 1, end: close },
      redundant: leftmost || inner.joins === 0,
    });
    return close;
  }

  /** `(SELECT …)` か、それを括弧で囲んだもの。`((SELECT …) d JOIN b …)` は表の結合なので、問い合わせではない */
  private startsQuery(open: number): boolean {
    if (matchAt(QUERY_START_RE, this.masked, open)) return true;
    const inner = this.skipBlank(open + 1);
    if (this.masked[inner] !== '(' || !this.startsQuery(inner)) return false;
    const end = readBalancedParenEnd(this.masked, inner);
    return end !== null && matchAt(QUERY_TAIL_RE, this.masked, this.skipBlank(end)) !== null;
  }

  /** 表の名前と別名、または結合の条件を読み飛ばす。次の結合・条件・句の手前で止まる */
  private skipOperandText(start: number): number | null {
    for (let at = start; at < this.masked.length; ) {
      const ch = this.masked[at]!;
      if (ch === ',' || ch === ')' || ch === ';') return at;
      if (ch === '(') {
        const end = readBalancedParenEnd(this.masked, at);
        if (end === null) return null;
        at = end;
        continue;
      }
      if (!WORD_CHAR_RE.test(ch)) {
        at += 1;
        continue;
      }
      if (
        this.masked[at - 1] !== '.' &&
        [JOIN_START_RE, CONDITION_START_RE, CLAUSE_START_RE].some((pattern) => matchAt(pattern, this.masked, at))
      ) {
        return at;
      }
      while (at < this.masked.length && WORD_CHAR_RE.test(this.masked[at]!)) at += 1;
    }
    return this.masked.length;
  }
}

/** 文字列とコメントは空白に、引用識別子は「_」の並びにする。中の語や括弧を読まず、名前があることは分かるようにするため */
function maskForJoins(sql: string): string {
  const code = maskNonCode(sql);
  const named = maskLiteralsAndComments(sql);
  let masked = '';
  for (let i = 0; i < sql.length; i++) masked += code[i] === ' ' && named[i] !== ' ' && !/\s/.test(named[i]!) ? '_' : code[i];
  return masked;
}

/**
 * SQL の中の、結合のまとまり。
 * 結合を含まない `FROM (a)` と、`EXTRACT(YEAR FROM (a))` のような式の中の FROM の括弧は、含めない
 */
export function findJoinGroups(sql: string): JoinGroup[] {
  const masked = maskForJoins(sql);
  const scanner = new JoinGroupScanner(masked);
  for (const from of masked.matchAll(/(?<![\p{L}\p{N}_$#.])FROM\b/giu)) {
    const found = scanner.groups.length;
    scanner.scanList(from.index + from[0].length);
    const added = scanner.groups.slice(found);
    if (added.every((group) => group.redundant) && !containsJoin(masked, added)) scanner.groups.length = found;
  }
  return scanner.groups;
}

function containsJoin(masked: string, groups: readonly JoinGroup[]): boolean {
  return groups.some(({ open, close }) => /\b(?:JOIN|APPLY)\b/i.test(masked.slice(open.end, close.start)));
}

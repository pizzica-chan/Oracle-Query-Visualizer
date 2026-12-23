/**
 * SQL パーサー（MySQL ビルド）が読めない Oracle の書き方のうち、式の中に語の入るもの（`CAST(a AS VARCHAR2(10 CHAR))`・
 * `JSON_OBJECT('k' VALUE v)`・`LAG(a) IGNORE NULLS`・`a AT TIME ZONE 'UTC'` など）と、値の書き方（`.5`・`1.5d`・`:1`）を探す。
 * 前処理が仮の名前の関数の呼び出し（`QV_FORM_0_(a)`）に置き換え、parser.ts が表示のときに元の書き方へ戻す。
 * 中の式は関数の引数として残すので、表の参照も位置も失わない
 */

import {
  isLineCommentStart,
  readBlockCommentEnd,
  readLineCommentEnd,
  readQQuoteEnd,
  readQuotedIdentifierEnd,
  readStringLiteralEnd,
} from './sql-lex';

interface Token {
  kind: 'word' | 'quoted' | 'string' | 'number' | 'bind' | 'punct';
  start: number;
  end: number;
  /** 書いた文字列。word は大文字にする */
  text: string;
}

/** 置き換える書き方。operands は中に残す式の範囲で、書いた順 */
export interface KeywordForm {
  start: number;
  end: number;
  operands: Array<{ start: number; end: number }>;
}

const WORD_RE = /[\p{L}_][\p{L}\p{N}\p{M}_$#]*/uy;
/** 数。`1.5f`・`1.5d` は BINARY_FLOAT・BINARY_DOUBLE の値（SQL Language Reference「Numeric Literals」） */
const NUMBER_RE = /(?:\d+(?:\.(?!\.)\d*)?|\.\d+)(?:[eE][+-]?\d+)?[fFdD]?(?![\p{L}\p{N}_$#])/uy;
/** バインド変数（`:b`・`:1`）と、SQL*Plus の置換変数（`&x`・`&&x.`） */
const BIND_RE = /:(?:\d+|[\p{L}][\p{L}\p{N}_$#]*)|&&?[\p{L}\p{N}][\p{L}\p{N}_$#]*\.?/uy;
const PUNCT_RE = /=>|\|\||<=|>=|<>|!=|\^=|[^]/y;

export function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  const at = (re: RegExp, pos: number): string | null => {
    re.lastIndex = pos;
    return re.exec(sql)?.[0] ?? null;
  };
  for (let pos = 0; pos < sql.length; ) {
    const ch = sql[pos]!;
    if (/\s/.test(ch)) {
      pos += 1;
      continue;
    }
    if (isLineCommentStart(sql, pos)) {
      pos = readLineCommentEnd(sql, pos);
      continue;
    }
    if (ch === '/' && sql[pos + 1] === '*') {
      pos = readBlockCommentEnd(sql, pos);
      continue;
    }
    const push = (kind: Token['kind'], end: number) => {
      const text = sql.slice(pos, end);
      tokens.push({ kind, start: pos, end, text: kind === 'word' ? text.toUpperCase() : text });
      pos = end;
    };
    if (ch === "'") push('string', readStringLiteralEnd(sql, pos));
    else if (/[nN]/.test(ch) && sql[pos + 1] === "'") push('string', readStringLiteralEnd(sql, pos + 1));
    else if (/[nNqQ]/.test(ch) && /^[nN]?[qQ]'/.test(sql.slice(pos, pos + 3))) push('string', readQQuoteEnd(sql, pos) ?? sql.length);
    else if (ch === '"') push('quoted', readQuotedIdentifierEnd(sql, pos));
    else {
      const previous = tokens[tokens.length - 1];
      const followsDot = previous?.text === '.' && previous.end === pos;
      const number = /[\d.]/.test(ch) && !followsDot ? at(NUMBER_RE, pos) : null;
      // `JSON_OBJECT('k':v)` の「:」は、値の後ろにあるのでバインド変数ではない
      const bind = (ch === ':' && !endsOperand(previous)) || ch === '&' ? at(BIND_RE, pos) : null;
      const word = at(WORD_RE, pos);
      if (number) push('number', pos + number.length);
      else if (bind) push('bind', pos + bind.length);
      else if (word) push('word', pos + word.length);
      else push('punct', pos + at(PUNCT_RE, pos)!.length);
    }
  }
  return tokens;
}

/** 値の終わりになる字句か */
function endsOperand(token: Token | undefined): boolean {
  if (!token) return false;
  if (token.kind === 'punct') return token.text === ')';
  return token.kind !== 'word' || !OPERATOR_WORDS.has(token.text);
}

/** 後ろに値の続く語。ここに無い語は、列や関数の名前として扱う */
const OPERATOR_WORDS = new Set([
  'SELECT', 'DISTINCT', 'UNIQUE', 'ALL', 'ANY', 'SOME', 'FROM', 'WHERE', 'AND', 'OR', 'NOT', 'IN', 'LIKE', 'BETWEEN', 'ON', 'HAVING', 'BY',
  'CASE', 'WHEN', 'THEN', 'ELSE', 'SET', 'VALUE', 'DEFAULT', 'PRIOR', 'CONNECT_BY_ROOT', 'ESCAPE', 'OFFSET', 'FIRST', 'NEXT', 'USING', 'IS',
]);

/** 仮の関数に置き換えなくても読める CAST の型 */
const READABLE_CAST_TYPE_RE =
  /^(?:N?VARCHAR2|VARCHAR|CHAR|NCHAR|RAW|FLOAT|TIMESTAMP)\(\d+\)$|^(?:NUMBER|DECIMAL)(?:\(\d+(?:,-?\d+)?\))?$|^(?:TIMESTAMP|DATE|FLOAT|BINARY_DOUBLE|BINARY_FLOAT|CLOB|INTEGER|CHAR|VARCHAR2|VARCHAR)$/;

const NULL_TREATMENT_FUNCTIONS = new Set(['FIRST_VALUE', 'LAST_VALUE', 'NTH_VALUE', 'LAG', 'LEAD']);
const ORDERED_AGGREGATES = new Set(['XMLAGG', 'COLLECT', 'JSON_ARRAYAGG']);
/** 式の後ろに AS を書く関数。型か、XML の要素の名前が続く */
const AS_FUNCTIONS = new Set(['VALIDATE_CONVERSION', 'TREAT', 'XMLCAST', 'XMLFOREST', 'XMLATTRIBUTES', 'XMLCOLATTVAL', 'XMLSERIALIZE', 'XMLELEMENT']);
/** AS より後ろの引数も型の書式として書いたまま残す関数 */
const AS_TYPE_FUNCTIONS = new Set(['CAST', 'VALIDATE_CONVERSION', 'TREAT', 'XMLCAST', 'XMLSERIALIZE']);
const JSON_KEY_VALUE_FUNCTIONS = new Set(['JSON_OBJECT', 'JSON_OBJECTAGG']);
/** 2 つ目の引数がパスで、その後ろの PASSING などを書いたまま残す関数 */
const JSON_PATH_FUNCTIONS = new Set(['JSON_VALUE', 'JSON_QUERY', 'JSON_EXISTS']);
const JSON_TAIL_WORDS = new Set(['FORMAT', 'RETURNING', 'STRICT', 'PRETTY', 'ASCII', 'PASSING', 'WITH', 'WITHOUT', 'OMIT', 'KEEP', 'ALLOW', 'DISALLOW', 'TYPE']);
const JSON_RESPONSE_WORDS = new Set(['NULL', 'ABSENT', 'ERROR', 'EMPTY', 'TRUE', 'FALSE']);
const DATETIME_LITERAL_WORDS = new Set(['DATE', 'TIMESTAMP']);
const INTERVAL_UNITS = new Set(['YEAR', 'MONTH', 'DAY', 'HOUR', 'MINUTE', 'SECOND']);

/** 字句の番号の範囲。end は含まない */
interface Range {
  start: number;
  end: number;
}

interface TokenForm extends Range {
  operands: Range[];
}

class FormFinder {
  private readonly closeOf = new Map<number, number>();
  private readonly openOf = new Map<number, number>();
  private readonly forms: TokenForm[] = [];
  /** 書いたまま残すので、中を調べない字句 */
  private readonly literal = new Set<number>();

  constructor(private readonly tokens: Token[]) {
    const opens: number[] = [];
    tokens.forEach(({ kind, text }, i) => {
      if (kind !== 'punct') return;
      if (text === '(') opens.push(i);
      else if (text === ')') {
        const open = opens.pop();
        if (open === undefined) return;
        this.closeOf.set(open, i);
        this.openOf.set(i, open);
      }
    });
  }

  find(): TokenForm[] {
    for (let i = 0; i < this.tokens.length; i += 1) {
      if (this.literal.has(i)) continue;
      const form = this.formAt(i);
      if (form) this.add(form);
      const suffix = this.suffixAt(i);
      if (suffix) this.add(suffix);
    }
    return this.forms;
  }

  private add(form: TokenForm): void {
    this.forms.push(form);
    let pos = form.start;
    for (const operand of [...form.operands, { start: form.end, end: form.end }]) {
      for (; pos < operand.start; pos += 1) this.literal.add(pos);
      pos = operand.end;
    }
  }

  private isWord(i: number, ...words: string[]): boolean {
    const token = this.tokens[i];
    return token?.kind === 'word' && words.includes(token.text);
  }

  private isPunct(i: number, text: string): boolean {
    const token = this.tokens[i];
    return token?.kind === 'punct' && token.text === text;
  }

  /** i から end の手前までの、括弧と CASE … END の外にある字句の番号 */
  private *topLevel(start: number, end: number): Generator<number> {
    let caseDepth = 0;
    for (let i = start; i < end; i += 1) {
      if (this.isWord(i, 'CASE')) caseDepth += 1;
      if (caseDepth === 0) yield i;
      if (this.isWord(i, 'END') && caseDepth > 0) caseDepth -= 1;
      i = this.closeOf.get(i) ?? i;
    }
  }

  private findTop(start: number, end: number, match: (i: number) => boolean): number | null {
    for (const i of this.topLevel(start, end)) if (match(i)) return i;
    return null;
  }

  private formAt(i: number): TokenForm | null {
    const token = this.tokens[i]!;
    if (token.kind === 'number') return this.numberForm(i);
    if (token.kind === 'bind') return /^:[\p{L}]/u.test(token.text) ? null : { start: i, end: i + 1, operands: [] };
    if (token.kind !== 'word' && token.kind !== 'quoted') return null;
    if (this.isPunct(i + 1, '(') && !this.isPunct(i - 1, '.')) return this.isWord(i, 'CASE') ? this.caseOperandForm(i) : this.callForm(i, i);
    if (this.isPunct(i + 1, '.')) {
      let last = i;
      while (this.isPunct(last + 1, '.') && this.tokens[last + 2]) last += 2;
      return !this.isPunct(i - 1, '.') && this.isPunct(last + 1, '(') ? this.callForm(i, last) : null;
    }
    return this.isWord(i, 'INTERVAL') ? this.intervalForm(i) : null;
  }

  private numberForm(i: number): TokenForm | null {
    const { text } = this.tokens[i]!;
    const digits = text.replace(/[eE].*$/, '').replace(/^[0.]+|\./g, '');
    const form = { start: i, end: i + 1, operands: [] };
    // パーサーは JavaScript の数にするので、桁の多い小数と負の整数は後ろの桁が変わる
    if (/^\d+$/.test(text)) return digits.length > 15 && this.isPunct(i - 1, '-') ? form : null;
    return /^\d+\.\d+(?:[eE][+-]?\d+)?$/.test(text) && digits.length <= 15 ? null : form;
  }

  /** CASE (a + 1) WHEN … の、CASE の直後の括弧。パーサーが読めない */
  private caseOperandForm(i: number): TokenForm | null {
    const when = this.findTop(i + 1, this.tokens.length, (k) => this.isWord(k, 'WHEN'));
    return when === null ? null : { start: i + 1, end: when, operands: [{ start: i + 1, end: when }] };
  }

  /** INTERVAL '1-2' YEAR TO MONTH・INTERVAL '1' DAY(3)。単位が 1 つで桁数の無い形は読める */
  private intervalForm(i: number): TokenForm | null {
    if (this.tokens[i + 1]?.kind !== 'string') return null;
    const end = this.intervalUnitsEnd(i + 2);
    return end !== null && end - i > 3 ? { start: i, end, operands: [] } : null;
  }

  /** 単位（DAY(3) TO SECOND(2)）の終わり */
  private intervalUnitsEnd(start: number): number | null {
    const unitEnd = (i: number): number | null => {
      const token = this.tokens[i];
      if (token?.kind !== 'word' || !INTERVAL_UNITS.has(token.text)) return null;
      return (this.closeOf.get(i + 1) ?? i) + 1;
    };
    const first = unitEnd(start);
    if (first === null || !this.isWord(first, 'TO')) return first;
    return unitEnd(first + 1) ?? first;
  }

  /** 式の後ろに書く AT TIME ZONE・AT LOCAL、日時の差に付ける (a - b) DAY TO SECOND、関数の結果のメソッド XMLAGG(…).getClobVal() */
  private suffixAt(i: number): TokenForm | null {
    if (this.isPunct(i, '.') && this.isPunct(i - 1, ')')) {
      if (!/^(?:word|quoted)$/.test(this.tokens[i + 1]?.kind ?? '')) return null;
      const close = this.closeOf.get(i + 2);
      return this.suffixForm(i, (close ?? i + 1) + 1, close === undefined ? [] : this.argumentsIn(i + 2, close));
    }
    if (this.isWord(i, 'AT') && this.isWord(i + 1, 'LOCAL')) return this.suffixForm(i, i + 2, []);
    if (this.isWord(i, 'AT') && this.isWord(i + 1, 'TIME') && this.isWord(i + 2, 'ZONE')) {
      const end = this.primaryEnd(i + 3);
      return end === null ? null : this.suffixForm(i, end, [{ start: i + 3, end }]);
    }
    if (this.isPunct(i - 1, ')') && this.isWord(i, 'DAY', 'YEAR')) {
      const end = this.intervalUnitsEnd(i);
      return end !== null && this.isWord(end - 1, 'SECOND', 'MONTH') ? this.suffixForm(i, end, []) : null;
    }
    return null;
  }

  private suffixForm(suffix: number, end: number, operands: Range[]): TokenForm | null {
    const start = this.primaryStart(suffix - 1);
    return start === null ? null : { start, end, operands: [{ start, end: suffix }, ...operands] };
  }

  /** last で終わる値（列・関数の呼び出し・括弧・リテラル）の始まり */
  private primaryStart(last: number): number | null {
    const token = this.tokens[last];
    if (!token || this.literal.has(last)) return this.forms.find((form) => form.end === last + 1)?.start ?? null;
    let i = last;
    if (token.kind === 'punct') {
      const open = this.openOf.get(last);
      if (open === undefined) return null;
      i = open;
      const before = this.tokens[open - 1];
      const isCall = before?.kind === 'quoted' || (before?.kind === 'word' && !OPERATOR_WORDS.has(before.text));
      if (!isCall) return i;
      i -= 1;
    } else if (token.kind === 'string') {
      const word = this.tokens[last - 1];
      return word?.kind === 'word' && DATETIME_LITERAL_WORDS.has(word.text) ? last - 1 : last;
    }
    while (this.isPunct(i - 1, '.') && this.tokens[i - 2]) i -= 2;
    return i;
  }

  /** start から始まる値の終わり */
  private primaryEnd(start: number): number | null {
    const token = this.tokens[start];
    if (!token) return null;
    if (token.kind === 'punct') return token.text === '(' ? (this.closeOf.get(start) ?? start) + 1 : null;
    let i = start;
    while (this.isPunct(i + 1, '.') && this.tokens[i + 2]) i += 2;
    return (this.closeOf.get(i + 1) ?? i) + 1;
  }

  /** start から名前の始まる呼び出し。name は「(」の前の字句の番号（`pkg.f(…)` の f） */
  private callForm(start: number, name: number): TokenForm | null {
    const open = name + 1;
    const close = this.closeOf.get(open);
    if (close === undefined) return null;
    const args = this.argumentsIn(open, close);
    const fn = start === name ? this.tokens[name]!.text : '';
    const own = this.callOperands(fn, args);
    const end = NULL_TREATMENT_FUNCTIONS.has(fn) ? this.nullTreatmentEnd(close + 1) : close + 1;
    if (!own && end === close + 1) return null;
    return { start, end, operands: own ?? args };
  }

  /** 括弧の中の、「,」で区切った引数 */
  private argumentsIn(open: number, close: number): Range[] {
    const args: Range[] = [];
    let from = open + 1;
    for (const i of this.topLevel(open + 1, close)) {
      if (!this.isPunct(i, ',')) continue;
      args.push({ start: from, end: i });
      from = i + 1;
    }
    if (close > from) args.push({ start: from, end: close });
    return args;
  }

  /** `FROM LAST IGNORE NULLS` の終わり。無ければ start */
  private nullTreatmentEnd(start: number): number {
    let end = start;
    if (this.isWord(end, 'FROM') && this.isWord(end + 1, 'FIRST', 'LAST')) end += 2;
    if (this.isWord(end, 'IGNORE', 'RESPECT') && this.isWord(end + 1, 'NULLS')) end += 2;
    return end > start && this.isWord(end, 'OVER') ? end : start;
  }

  /** 引数に語の入る呼び出しの、中に残す式。そのままで読める呼び出しは null */
  private callOperands(fn: string, args: Range[]): Range[] | null {
    const operands: Range[] = [];
    let found = false;
    const keep = (start: number, end: number) => {
      if (end > start) operands.push({ start, end });
    };
    /** arg の中で語を見つけたら、その手前までを残す */
    const cutAt = (arg: Range, at: number | null, start = arg.start) => {
      if (at !== null || start !== arg.start) found = true;
      keep(start, at ?? arg.end);
    };
    const wordIn = (arg: Range, ...words: string[]) => this.findTop(arg.start + 1, arg.end, (i) => this.isWord(i, ...words));

    if (AS_TYPE_FUNCTIONS.has(fn)) {
      const first = args[0];
      const as = first ? wordIn(first, 'AS') : null;
      if (!first || as === null) return null;
      if (fn === 'CAST' && args.length === 1 && READABLE_CAST_TYPE_RE.test(this.joined(as + 1, first.end))) return null;
      return [{ start: this.isWord(first.start, 'CONTENT', 'DOCUMENT') ? first.start + 1 : first.start, end: as }];
    }
    let inOrderBy = false;
    args.forEach((arg, index) => {
      const token = this.tokens[arg.start]!;
      if (this.isPunct(arg.start + 1, '=>')) return cutAt(arg, null, arg.start + 2);
      if (fn === 'EXTRACT' && token.text.startsWith('TIMEZONE_') && this.isWord(arg.start + 1, 'FROM')) return cutAt(arg, null, arg.start + 2);
      if (fn === 'XMLELEMENT' && index === 0) {
        found = true;
        return undefined;
      }
      if (AS_FUNCTIONS.has(fn)) return cutAt(arg, wordIn(arg, 'AS'));
      if (fn === 'CHR' || fn === 'TRANSLATE') return cutAt(arg, wordIn(arg, 'USING'));
      if (fn.startsWith('TO_') && index === 0) {
        return cutAt(arg, this.isWord(arg.end - 1, 'ERROR') && this.isWord(arg.end - 2, 'CONVERSION') ? wordIn(arg, 'DEFAULT') : null);
      }
      if (NULL_TREATMENT_FUNCTIONS.has(fn)) {
        return cutAt(arg, this.isWord(arg.end - 1, 'NULLS') && this.isWord(arg.end - 2, 'IGNORE', 'RESPECT') ? arg.end - 2 : null);
      }
      if (fn === 'LISTAGG') {
        const start = index === 0 && this.isWord(arg.start, 'ALL', 'DISTINCT', 'UNIQUE') ? arg.start + 1 : arg.start;
        const overflow = this.findTop(arg.start + 1, arg.end, (i) => this.isWord(i, 'ON') && this.isWord(i + 1, 'OVERFLOW'));
        return cutAt(arg, overflow, start);
      }
      if (JSON_PATH_FUNCTIONS.has(fn) && index > 1) {
        found = true;
        return undefined;
      }
      const tail = fn.startsWith('JSON_') ? this.jsonTail(arg) : null;
      if (ORDERED_AGGREGATES.has(fn)) {
        const start = index === 0 && this.isWord(arg.start, 'DISTINCT', 'UNIQUE') ? arg.start + 1 : arg.start;
        const order = this.findTop(arg.start + 1, arg.end, (i) => this.isWord(i, 'ORDER') && this.isWord(i + 1, 'BY'));
        if (order === null && !inOrderBy) return cutAt(arg, tail, start);
        inOrderBy = true;
        found = true;
        if (order !== null) keep(start, this.jsonTail({ start: arg.start, end: order }) ?? order);
        const item = order === null ? arg.start : order + 2;
        keep(item, this.findTop(item, tail ?? arg.end, (i) => this.isWord(i, 'ASC', 'DESC', 'NULLS')) ?? tail ?? arg.end);
        return undefined;
      }
      if (JSON_KEY_VALUE_FUNCTIONS.has(fn)) {
        const start = this.isWord(arg.start, 'KEY') && arg.end - arg.start > 1 && this.tokens[arg.start + 1]!.kind !== 'punct' ? arg.start + 1 : arg.start;
        const separator = this.findTop(start + 1, tail ?? arg.end, (i) => this.isWord(i, 'VALUE', 'IS') || this.isPunct(i, ':'));
        if (separator === null) return cutAt(arg, tail, start);
        found = true;
        keep(start, separator);
        keep(separator + 1, tail ?? arg.end);
        return undefined;
      }
      return cutAt(arg, tail);
    });
    return found ? operands : null;
  }

  /** JSON の関数の引数の後ろの、書いたまま残す語（RETURNING・NULL ON NULL・FORMAT JSON など）の始まり */
  private jsonTail(arg: Range): number | null {
    return this.findTop(arg.start + 1, arg.end, (i) => {
      const token = this.tokens[i]!;
      if (token.kind !== 'word') return false;
      if (JSON_TAIL_WORDS.has(token.text) || token.text === 'DEFAULT') return true;
      if (!JSON_RESPONSE_WORDS.has(token.text)) return false;
      return this.isWord(i + 1, 'ON') || (this.isWord(i + 1, 'ARRAY', 'OBJECT') && this.isWord(i + 2, 'ON'));
    });
  }

  private joined(start: number, end: number): string {
    return this.tokens.slice(start, end).map((token) => token.text).join('');
  }
}

export function findKeywordForms(sql: string): KeywordForm[] {
  const tokens = tokenize(sql);
  const span = ({ start, end }: Range) => ({ start: tokens[start]!.start, end: tokens[end - 1]!.end });
  return new FormFinder(tokens).find().map((form) => ({ ...span(form), operands: form.operands.map(span) }));
}

/** 式の間に書いた語を、1 つの空白で区切って大文字にする（「.」でつないだ名前は書いたまま）。後ろか前に式が続くなら、その間の空白も付ける */
export function formatKeywordText(text: string, hasBefore: boolean, hasAfter: boolean): string {
  const tokens = tokenize(text);
  if (tokens.length === 0) return '';
  let written = '';
  let depth = 0;
  tokens.forEach(({ text: upper, start, end }, i) => {
    const token = tokens[i - 1]?.text === '.' || tokens[i + 1]?.text === '.' ? text.slice(start, end) : upper;
    const attached =
      written === '' ? !hasBefore || /^[,).]$/.test(token) : /[(.-]$/.test(written) || (depth > 0 && written.endsWith(',')) || /^[(),.]$/.test(token);
    written += (attached ? '' : ' ') + token;
    if (token === '(') depth += 1;
    if (token === ')') depth -= 1;
  });
  return hasAfter && !/[(.]$/.test(written) ? `${written} ` : written;
}

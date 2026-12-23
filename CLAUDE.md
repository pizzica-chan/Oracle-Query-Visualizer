# Oracle Query Visualizer

Oracle Database の SELECT / UPDATE / DELETE をブラウザ内で解析し、JOIN・条件・クエリの作用を可視化する Web UI。
React 19 + TypeScript + Vite。サーバーを持たない完全クライアント完結型。

## プロジェクト固有ルール（最優先）

Cursor と共通の恒久ルール。**全文は以下が正**（要点だけ下に再掲するが、判断に迷ったら必ず本文を読む）:

@.cursor/rules/offline-only.mdc
@.cursor/rules/dist-on-push.mdc

- **実行時の外部通信は禁止** — `fetch` / CDN / 外部フォント / Analytics SDK を入れない。SQL やユーザー入力を外部へ送らない。`npm install` や `npm run build` でのネットワーク利用は問題ない（禁止なのは配布物の実行時）。
- **push 前に `dist/` を同期** — `npm run ensure-dist` を通し、ソースと一緒に `dist/` もコミットする。

## コマンド

```bash
npm run dev                  # 開発サーバー (http://localhost:5173)
npm test                     # ユニットテスト一式（vitest）
npm run build                # tsc -b && vite build（オフライン配布向け）
npm run test:dist            # ビルド + オフライン監査 + JOIN 図描画テスト
npm run check:browser        # ビルド + ヘッドレス Chrome で dist/ を操作（Tab・IME・クリップボード・hashchange など happy-dom で見られない動き）
npm run check:oracle         # Docker の Oracle Database 23ai Free で、テストで「Oracle で書ける」とした SQL を実行する（Docker が必要）
npm run ensure-dist          # push 前: 共有するファイルの比較 + 再ビルド + 検証 + dist 同期チェック
npm run check:shared         # もう片方の版と共有するファイル（shared-files.txt）が同じかを比べる
npm run sync:shared          # 共有するファイルを、このリポジトリからもう片方の版へ写す
```

型チェック単体は `npx tsc -b`。ESLint は**未導入**なので、ソース中の `eslint-disable` コメントは実際には効いていない（意図の記録として残っている）。

## 構成

```
src/lib/        解析のロジック（UI 非依存。テストはここに集中している）
src/components/ 表示（React Flow による JOIN 図、各タブ）
src/hooks/      React Flow の state 同期、配色の購読、エディタのカーソル位置と表示の連動
src/lib/fixtures/ 全テストが共有する SQL ケース集と不変条件アサーション
```

解析パイプライン:

```
入力 SQL
  → sql-preprocess: Oracle 固有構文を取り除き／書き換え、
                    取り除いた句（(+), CONNECT BY, 行制限句, ヒント等）を位置付きで記録し、
                    同時に processedToOriginal（位置対応表）を作る
  → node-sql-parser（MySQL ビルド）で AST 化
  → parser.ts で ParsedQuery へ変換（記録した Oracle 構文を各 SELECT へ割り当てる）
  → remapParsedQuerySpans で全 sourceSpan を元 SQL の座標へ戻し、
    shiftParsedQuerySpans で先頭の空白の分ずらし、trimParsedQuerySpanEnds で範囲の後ろの空白とコメントを除き、
    extendParsedQuerySpansOverOuterJoinMarks で直後の (+) を範囲に入れる
  → attachTableModifiers・attachOrderSiblings で、前処理で記録した表の後ろの指定（SAMPLE・PARTITION・AS OF・@dblink）と
    ORDER SIBLINGS BY を、その表と SELECT に持たせる
```

## パーサ選定の経緯（変更前に必ず読む）

node-sql-parser に **Oracle 専用ビルドは無い**。全方言を実測して選定した結果が現状:

- Oracle 構文のカバー率は **mysql と db2 が同率首位**
- ただし **db2 ビルドは位置情報（`loc`）を一切返さない**（mysql は 49 箇所 / db2 は 0 箇所）
- 位置情報は SQL ハイライトと「解析結果 ↔ SQL」の双方向リンクという中核機能の土台なので、**カバー率より位置情報を優先**し mysql ビルドを採用した

方言を変えたくなったら、まず `loc` が返るかを確認すること。返らない方言に替えると UI の中核が静かに壊れる。

## 変更を報告する前に確かめること

これまでの不具合の多くは、次のどれかを確かめずに直したことから出ている。直したら、報告する前に 1 つずつ確かめる。

1. **Oracle で書ける SQL か**。構文図（文章版は `img_text/<名前>.html`）だけでなく、その構文の説明にある制限（Restrictions）の節も読む。書けない形はエラーにする（`JOIN … ON` と同じ SELECT の `(+)` や、両側に付けた `(+)` を受け付けていた）。ケース集に `expectSuccess: true` で足す SQL も、Oracle で動くかを確かめる。`npm run check:oracle` が、ケース集の成功する SQL と、構文の見本と、下の部品の組み合わせの全件を、本物の Oracle Database 23ai Free で実行する。
2. **前処理で取り除いたものを、作用説明から消していないか**。取り除く句は、記録して作用説明に出す。出さずにおくのは、結果の行も SQL の作用も変えないものだけにして、理由をコメントに書く。`preprocess-removed.test.ts` が、空白にした範囲がすべて記録されていることを確かめている（`SAMPLE`・`PARTITION`・`AS OF` と、`ORDER SIBLINGS BY` の SIBLINGS を黙って取り除き、表の全部の行を読む、結果全体を並べ替える、と説明していた）。
3. **SQL を渡して確かめたか**。作用説明のテストは、`ParsedQuery` を手で組み立てずに、`parseOracleQuery` に SQL を渡して書く。説明の文を用意しても、パーサーがその SQL を読めず、文まで届かないことがある。
4. **同じ仕組みの、別の形でも試したか**。1 つの形で直したら、次の形も試す。
   - 演算子: `=`・`<`・`<>` と、左右を入れ替えた形（`ROWNUM > 1` だけを直し、`ROWNUM = 2` と `1 > ROWNUM` を見落としていた）
   - 結合: INNER・LEFT・RIGHT・FULL・CROSS・NATURAL・カンマ結合・`(+)`（FULL JOIN だけ「レコード必須」の分け方を誤っていた）
   - 位置: SQL の途中と最後、サブクエリとインラインビューの中、UNION のブランチ（SQL の最後の `(+)` だけが範囲から抜けていた）
   - 文: SELECT・UPDATE・DELETE

   これらの組み合わせは `src/lib/fixtures/sql-combinations.ts` が作り、`sql-combinations.test.ts`（読めるか、表が解析結果に残るか、結合の種類）と `sql-combinations-display.test.tsx`（表の名前が画面に出るか）が全件を確かめる。新しい位置や形に対応したら、部品をここに足す（派生テーブルとの NATURAL JOIN と `SET s.o.v = 1` が構文エラーになり、式の中のサブクエリの JOIN 先の表が画面に出ていなかったのを、足した直後に見つけた）。
5. **エラー文が、正しい SQL を直すように案内していないか**。Oracle で書けるのに読めない構文は、parser.ts の `UNSUPPORTED_SYNTAX` に足して、未対応と書く（`LISTAGG … ON OVERFLOW` に「余分な「,」を消してください」と出ていた）。`src/lib/fixtures/syntax-samples.ts` に、Oracle で書ける構文の見本を集めている。`npm test` が、見本を読めないときに未対応と書くことを確かめ、`npm run check:oracle` が、見本が Oracle で書けることと、このツールが構文の誤りとした SQL を Oracle も誤りにすることを確かめる（`LOG ERRORS` に「構文を解釈できません」と出ていたのと、Oracle Database 23ai Free が受け付ける `UNION DISTINCT`・`<=>`・UPDATE の `ORDER BY` に「Oracle にありません」と出ていたのを、これで見つけた）。新しい書き方に気づいたら、見本に足す。
6. **MySQL 版も確かめたか**（下の「MySQL 版と同じ作りのファイルが多い」）。説明の文を持ってくるときは、その方言の公式のリファレンスで意味を確かめる（`FOR UPDATE OF` の後ろに書くのは、Oracle では列、MySQL では表）。
7. **足したテストが、直す前のコードで失敗するか**（下の「テストや `npm run check:browser` の確認項目を足したら」）。

## 変更時に踏みやすい落とし穴

- **node-sql-parser は WHERE・ON・HAVING の中で AND と OR を同じ優先順位として左から結び付ける**（`a OR b AND c` が `(a OR b) AND c` になる）。`parseOracleQuery` が `astify` の直後に `logical-precedence.ts` で組み直している。AST を自分で `astify` する経路を足すときも、この組み直しを通す。Oracle の `||` は文字列の連結なので、論理演算として扱わない（パーサーは比較より強く結び付け、連結として正しく読む）。

- **`parser.ts` はモジュールレベルの可変状態を持つ**（`nodeCounter` / `naturalJoinStarts` / `outerJoinMarkers` / `hierarchicalClauses` / `rowLimits` / `optimizerHints` / `nullsOrders` / `processedSql` / `castTypes` / `aggregateClauses` / `windowParts` / `keywordForms` / `renamedFunctions` / `embeddedSubqueryAsts` / `maskedProcessed` / `maskedProcessedFor`）。`parseOracleQuery` の先頭の `resetIds()` で毎回全消しする前提なので、解析を並行化したり再入させたりすると壊れる。変数を足したら、`resetIds()` とこの一覧の両方に足す。

- **前処理で取り除いた句は空白に置き換わり、AST の `loc` 範囲の外に出る**。どの SELECT に属するかは `recordsOwnedBySelect()` が「SELECT の範囲 + 後続の空白」で判定している。`selectRange()` の空白ぶんの延長を外すと、`FETCH FIRST` や `CONNECT BY` が末尾のクエリから外れて拾われなくなる。式の位置（`loc`）も後ろの空白まで延びるので、取り除いた句の後ろに別の句が続くと、元の SQL の位置に戻したときに、式の範囲が取り除いた句まで入る（`WHERE a = 1 START WITH … CONNECT BY … ORDER SIBLINGS BY …` の `a = 1`）。`remapParsedQuerySpansWithRemovedClauses` が句の始まりで切っているので、新しく句を取り除くときは、その範囲を parser.ts の `removedClauseSpans` に足す。空白に置き換えるのは `blankOut()` だけにする（空白にした範囲を `blankedSpans` に残し、`preprocess-removed.test.ts` が記録と照らし合わせる）。テストは取り除いた句の後ろに別の句が続く形で書く（句で終わる SQL では起きない）。

- **長さを変えない書き換えを優先する**。`(+)` → 空白、`"Name"` → 別の引用記号、ヒントの `+` → 空白、`^=` → `!=` は、いずれも**同じ長さ**に置き換えているので位置対応表がずれない。長さが変わる書き換え（`q'[…]'`、`UNIQUE`→`DISTINCT`、CAST の型名、`DELETE` への `FROM` 補完、`SET a = DEFAULT` の引用、バックスラッシュの二重化、`SUM(DISTINCT a)` の括弧、`VARIANCE` の仮の名前、`#`・`$`・日本語を含む識別子と MySQL の予約語の名前の引用、下の仮の関数）は `spliceProcessed()` を通し、記録済みの位置を `adjustRecordedPositions()` で補正する。**長さの変わる書き換えを追加するなら、位置を記録する処理より後ろに置く**。

- **結合のまとまり（`a LEFT JOIN (b JOIN c ON …) ON …`）は、1 つの表として持つ**。`join-group-scan.ts` が括弧の範囲を見つけ、前処理が `(SELECT * FROM b JOIN c ON …) AS __join_group_0__` に書き換えて読ませる。解析結果では `joinGroupNames` を持つ派生テーブルになり、外側の式は `b.x` のように中の表の名前で列を読む。名前で表を探す処理を足すときは、`expandJoinGroups` か `tableNamesOf`（join-group.ts）で中の表まで広げる。

- **式の中に語の入る書き方は、仮の関数にして読む**（`keyword-forms.ts`）。`CAST(a AS VARCHAR2(10 CHAR))` を `QV_FORM_0_(a)` にして SQL パーサーに読ませ、parser.ts の `case 'function'` が、引数の間に語を戻して表示する。中の式は引数として残るので、表の参照も位置も失わない。読めない関数や演算子が見つかったら、`UNSUPPORTED_SYNTAX` に足す前に、`callOperands` か `suffixAt` に足せないかを見る。`VALUE`・`KEY` は列の名前にもよく使うので、JSON の関数の中だけで語として読む。

- **MySQL の予約語も、Oracle では名前に使える**（`rank`・`key`・`range`・`left` など）。`isReservedWordAsName`（sql-preprocess.ts）が、名前として書いた所を引用する。`LEFT`・`FETCH`・`PARTITION` のように Oracle の構文でも使う語は、値か別名を書く所にあるときだけ引用する。

- **`(+)` の向きを取り違えない**。`(+)` が付いた側が「行を補われる（NULL で埋まる）側」。`a.x = b.y(+)` は `a LEFT JOIN b`。逆にすると図と説明が両方とも嘘になる。

- **カンマ結合の JOIN 化は AND 連結された最上位の条件だけ**（`collectAndedConditions`）。OR の下の条件を結合として拾うと、実際には直積になるクエリを内部結合として描いてしまう。

- **SQL テキストを正規表現で走査するときは `maskNonCode()` を通す**。文字列リテラル・コメント・引用識別子の中身（例: `WHERE note = 'CONNECT BY x'`）を構文と誤読する。`maskNonCode` は長さを保つので、マスク後のオフセットは元テキストと一致する。ただし引用識別子も伏せるので、式の中の表の参照（`"E E".id`）を探すときは、引用識別子を残す `maskLiteralsAndComments()` を使う。書き換えるために構文を探すときは、見つけた位置がその構文を書ける場所かも確かめる（`SET (a, b) = (SELECT …)` を展開する処理が、値の中の比較 `CASE WHEN (x, y) = (SELECT …)` まで展開していた。SET の直後か `,` の後ろかを見る）。

- **Oracle の字句規則は MySQL と違う**（`src/lib/sql-lex.ts`）。`--` は直後の空白を要求しない／`#` 行コメントは無い／`"` は文字列ではなく引用識別子／`\` はエスケープではない／`q'[…]'` がある。ここを MySQL の規則に戻すと前処理が静かに誤動作する。

- **解析結果の範囲は、呼び出し元が渡した SQL（前後の空白を含む）の座標で返す**。解析は前後の空白を除いた SQL で行うので、`shiftParsedQuerySpans` で先頭の空白の分ずらし、`trimParsedQuerySpanEnds` で範囲の後ろの空白とコメントを除いている。どちらも名前が `Span` で終わるフィールドを自動でたどるので、範囲を持つフィールドを足すときは名前を `…Span` にする。前処理の時点で元 SQL の座標を持つもの（`hintSpan`・`rowLimitSpan` など）も、前後の空白を除いた SQL の座標なので、同じくずらす対象になる。

- **「実質 INNER JOIN」の根拠にするのは、NULL を伝えると確かめた関数だけ**（`join-effective-inner.ts` の `NULL_PROPAGATING_FUNCTIONS`）。一覧に無い関数（`NVL`・`DECODE`・`CONCAT`・パッケージのファンクションなど）の引数の中だけに外部結合の相手の列がある条件は、根拠にしない。Oracle の `||` と `CONCAT` は、片方が NULL でももう片方の値を返す（SQL Language Reference「Concatenation Operator」）ので、MySQL 版の判定を持ってくるときに注意する。一覧に関数を足すときは、公式のリファレンスで NULL の扱いを確かめる。

- **ホバーで要素の位置や当たり判定を変えない**（`transform` で持ち上げる、線の当たり判定のパスを細くする、など）。要素の端にあるマウスが外れてホバーが切れ、戻ってまたホバーする、を繰り返してカーソルや表示が点滅する。ホバーで変えるのは色・枠・影だけにする。

- **JOIN 図の線と矢印の色は CSS 変数にしない**。React Flow は矢印マーカーの id に色の文字列を使うので、`var(...)` を渡すと id が壊れる。テーマごとの色は `themedJoinColor` / `themedJoinEdge`（`join-flow-layout.ts`）で 16 進の色を差し替える。ミニマップや背景の点など props で渡す色も同じ。

- **別名の重複は大文字小文字を区別せずに数える**。Oracle は引用符なしの名前の大文字小文字を区別しない（SQL Language Reference「Database Object Names and Qualifiers」）。「同じ別名が 1 つだけか」のように重複を数える判定（別名のツールチップなど）では、区別しない側で数える。

- **エディタのカーソル連動は DOM の `data-span-start` / `data-span-end` で要素を探す**（`useCaretSourceLink`）。新しい表示要素を SQL と連動させるときは `sourceSelectableProps` を使えば、クリックの連動とカーソルの連動の両方の対象になる。非表示のタブ（`.tab-pane--hidden`）の要素は対象外。

- **解析結果の右側（`AnalysisResult`）は `memo` で包み、SQL の入力中は描き直さない**。大きな SQL では右側の DOM が 20 万要素を超え、1 文字ごとに描き直すと入力が数秒止まる。props に渡すのは、入力中に変わらない値（`useMemo` の結果、`useState` の setter、`useCallback`）だけにする。その場で作るオブジェクトや関数（`{...}` や `() => ...`）を渡すと、描くたびに値が変わるので、memo で描き直しを止められない。`App.render-count.test.tsx` で確かめている。

- **エディタの色分け（`sql-highlight.ts`）は、入力の 1 文字ごとに SQL 全体に対して実行する**。文字ごとに正規表現を作ったり、残りの文字列を `slice` で切り出したりしない。正規表現は最初に 1 回だけ作り、sticky（`y`）で位置を指定して照合する。

- **入力中の SQL をボタンなどで差し替えるときは、SqlEditor の中で `execCommand('insertText')` を使って入れる**（サンプルの読み込みは `replaceAll`、字下げは `applyEdit`）。`setSql` などで値を直接差し替えると、ブラウザの「元に戻す」の履歴が消える。さらに 300ms 後には保存も上書きされるので、入力していた SQL を取り戻せなくなる。

- **テストや `npm run check:browser` の確認項目を足したら、直す前のコードで失敗することを確かめる**。別の経路で同じ状態になって、修正がなくても通る項目を書いてしまうことがある。直したファイルだけを `git stash push <ファイル>` で戻してテストを実行し、戻ったことを `git status` で確かめる（無いファイルを並べると stash そのものが失敗し、直したコードのままテストを実行してしまう）。不具合は特定の形でしか出ないことがある（取り除いた句の後ろに句が続く、位置を返さないノード、など）ので、見つけた SQL そのものから縮めてテストを書く。テストや確認スクリプトの指摘を、確認の仕組みの誤りと判断する前に、その SQL で実際の範囲と表示を確かめる。

- **正規表現やエスケープを含む編集を、シェルのヒアドキュメントや `python -c` で書き込まない**。`\b` がバックスペース（U+0008）に、`\\n` が改行に化けることがある。化けた正規表現はエラーにならず、何にも一致しないだけなので気づけない（ヒントの説明の正規表現 14 個が、最初のコミットからどれにも一致していなかった。エディタにも表示されない）。編集はエディタの機能か、ファイルに書いたスクリプトで行う。`source-control-chars.test.ts` が、ソースに制御文字が無いことを確かめている。

- **生成した HTML・CSS・JS を、`String.replace` の置き換えの文字列に入れない**。置き換えの文字列では `$&`・`` $` ``・`$'` が特別な意味を持ち、app.js にはこれらが含まれる。文字列で渡すと JS が壊れ、SyntaxError になる（MySQL 版で 1 ファイル版の配布をやめた 3987817 の原因）。関数を渡す（`replace(re, () => text)`）か、切り出してつなぐ（`src/lib/local-html.ts`）。

- **vitest の既定 environment は `node`**。DOM が要るテストはファイル先頭に `// @vitest-environment happy-dom` を書く。

- **新しい SQL 構文への対応は `src/lib/fixtures/sql-cases.ts`（Oracle 固有は `oracle-cases.ts`）にケースを足す**。複数のテストファイルがこのフィクスチャを横断で回すので、1 箇所足せば解析の不変条件・正規化・オフライン監査すべてに乗る。

- **式の表の参照は式を組み立てたときに位置を記録している（`ExprText`、expr-text.ts）**。parser.ts は式の文字列と一緒に、表の参照（`u.id` の u）の位置を `exprs` に持たせる（条件・結合条件・列・GROUP BY・ORDER BY・SET）。別名の置き換え（`alias-resolver.ts`）、実質 INNER JOIN の判定（`join-effective-inner.ts`）、結合条件が参照する表（`join-condition.ts`）、カンマ結合の表の特定（parser.ts の `tableIndexOfExpression`）は、この位置で表の参照を探す。文字列を読み直すと、パッケージ名付きの関数 `p.f(1)` の p を、同じ名前の別名の表の参照と読む（Oracle Database 23 Free で、別名 p の表があっても `p.f(1)` がパッケージ p の関数を呼ぶことを確かめた）。記録が無いときと、文字列だけをあとで書き換えたとき（`exprs` の文字列が値と違うとき）は、`exprForText()` が文字列を読み直す。式を組み立てる処理を足すときは、文字列ではなく `ExprText` を返し、表の参照は `refExpr()` で作る。`expr-refs.test.ts` が、共有のケース集・構文の見本・部品の組み合わせの全件で、記録した位置と文字列が食い違わないことを確かめている。
- **式の表示用の文字列（`exprToString` の結果）を、あとから読み直して表を探す処理が、まだ残っている**。作用説明の色分け（`effect-text-highlight.ts`）。名前の引用符や schema の付け方など、式の書き方を変えたら、これも確かめる（`\.` を含む正規表現で検索すると洗い出せる）。表の参照（`名前.`）は正規表現で探さず、`findQualifierReferences()`（sql-lex.ts）で探す。正規表現で `o\.` を探すと、二重引用符の名前の中（`"x o.y"`）まで参照と読む（別名の置き換え・実質 INNER JOIN の判定・結合条件が参照する表で起きていた）。`\b` は ASCII の文字しか語として扱わないので、日本語の名前（`売上.`）の前で境界にならない。

- **SQL パーサーは、文字列・数値・NULL・CASE 式・CAST・DUAL・FROM 句のサブクエリに位置（`loc`）を返さない**。列の範囲は `fillMissingColumnSpans`、インラインビューは `derivedTableSourceSpan`、DUAL は `fillDualSpan` で補い、CAST の元の型名は、位置で探せないときに書き換えたあとの型名で探している（いずれも parser.ts）。範囲や位置に頼る処理を足すときは、これらの形でもテストする。

- **SQL パーサー（MySQL ビルド）は、Oracle では書けない SQL も受け付ける**（ON の無い `JOIN`、`JOIN … ON` と同じ SELECT の `(+)` など）。受け付けたまま説明すると、Oracle では動かない SQL の作用を見せてしまう。新しい書き方に対応するときは、SQL Language Reference の構文図（文章版は `img_text/<名前>.html`）と、その構文の制限の節で書けるかを確かめ、書けない形はエラーにする。

- **作用説明に、SQL の結果についての説明（NULL の扱い・ROWNUM・小計の行・行ロックなど）を足すときは、公式のリファレンスで確かめ、コードのコメントに出典を書く**。ページの文を文言どおりに確かめられないときは、確かめられた範囲だけを書き、コメントにもそう書く。

- **解析の途中で使う仮の名前と値を、画面に出さない**（結合条件の無い JOIN の印 `(no condition)`、別名の無いサブクエリの `derived`、名前を読めなかった表の `table_1`）。`display-placeholder.test.ts` が、共有のケース集の全件の作用説明と SQL 構造で確かめている。仮の名前を新しく作るときは、このテストの判定にも足す。

- **MySQL 版と中身を同じに保つファイルがある**（`shared-files.txt` に並べたもの。React のコンポーネントの多く、`condition-tree-normalize.ts`・`query-utils.ts`・`join-diagram-*.ts` など）。これらを直したら `npm run sync:shared` で `../MySQL-QueryParser` に写し、両方でテストしてから両方をコミットする。食い違ったままだと、`npm run ensure-dist` と CI の「Check shared files」が失敗する。片方だけ違えたくなったら、両方の `shared-files.txt` から外す。CI はもう片方の版の既定のブランチと比べるので、両方を直したときは、2 つ目を push するまで、先に push した側の CI が失敗する。2 つ目を push したら、先に push した側の CI を GitHub の Actions で再実行（Re-run jobs）する。
- **MySQL 版（`../MySQL-QueryParser`）と同じ作りのファイルが多い**（`query-effect.ts`・`join-effective-inner.ts`・`join-condition.ts`・`alias-resolver.ts`・`effect-text-highlight.ts`、parser.ts の式の表示と範囲を補う処理など）。片方で不具合を直したら、もう片方の同じ関数も確かめる。違う作りの例: 集合演算の結果全体の ORDER BY と行制限は、Oracle 版では最上位の `ParsedQuery` が持ち、MySQL 版では `unionTail` が持つ。

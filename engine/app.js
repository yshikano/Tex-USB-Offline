/* TeX USB — Overleaf 風のオフライン LaTeX エディタ（USB 運用・ネット接続検知ロック付き） */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);

  // ====================== 設定 ======================
  const CFG = {
    checkMinMs: 60 * 1000,          // ネット確認の間隔（最短 1 分）
    checkMaxMs: 120 * 1000,         // ネット確認の間隔（最長 2 分）
    probeTimeoutMs: 5000,
    compileTimeoutMs: 180 * 1000,
    // 接続確認先（応答が 1 つでも返ればインターネット接続ありと判断）
    probes: [
      'https://www.gstatic.com/generate_204',
      'https://captive.apple.com/hotspot-detect.html',
      'https://www.msftconnecttest.com/connecttest.txt',
      'https://cloudflare.com/cdn-cgi/trace',
    ],
    textExt: /\.(tex|sty|cls|bib|bst|bbx|cbx|def|cfg|clo|ltx|dtx|ins|txt|md|csv|dat|tikz|json|lua|fd)$/i,
  };

  // テスト用: ?netcheck=秒 で確認間隔を「短く」だけできる（5〜59 秒）。長くはできない。
  { const t = +new URLSearchParams(location.search).get('netcheck'); if (t >= 5 && t < 60) { CFG.checkMinMs = t * 1000; CFG.checkMaxMs = t * 2000; } }

  const S = {
    locked: false, root: null, projectsDir: null, proj: null, projName: '',
    tree: [], cur: null, states: new Map(), dirty: new Set(), saveTimer: null,
    main: 'main.tex', engineName: 'xelatex', auto: false, settings: {},
    eng: null, engReady: false, guard: true, lockRoot: null, wantCompile: false, compiling: false, queued: false,
    pdfDoc: null, pdfBytes: null, pdfUrl: null, zoom: 'fit',
    lastCheck: 0, checkTimer: null, view: null, renderGen: 0,
  };

  // ====================== 小物 ======================
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const pad = n => String(n).padStart(2, '0');
  const stamp = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const hhmm = d => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const status = (msg, t) => { $('stMsg').textContent = msg; if (t !== undefined) $('stTime').textContent = t; };
  const badName = n => !n || /[\\:*?"<>|]/.test(n) || n.split('/').some(p => p === '' || p === '.' || p === '..');

  // ====================== ネット接続の監視 ======================
  function setNet(cls, text) { const n = $('net'); if (!n) return; n.className = cls; $('netTxt').textContent = text; }

  async function probe(url) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), CFG.probeTimeoutMs);
    try {
      await fetch(url + (url.includes('?') ? '&' : '?') + 't=' + Date.now(), { mode: 'no-cors', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: ctl.signal });
      return true;                         // 何らかの応答があった＝外部と通信できる
    } catch (e) { return false; }
    finally { clearTimeout(t); }
  }

  async function checkNet(reason) {
    if (S.locked) return true;
    if (!S.guard) { setNet('off', 'ネット監視 OFF'); return false; }
    setNet('busy', '接続確認中…');
    let online = false;
    if (navigator.onLine !== false) online = (await Promise.all(CFG.probes.map(probe))).some(Boolean);
    S.lastCheck = Date.now();
    if (!S.guard) { setNet('off', 'ネット監視 OFF'); return false; }   // 確認中に OFF にされた
    if (online) { await lockdown(reason); return true; }
    setNet('ok', 'オフライン確認 ' + hhmm(new Date()));
    return false;
  }

  function scheduleCheck() {
    clearTimeout(S.checkTimer);
    if (S.locked || !S.guard) return;
    const ms = CFG.checkMinMs + Math.random() * (CFG.checkMaxMs - CFG.checkMinMs);
    S.checkTimer = setTimeout(async () => { await checkNet('定期チェック'); scheduleCheck(); }, ms);
  }
  window.addEventListener('online', () => S.guard && S.root && checkNet('ネットワーク接続イベント'));
  document.addEventListener('visibilitychange', () => {
    if (S.guard && S.root && !document.hidden && S.lastCheck && Date.now() - S.lastCheck > CFG.checkMaxMs) checkNet('画面復帰時チェック');
  });

  // ネット監視の ON / OFF（設定は USB の settings.json に保存）
  async function setGuard(on, byUser) {
    S.guard = !!on;
    $('guardChk').checked = S.guard;
    S.settings.netGuard = S.guard;
    await saveSettings();
    if (byUser) await appendGuardLog(S.guard ? 'ネット監視を ON にしました' : 'ネット監視を OFF にしました');
    if (S.guard) { if (!(await checkNet('監視 ON 時のチェック'))) scheduleCheck(); }
    else { clearTimeout(S.checkTimer); setNet('off', 'ネット監視 OFF'); }
  }

  async function lockdown(reason) {
    if (S.locked) return;
    S.locked = true;
    clearTimeout(S.checkTimer); clearTimeout(S.saveTimer);
    try { S.eng && S.eng.stop(); } catch (e) {}
    // 停止前に USB へ保存し、記録を残す（最大 4 秒）
    await Promise.race([(async () => {
      try { await saveAll(); } catch (e) {}
      await appendGuardLog(`インターネット接続を検出しアプリを停止（${reason}）`);
    })(), sleep(4000)]);
    // 画面・メモリ上の内容を消去
    try { S.view && S.view.destroy(); } catch (e) {}
    try { S.pdfDoc && S.pdfDoc.destroy(); } catch (e) {}
    if (S.pdfUrl) URL.revokeObjectURL(S.pdfUrl);
    S.lockRoot = S.root;      // 「監視を OFF にして再開」用（設定の書き込みだけに使う）
    Object.assign(S, { view: null, pdfDoc: null, pdfBytes: null, root: null, proj: null, projectsDir: null, eng: null });
    S.states.clear();
    ['top', 'main', 'status', 'boot'].forEach(id => { const e = $(id); if (e) e.remove(); });
    $('lockDetail').textContent = `検出: ${stamp()}（${reason}）`;
    if (S.lockRoot) $('lockOff').classList.remove('hidden');
    $('lock').classList.remove('hidden');
  }

  // ====================== USB（File System Access API） ======================
  async function exists(dir, name, kind) {
    try { kind === 'dir' ? await dir.getDirectoryHandle(name) : await dir.getFileHandle(name); return true; } catch (e) { return false; }
  }
  async function dirAt(dir, parts, create) {
    for (const p of parts) dir = await dir.getDirectoryHandle(p, { create: !!create });
    return dir;
  }
  async function fileAt(dir, path, create) {
    const parts = path.split('/');
    const d = await dirAt(dir, parts.slice(0, -1), create);
    return d.getFileHandle(parts[parts.length - 1], { create: !!create });
  }
  async function writeFile(dir, path, data) {
    const fh = await fileAt(dir, path, true);
    const w = await fh.createWritable();
    await w.write(data); await w.close();
  }
  async function readText(dir, path) { return (await (await fileAt(dir, path)).getFile()).text(); }
  async function readJSON(dir, path) { try { return JSON.parse(await readText(dir, path)); } catch (e) { return null; } }
  async function appendGuardLog(line) {
    if (!S.root) return;
    try {
      const fh = await fileAt(S.root, 'logs/network-guard.log', true);
      const size = (await fh.getFile()).size;
      const w = await fh.createWritable({ keepExistingData: true });
      await w.seek(size); await w.write(`[${stamp()}] ${line}\n`); await w.close();
    } catch (e) { /* ignore */ }
  }

  async function listTree(dir, prefix = '', depth = 0, out = []) {
    const ents = [];
    for await (const [name, h] of dir.entries()) {
      if (name.startsWith('.') || name.endsWith('.crswap')) continue;
      if (depth === 0 && name === 'output') continue;
      ents.push([name, h]);
    }
    ents.sort((a, b) => (a[1].kind === b[1].kind ? a[0].localeCompare(b[0]) : a[1].kind === 'directory' ? -1 : 1));
    for (const [name, h] of ents) {
      const path = prefix + name;
      if (h.kind === 'directory') { out.push({ path, name, kind: 'dir', depth }); await listTree(h, path + '/', depth + 1, out); }
      else out.push({ path, name, kind: 'file', depth });
    }
    return out;
  }

  async function collectFiles(dir, prefix, top, out = []) {
    for await (const [name, h] of dir.entries()) {
      if (name.startsWith('.') || name.endsWith('.crswap')) continue;
      if (top && name === 'output') continue;
      if (h.kind === 'directory') await collectFiles(h, prefix + name + '/', false, out);
      else out.push({ path: prefix + name, data: new Uint8Array(await (await h.getFile()).arrayBuffer()) });
    }
    return out;
  }

  // ====================== テンプレート ======================
  const SAMPLE = String.raw`% TeX USB サンプル（XeLaTeX + 日本語）
% Ctrl+S（Mac は ⌘+S）で保存してコンパイルします。
\documentclass[xelatex,ja=standard,jafont=ipaex,a4paper,11pt]{bxjsarticle}

% ---- 数学 ----
\usepackage{amsmath,amssymb,amsthm,mathtools,bm}
\usepackage{physics}      % \ket, \bra, \dv など
% ---- 囲み・図 ----
\usepackage[most]{tcolorbox}
\usepackage{tikz}
\usepackage{graphicx}
\usepackage{hyperref}

\newtcolorbox{memo}[1][]{colback=green!4,colframe=green!45!black,fonttitle=\bfseries,title=メモ,#1}
\theoremstyle{definition}
\newtheorem{theorem}{定理}[section]

\title{TeX USB サンプル文書}
\author{著者名}
\date{\today}

\begin{document}
\maketitle

\section{はじめに}\label{sec:intro}
このファイルは USB メモリ上で編集・コンパイルされています。
インターネットに接続していない状態でのみ動作します。

\section{数式}
量子状態 $\ket{\psi} = \alpha\ket{0} + \beta\ket{1}$ の規格化条件は
\begin{equation}\label{eq:norm}
  \abs{\alpha}^2 + \abs{\beta}^2 = 1
\end{equation}
です（式~\eqref{eq:norm}）。ガウス積分は
\begin{align}
  \int_{-\infty}^{\infty} e^{-x^2}\,\dd{x} &= \sqrt{\pi}, &
  \bm{F} &= m\dv[2]{\bm{x}}{t}.
\end{align}

\begin{theorem}[コーシー・シュワルツ]
任意のベクトル $u, v$ に対し $\abs{\braket{u}{v}}^2 \le \braket{u}{u}\braket{v}{v}$。
\end{theorem}

\begin{memo}[title=tcolorbox の例]
囲みの中でも日本語と数式 $\sum_{k=1}^{n} k = \frac{n(n+1)}{2}$ が使えます。
\end{memo}

\begin{center}
\begin{tikzpicture}
  \draw[->] (-0.2,0) -- (3,0) node[right]{$x$};
  \draw[->] (0,-0.2) -- (0,2) node[above]{$y$};
  \draw[thick,blue,domain=0:2.6,smooth] plot (\x,{0.25*\x*\x});
\end{tikzpicture}
\end{center}

第~\ref{sec:intro} 節も参照してください。
\end{document}
`;
  const NEWPROJ = String.raw`\documentclass[xelatex,ja=standard,jafont=ipaex,a4paper,11pt]{bxjsarticle}
\usepackage{amsmath,amssymb,amsthm,mathtools,bm}
\usepackage[most]{tcolorbox}
\usepackage{graphicx}
\usepackage{hyperref}

\title{タイトル}
\author{著者}
\date{\today}

\begin{document}
\maketitle

\section{はじめに}
ここに本文を書きます。

\end{document}
`;
  const STYLES_README = `このフォルダ（styles）に置いたファイルは、すべてのプロジェクトのコンパイル時に自動で読み込まれます。

・.sty / .cls / .def / .cfg / .tex など … LaTeX のスタイル・クラスファイル
・.bst … BibTeX スタイル
・.bib … 共通の文献データベース
・.ttf / .otf … フォント（\\setmainfont{ファイル名.otf} などで使用）

サブフォルダに分けて入れても構いません（例: styles/mypackage/mypackage.sty）。
同梱されていないパッケージは、CTAN などから別の PC で入手して、ここへコピーしてください。
`;

  // ====================== エディタ ======================
  const CMDS = ('section subsection subsubsection paragraph chapter part textbf textit textsf texttt textrm emph underline footnote label ref eqref pageref cite ' +
    'includegraphics usepackage documentclass begin end item caption centering maketitle tableofcontents title author date newpage clearpage ' +
    'vspace hspace noindent quad qquad frac dfrac tfrac sqrt sum prod int iint oint lim infty partial nabla cdot cdots ldots times otimes oplus dagger hbar ' +
    'alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa lambda mu nu xi pi rho sigma tau upsilon phi varphi chi psi omega ' +
    'Gamma Delta Theta Lambda Xi Pi Sigma Phi Psi Omega left right langle rangle mathrm mathbf mathbb mathcal mathfrak mathsf bm boldsymbol text ' +
    'ket bra braket ketbra expval abs norm dv pdv dd tr Tr det exp log ln sin cos tan to mapsto leq geq neq approx equiv sim propto in notin subset subseteq ' +
    'forall exists hat bar tilde vec dot ddot overline underbrace overbrace newcommand renewcommand DeclareMathOperator newtheorem newtcolorbox tcbuselibrary ' +
    'tcbset hline toprule midrule bottomrule multicolumn bibliography bibliographystyle input include appendix').split(' ');
  const ENVS = 'equation equation* align align* gather gather* multline split cases pmatrix bmatrix vmatrix matrix array itemize enumerate description figure figure* table table* tabular center flushleft flushright tcolorbox theorem lemma proposition corollary definition proof abstract minipage tikzpicture quote verbatim thebibliography'.split(' ');

  function texComplete(ctx) {
    const env = ctx.matchBefore(/\\(begin|end)\{[\w*]*/);
    if (env) {
      const isBegin = env.text.startsWith('\\begin');
      const from = env.from + env.text.indexOf('{') + 1;
      return {
        from, validFor: /^[\w*]*$/,
        options: ENVS.map(e => ({
          label: e, type: 'keyword',
          apply: isBegin ? (view, c, f, t) => {
            const after = view.state.sliceDoc(t, t + 1) === '}' ? 1 : 0;
            const ins = `${e}}\n  \n\\end{${e}}`;
            view.dispatch({ changes: { from: f, to: t + after, insert: ins }, selection: { anchor: f + e.length + 4 } });
          } : e + '}',
        })),
      };
    }
    const m = ctx.matchBefore(/\\[a-zA-Z]*/);
    if (!m || (m.from === m.to && !ctx.explicit)) return null;
    return { from: m.from + 1, validFor: /^[a-zA-Z]*$/, options: CMDS.map(c => ({ label: c, type: 'function' })) };
  }

  const texLang = CM.StreamLanguage.define(Object.assign({}, CM.stex, {
    languageData: { commentTokens: { line: '%' }, closeBrackets: { brackets: ['(', '[', '{'] } },
  }));

  function extensionsFor(path) {
    const keys = [
      { key: 'Mod-s', preventDefault: true, run: () => { saveAll().then(compile); return true; } },
      { key: 'Mod-Enter', preventDefault: true, run: () => { saveAll().then(compile); return true; } },
    ];
    const ext = [
      CM.lineNumbers(), CM.highlightActiveLineGutter(), CM.highlightSpecialChars(), CM.history(), CM.foldGutter(),
      CM.drawSelection(), CM.EditorState.allowMultipleSelections.of(true), CM.indentOnInput(),
      CM.syntaxHighlighting(CM.defaultHighlightStyle, { fallback: true }), CM.bracketMatching(), CM.closeBrackets(),
      CM.highlightActiveLine(), CM.highlightSelectionMatches(), CM.EditorView.lineWrapping,
      CM.keymap.of([...keys, ...CM.closeBracketsKeymap, ...CM.defaultKeymap, ...CM.searchKeymap, ...CM.historyKeymap, ...CM.foldKeymap, ...CM.completionKeymap, CM.indentWithTab]),
      CM.EditorView.updateListener.of(onUpdate),
    ];
    if (/\.(tex|sty|cls|ltx|def|bbx|cbx|dtx|clo|tikz)$/i.test(path)) ext.push(texLang, CM.autocompletion({ override: [texComplete] }));
    return ext;
  }

  function onUpdate(u) {
    if (!u.docChanged || !S.cur) return;
    S.states.set(S.cur, u.state);
    S.dirty.add(S.cur);
    markDirty();
    clearTimeout(S.saveTimer);
    S.saveTimer = setTimeout(async () => { await saveAll(); if (S.auto) compile(); }, 900);
  }

  function markDirty() {
    $('saveState').textContent = S.dirty.size ? '未保存の変更あり' : '保存済み（USB）';
    document.querySelectorAll('#files .f').forEach(el => el.classList.toggle('dirty', S.dirty.has(el.dataset.path)));
  }

  async function saveAll() {
    if (!S.proj) return;
    for (const p of Array.from(S.dirty)) {
      const st = S.states.get(p);
      if (!st) { S.dirty.delete(p); continue; }
      try { await writeFile(S.proj, p, st.doc.toString()); S.dirty.delete(p); }
      catch (e) { status('保存に失敗: ' + p + '（' + e.message + '）'); }
    }
    markDirty();
  }

  async function openFile(path, line) {
    if (!S.proj) return;
    if (!CFG.textExt.test(path)) { status(path + ' はエディタでは開けません（コンパイル時には使われます）'); return; }
    if (S.cur && S.view) S.states.set(S.cur, S.view.state);
    let st = S.states.get(path);
    if (!st) {
      let text;
      try { text = await readText(S.proj, path); } catch (e) { status('開けません: ' + path); return; }
      st = CM.EditorState.create({ doc: text, extensions: extensionsFor(path) });
      S.states.set(path, st);
    }
    S.cur = path;
    if (!S.view) S.view = new CM.EditorView({ state: st, parent: $('editor') });
    else S.view.setState(st);
    $('editorEmpty').classList.add('hidden');
    $('curFile').textContent = path + (path === S.main ? '（メイン）' : '');
    document.querySelectorAll('#files .f').forEach(el => el.classList.toggle('cur', el.dataset.path === path));
    if (line) {
      const ln = S.view.state.doc.line(Math.max(1, Math.min(line, S.view.state.doc.lines)));
      S.view.dispatch({ selection: { anchor: ln.from, head: ln.to }, scrollIntoView: true });
    }
    S.view.focus();
    markDirty();
  }

  // ====================== プロジェクト ======================
  async function refreshProjects(select) {
    const names = [];
    for await (const [name, h] of S.projectsDir.entries()) if (h.kind === 'directory' && !name.startsWith('.')) names.push(name);
    names.sort((a, b) => a.localeCompare(b));
    $('projSel').innerHTML = names.map(n => `<option value="${esc(n)}">${esc(n)}</option>`).join('');
    if (select) $('projSel').value = select;
    return names;
  }

  async function createProject(name, sample) {
    const d = await S.projectsDir.getDirectoryHandle(name, { create: true });
    if (!(await exists(d, 'main.tex'))) await writeFile(d, 'main.tex', sample ? SAMPLE : NEWPROJ);
    return name;
  }

  async function saveProjectCfg() {
    if (S.proj) await writeFile(S.proj, '.texusb.json', JSON.stringify({ main: S.main, engine: S.engineName }, null, 2));
  }
  async function saveSettings() {
    if (S.root) await writeFile(S.root, 'settings.json', JSON.stringify(S.settings, null, 2));
  }

  async function openProject(name) {
    await saveAll();
    S.proj = await S.projectsDir.getDirectoryHandle(name);
    S.projName = name; S.cur = null; S.states.clear(); S.dirty.clear();
    const cfg = (await readJSON(S.proj, '.texusb.json')) || {};
    S.tree = await listTree(S.proj);
    S.main = cfg.main && S.tree.some(f => f.path === cfg.main) ? cfg.main
      : (S.tree.find(f => f.path === 'main.tex') || S.tree.find(f => f.kind === 'file' && /\.tex$/i.test(f.path)) || { path: 'main.tex' }).path;
    S.engineName = cfg.engine === 'pdflatex' ? 'pdflatex' : 'xelatex';
    $('engineSel').value = S.engineName;
    $('projSel').value = name;
    S.settings.lastProject = name; saveSettings();
    $('stDir').textContent = 'USB: TeXUSB/projects/' + name + '/   （PDF・ログ → output/）';
    renderFiles();
    clearPdf();
    renderIssues([], '');
    if (S.tree.some(f => f.path === S.main)) await openFile(S.main);
    else { if (S.view) S.view.setState(CM.EditorState.create({ doc: '' })); $('editorEmpty').classList.remove('hidden'); }
    // 前回の PDF があれば表示
    const base = S.main.replace(/\.tex$/i, '').split('/').pop();
    try {
      const fh = await fileAt(S.proj, 'output/' + base + '.pdf');
      await showPdf(new Uint8Array(await (await fh.getFile()).arrayBuffer()));
    } catch (e) { /* none */ }
    S.wantCompile = true;
    if (S.engReady) compile();
  }

  function renderFiles() {
    $('files').innerHTML = S.tree.map(f => {
      const ic = f.kind === 'dir' ? '▸' : /\.tex$/i.test(f.name) ? 'T' : /\.(png|jpe?g|pdf|eps|svg)$/i.test(f.name) ? '▣' : /\.bib$/i.test(f.name) ? 'B' : '·';
      return `<div class="f${f.path === S.cur ? ' cur' : ''}${S.dirty.has(f.path) ? ' dirty' : ''}" data-path="${esc(f.path)}" data-kind="${f.kind}" style="--d:${f.depth}">
        <span class="ic">${ic}</span><span class="nm">${esc(f.name)}</span>${f.path === S.main ? '<span class="main-badge">main</span>' : ''}</div>`;
    }).join('');
  }

  async function reloadTree() { S.tree = await listTree(S.proj); renderFiles(); }

  // ====================== コンパイル ======================
  async function compile() {
    if (S.locked || !S.proj) return;
    if (!S.engReady) { S.wantCompile = true; status('TeX エンジンの準備が終わり次第コンパイルします…'); return; }
    if (S.compiling) { S.queued = true; return; }
    S.compiling = true; S.wantCompile = false;
    $('compileBtn').disabled = true; $('compiling').classList.remove('hidden');
    status('コンパイル中…', '');
    const t0 = performance.now();
    try {
      await saveAll();
      const files = await collectFiles(S.proj, '', true);
      if (!files.some(f => f.path === S.main)) throw new Error('メインファイル ' + S.main + ' がありません');
      const stylesDir = await S.root.getDirectoryHandle('styles', { create: true });
      const userFiles = (await collectFiles(stylesDir, '', false)).filter(f => !/^readme.*\.txt$/i.test(f.path));
      const r = await S.eng.compile({ engine: S.engineName, main: S.main, files, userFiles, cacheKey: S.projName + '|' + S.main + '|' + S.engineName }, CFG.compileTimeoutMs);
      if (S.locked) return;
      const base = S.main.replace(/\.tex$/i, '').split('/').pop();
      const fullLog = r.log + (r.blg ? '\n\n===== BibTeX =====\n' + r.blg : '') + (r.dvi ? '\n\n===== xdvipdfmx =====\n' + r.dvi : '');
      await writeFile(S.proj, 'output/' + base + '.log', fullLog);
      if (r.pdf) { await writeFile(S.proj, 'output/' + base + '.pdf', r.pdf); await showPdf(r.pdf); }
      const issues = parseLog(r.log, r.dvi, r.blg);
      renderIssues(issues, fullLog);
      const nErr = issues.filter(i => i.type === 'error').length;
      const secs = ((performance.now() - t0) / 1000).toFixed(1);
      status(r.pdf ? (nErr ? `PDF を作成しました（エラー ${nErr} 件あり）` : 'PDF を作成しました') : 'PDF を作成できませんでした（ログを確認してください）',
        `${secs} 秒・${stamp().slice(11)}`);
      if (!r.pdf) showTab('log');
    } catch (e) {
      if (e.message === 'TIMEOUT') {
        status('時間切れ（' + CFG.compileTimeoutMs / 1000 + ' 秒）。無限ループの可能性があります。エンジンを再起動しています…');
        S.engReady = false;
        S.eng.start().then(() => { S.engReady = true; status('エンジンを再起動しました'); }).catch(err => status('エンジン再起動に失敗: ' + err.message));
      } else if (!S.locked) status('エラー: ' + e.message);
    } finally {
      S.compiling = false;
      if (!S.locked) { $('compileBtn').disabled = false; $('compiling').classList.add('hidden'); }
      if (S.queued && !S.locked) { S.queued = false; compile(); }
    }
  }

  function hintFor(msg) {
    const nf = msg.match(/File `([^']+)' not found/);
    if (nf) return /^(js|tarticle|tbook|treport|jreport|ujarticle|ujbook|ujreport|jarticle|jbook)[\w-]*\.cls$|^ltjs|^jlreq/.test(nf[1])
      ? 'pLaTeX / upLaTeX / LuaLaTeX 用のクラスは使えません。\\documentclass[xelatex,ja=standard,jafont=ipaex]{bxjsarticle} に置き換えてください。'
      : `${nf[1]} は同梱されていません。USB の TeXUSB/styles フォルダに ${nf[1]}（と必要なファイル）を入れて再コンパイルしてください。`;
    if (/luatexja|platex|uplatex/i.test(msg)) return 'LuaTeX-ja / pLaTeX 用の機能は使えません（XeLaTeX + bxjsarticle / xeCJK を使ってください）。';
    if (/Fatal fontspec error|font .* not (found|loadable)/i.test(msg)) return 'フォントが見つかりません。.ttf / .otf を styles フォルダに入れ、ファイル名（例 \\setmainfont{MyFont.otf}）で指定してください。';
    return '';
  }

  function parseLog(log, dvi, blg) {
    const lines = (log || '').split('\n');
    const issues = [];
    const relMain = S.main.includes('/') ? S.main.slice(0, S.main.lastIndexOf('/') + 1) : '';
    const norm = f => { f = f.replace(/^\.\//, ''); return f.startsWith('/') ? f : relMain + f; };
    for (let i = 0; i < lines.length; i++) {
      const L = lines[i];
      let m = L.match(/^(.*?\.(?:tex|sty|cls|bib|bbl|aux|def|cfg|clo|ltx|tikz)):(\d+): (.*)$/);
      if (m) {
        const ctx = lines.slice(i + 1, i + 5).filter(x => x.trim() !== '').slice(0, 3).join('\n');
        const it = { type: 'error', file: norm(m[1]), line: +m[2], msg: m[3], ctx };
        it.hint = hintFor(m[3]);
        issues.push(it); continue;
      }
      if (/^! /.test(L)) { issues.push({ type: 'error', msg: L.slice(2), hint: hintFor(L), ctx: lines.slice(i + 1, i + 3).join('\n') }); continue; }
      m = L.match(/^((?:LaTeX|Package|Class)\s*(?:[\w-]+\s+)?Warning): (.*)$/);
      if (m) {
        let msg = m[2], j = i + 1;
        while (j < lines.length && /^\([\w-]+\)\s/.test(lines[j])) { msg += ' ' + lines[j].replace(/^\([\w-]+\)\s+/, ''); j++; }
        const ln = msg.match(/on input line (\d+)/);
        issues.push({ type: 'warn', msg: m[1] + ': ' + msg, line: ln ? +ln[1] : null, file: ln ? S.main : null });
        continue;
      }
      m = L.match(/^(Overfull|Underfull) \\[hv]box .*? at lines? (\d+)/);
      if (m) issues.push({ type: 'warn', box: true, msg: L.trim(), line: +m[2], file: null });
    }
    for (const L of (dvi || '').split('\n')) if (/xdvipdfmx:(fatal|warning)/.test(L) && !/Color stack underflow/.test(L)) issues.push({ type: /fatal/.test(L) ? 'error' : 'warn', msg: L.trim() });
    for (const L of (blg || '').split('\n')) if (/^(Warning--|I couldn't|I found no)/.test(L)) issues.push({ type: 'warn', msg: 'BibTeX: ' + L.trim() });
    return issues;
  }

  function renderIssues(issues, raw) {
    const errs = issues.filter(i => i.type === 'error'), warns = issues.filter(i => i.type === 'warn' && !i.box), boxes = issues.filter(i => i.box);
    const b = $('badge'); b.textContent = errs.length; b.className = errs.length ? '' : 'zero';
    const row = (i, idx) => `<div class="issue ${i.type === 'warn' ? 'warn' : ''}" data-i="${idx}">
      <div>${esc(i.msg)}</div>${i.line ? `<div class="loc">${esc(i.file || '')}${i.file ? ' : ' : '行 '}${i.line}</div>` : ''}
      ${i.hint ? `<div class="loc" style="color:#0b6b3a">→ ${esc(i.hint)}</div>` : ''}${i.ctx ? `<pre>${esc(i.ctx)}</pre>` : ''}</div>`;
    const all = [...errs, ...warns, ...boxes];
    $('issues').innerHTML = (all.length ? '' : '<p style="color:#6a717b;padding:4px">エラー・警告はありません</p>') +
      all.slice(0, 200).map(row).join('');
    $('issues').onclick = e => {
      const el = e.target.closest('.issue'); if (!el) return;
      const it = all[+el.dataset.i];
      if (it.line) openFile(it.file || S.cur || S.main, it.line);
    };
    $('rawlog').textContent = raw || '';
  }

  // ====================== PDF 表示（pdf.js） ======================
  pdfjsLib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(new Blob([TeXUSBCore.store.texts.pdfworker], { type: 'text/javascript' }));

  function clearPdf() {
    try { S.pdfDoc && S.pdfDoc.destroy(); } catch (e) {}
    S.pdfDoc = null; S.pdfBytes = null;
    $('pages').innerHTML = ''; $('pdfEmpty').classList.remove('hidden'); $('pageInfo').textContent = '';
  }

  async function showPdf(bytes) {
    const old = S.pdfDoc;
    S.pdfBytes = bytes;
    S.pdfDoc = await pdfjsLib.getDocument({ data: bytes.slice(), isEvalSupported: false }).promise;
    await renderPdf(true);
    try { old && old.destroy(); } catch (e) {}
  }

  async function renderPdf(keepScroll) {
    const doc = S.pdfDoc; if (!doc) return;
    const gen = ++S.renderGen;
    const view = $('pdfview');
    const oldTop = view.scrollTop, oldH = Math.max(1, view.scrollHeight);
    const dpr = window.devicePixelRatio || 1;
    const avail = Math.max(200, view.clientWidth - 28);
    const box = document.createElement('div'); box.id = 'pages';
    const pages = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const v1 = page.getViewport({ scale: 1 });
      if (i === 1) S.fitScale = avail / v1.width;
      const scale = S.zoom === 'fit' ? avail / v1.width : S.zoom;
      const vp = page.getViewport({ scale: scale * dpr });
      const c = document.createElement('canvas');
      c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
      c.style.width = Math.floor(vp.width / dpr) + 'px'; c.style.height = Math.floor(vp.height / dpr) + 'px';
      box.appendChild(c); pages.push({ page, vp, c });
    }
    if (gen !== S.renderGen) return;
    $('zoomTxt').textContent = S.zoom === 'fit' ? '幅' : Math.round(S.zoom * 100) + '%';
    $('pageInfo').textContent = doc.numPages + ' ページ';
    // 見えている付近から先に描画
    const order = pages.map((p, i) => i);
    const ratio = keepScroll ? oldTop / oldH : 0;
    const first = Math.min(pages.length - 1, Math.floor(ratio * pages.length));
    order.sort((a, b) => Math.abs(a - first) - Math.abs(b - first));
    let swapped = false;
    for (let k = 0; k < order.length; k++) {
      const { page, vp, c } = pages[order[k]];
      await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
      if (gen !== S.renderGen) return;
      if (!swapped && (k >= 1 || k === order.length - 1)) {
        $('pages').replaceWith(box); swapped = true;
        $('pdfEmpty').classList.add('hidden');
        view.scrollTop = keepScroll ? ratio * view.scrollHeight : 0;
      }
    }
  }

  // ====================== UI 操作 ======================
  function showTab(t) {
    $('tabPdf').classList.toggle('on', t === 'pdf'); $('tabLog').classList.toggle('on', t === 'log');
    $('pdfview').classList.toggle('hidden', t !== 'pdf'); $('logview').classList.toggle('hidden', t !== 'log');
  }

  function wireUI() {
    $('compileBtn').onclick = () => saveAll().then(compile);
    $('guardChk').onchange = async () => {
      const on = $('guardChk').checked;
      if (!on && !confirm('インターネット接続チェックを OFF にしますか？\nOFF の間は、ネットにつながっていても停止しません。')) { $('guardChk').checked = true; return; }
      await setGuard(on, true);
    };
    $('lockOff').onclick = async () => {
      if (!confirm('ネット監視を OFF にして再開しますか？（ネットにつながったまま使えるようになります）')) return;
      try {
        const st = (await readJSON(S.lockRoot, 'settings.json')) || {};
        st.netGuard = false;
        await writeFile(S.lockRoot, 'settings.json', JSON.stringify(st, null, 2));
        S.root = S.lockRoot; await appendGuardLog('ロック画面からネット監視を OFF にしました');
      } catch (e) { alert('設定を保存できませんでした: ' + e.message); return; }
      location.reload();
    };
    $('tabPdf').onclick = () => showTab('pdf');
    $('tabLog').onclick = () => showTab('log');
    $('engineSel').onchange = async () => { S.engineName = $('engineSel').value; await saveProjectCfg(); compile(); };
    $('autoChk').onchange = () => { S.auto = $('autoChk').checked; S.settings.autoCompile = S.auto; saveSettings(); };
    $('projSel').onchange = () => openProject($('projSel').value);
    $('newProj').onclick = async () => {
      const n = (prompt('新しいプロジェクト名（フォルダ名）') || '').trim();
      if (!n) return; if (badName(n) || n.includes('/')) return alert('使えない文字が含まれています');
      if (await exists(S.projectsDir, n, 'dir')) return alert('同じ名前のプロジェクトがあります');
      await createProject(n, false); await refreshProjects(n); await openProject(n);
    };
    $('newFile').onclick = async () => {
      const n = (prompt('新しいファイル名（例: chapter1.tex, sections/intro.tex, refs.bib）') || '').trim();
      if (!n) return; if (badName(n)) return alert('使えない文字が含まれています');
      try { await fileAt(S.proj, n); return alert('同じ名前のファイルがあります'); } catch (e) {}
      await writeFile(S.proj, n, /\.tex$/i.test(n) ? '% ' + n + '\n' : '');
      await reloadTree(); openFile(n);
    };
    $('newDir').onclick = async () => {
      const n = (prompt('新しいフォルダ名（例: figures）') || '').trim();
      if (!n) return; if (badName(n)) return alert('使えない文字が含まれています');
      await dirAt(S.proj, n.split('/'), true); await reloadTree();
    };
    $('setMain').onclick = async () => {
      if (!S.cur || !/\.tex$/i.test(S.cur)) return alert('.tex ファイルを開いてから押してください');
      S.main = S.cur; await saveProjectCfg(); renderFiles(); $('curFile').textContent = S.cur + '（メイン）'; compile();
    };
    $('importBtn').onclick = () => $('importInput').click();
    $('importInput').onchange = async e => { await importFiles(Array.from(e.target.files)); e.target.value = ''; };
    const dz = $('side');
    dz.addEventListener('dragover', e => { e.preventDefault(); $('dropzone').classList.add('over'); });
    dz.addEventListener('dragleave', () => $('dropzone').classList.remove('over'));
    dz.addEventListener('drop', async e => {
      e.preventDefault(); $('dropzone').classList.remove('over');
      await importFiles(Array.from(e.dataTransfer.files));
    });
    $('files').onclick = e => {
      const el = e.target.closest('.f'); if (!el || el.dataset.kind !== 'file') return;
      openFile(el.dataset.path);
    };
    $('zoomIn').onclick = () => { S.zoom = Math.min(4, (S.zoom === 'fit' ? currentFit() : S.zoom) * 1.2); renderPdf(true); };
    $('zoomOut').onclick = () => { S.zoom = Math.max(0.25, (S.zoom === 'fit' ? currentFit() : S.zoom) / 1.2); renderPdf(true); };
    $('zoomFit').onclick = () => { S.zoom = 'fit'; renderPdf(true); };
    $('openPdf').onclick = () => {
      if (!S.pdfBytes) return;
      if (S.pdfUrl) URL.revokeObjectURL(S.pdfUrl);
      S.pdfUrl = URL.createObjectURL(new Blob([S.pdfBytes], { type: 'application/pdf' }));
      window.open(S.pdfUrl, '_blank');
    };
    let rt; window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => S.zoom === 'fit' && renderPdf(true), 250); });
    document.addEventListener('keydown', e => {
      if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'Enter')) { e.preventDefault(); saveAll().then(compile); }
    });
    window.addEventListener('beforeunload', e => { if (S.dirty.size && !S.locked) { saveAll(); e.preventDefault(); e.returnValue = ''; } });
    // 仕切りのドラッグ
    const drag = (gutter, apply) => gutter.addEventListener('mousedown', e => {
      e.preventDefault(); document.body.style.userSelect = 'none'; $('pdfview').style.pointerEvents = 'none';
      const mv = ev => apply(ev.clientX);
      const up = () => { removeEventListener('mousemove', mv); removeEventListener('mouseup', up); document.body.style.userSelect = ''; $('pdfview').style.pointerEvents = ''; if (S.zoom === 'fit') renderPdf(true); };
      addEventListener('mousemove', mv); addEventListener('mouseup', up);
    });
    drag($('g1'), x => document.documentElement.style.setProperty('--side', Math.max(120, Math.min(420, x)) + 'px'));
    drag($('g2'), x => document.documentElement.style.setProperty('--right', Math.max(240, Math.min(innerWidth - 360, innerWidth - x)) + 'px'));
  }

  const currentFit = () => S.fitScale || 1;

  async function importFiles(list) {
    if (!S.proj || !list.length) return;
    for (const f of list) {
      if (await exists(S.proj, f.name) && !confirm(f.name + ' は既にあります。上書きしますか？')) continue;
      await writeFile(S.proj, f.name, new Uint8Array(await f.arrayBuffer()));
      S.states.delete(f.name);
    }
    await reloadTree(); status(list.length + ' 個のファイルを取り込みました');
  }

  // ====================== 起動 ======================
  function bootMsg(msg, pct, sub) {
    if (!$('boot')) { if (msg && !S.engReady) status(msg); return; }
    if (msg) $('bootMsg').textContent = msg;
    if (pct !== undefined) $('bootBar').style.width = pct + '%';
    if (sub !== undefined) $('bootSub').textContent = sub;
  }

  async function pickRoot() {
    $('pickErr').textContent = '';
    let h;
    try { h = await window.showDirectoryPicker({ id: 'texusb-root', mode: 'readwrite' }); } catch (e) { return; }
    let ok = false;
    try { ok = await exists(await h.getDirectoryHandle('engine'), 'core.js'); } catch (e) {}
    if (!ok) { $('pickErr').textContent = '選んだフォルダに engine フォルダが見つかりません。USB 内の TeXUSB フォルダそのものを選んでください。'; return; }
    if ((await h.queryPermission({ mode: 'readwrite' })) !== 'granted' && (await h.requestPermission({ mode: 'readwrite' })) !== 'granted') {
      $('pickErr').textContent = '書き込みが許可されませんでした。'; return;
    }
    if (S.locked) return;
    S.root = h;
    S.projectsDir = await h.getDirectoryHandle('projects', { create: true });
    const st = await h.getDirectoryHandle('styles', { create: true });
    if (!(await exists(st, 'README.txt'))) await writeFile(st, 'README.txt', STYLES_README);
    S.settings = (await readJSON(h, 'settings.json')) || {};
    S.auto = !!S.settings.autoCompile; $('autoChk').checked = S.auto;
    S.guard = S.settings.netGuard !== false;
    $('guardChk').checked = S.guard;
    if (S.guard) {
      bootMsg('インターネット接続を確認しています…');
      if (await checkNet('起動時チェック')) return;
      scheduleCheck();
      await appendGuardLog('起動: インターネット未接続を確認');
    } else {
      setNet('off', 'ネット監視 OFF');
      await appendGuardLog('起動: ネット監視 OFF のまま起動');
    }
    let names = await refreshProjects();
    let name = names.includes(S.settings.lastProject) ? S.settings.lastProject : names[0];
    if (!name) { name = await createProject('sample', true); names = await refreshProjects(name); }
    ['projSel', 'newProj', 'engineSel', 'compileBtn', 'newFile', 'newDir', 'importBtn', 'setMain', 'guardChk'].forEach(id => ($(id).disabled = false));
    $('boot').remove();
    await openProject(name);
  }
  window.__texusbPickRoot = pickRoot;     // テスト用フック

  async function boot() {
    wireUI();
    setNet('busy', 'フォルダ選択後に確認');
    if (!window.showDirectoryPicker || !window.DecompressionStream || !window.WebAssembly) {
      bootMsg('このブラウザでは使えません。', 0, 'Google Chrome または Microsoft Edge でこの HTML ファイルを開いてください（USB への保存機能が必要です）。');
      return;
    }
    $('pickBox').classList.remove('hidden');
    $('pickBtn').onclick = pickRoot;
    bootMsg('TeX エンジンを読み込んでいます（初回は数十秒かかることがあります）…', 5);
    try {
      await TeXUSBCore.loadEngineData('engine/', (a, b) => bootMsg(null, 5 + (a / b) * 70, `データ読み込み ${a}/${b}`));
      if (S.locked) return;
      // pdf.js ワーカー（core.js の後に読み込まれたテキスト）
      S.eng = new TeXUSBCore.TeXEngine(TeXUSBCore.store, t => bootMsg(t, 85));
      await S.eng.start();
      if (S.locked) return;
      S.engReady = true;
      bootMsg('準備完了', 100, '');
      status('準備完了');
      if (S.wantCompile && S.proj) compile();
    } catch (e) {
      bootMsg('TeX エンジンの起動に失敗しました', 0, e.message + '（メモリ不足の場合は他のタブを閉じて再読み込みしてください）');
      status('TeX エンジンの起動に失敗: ' + e.message);
    }
  }

  boot();
})();

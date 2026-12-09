/* TeX USB core: data loading (file:// safe) and the TeX worker (BusyTeX / XeTeX + pdfTeX). */
(function () {
  'use strict';

  // ---------- data loading via <script> tags (works from file://) ----------
  const store = { meta: {}, parts: {}, bins: {}, texts: {} };
  window.__TEXUSB_META = (name, meta) => { store.meta[name] = meta; };
  window.__TEXUSB_PUSH = (name, i, b64) => { (store.parts[name] = store.parts[name] || [])[i] = b64ToBytes(b64); };
  window.__TEXUSB_BIN = (name, size, b64) => { store.bins[name] = { size, gz: b64ToBytes(b64) }; };
  window.__TEXUSB_TEXT = (name, text) => { store.texts[name] = text; };

  const B64 = new Uint8Array(256);
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.split('').forEach((c, i) => (B64[c.charCodeAt(0)] = i));
  function b64ToBytes(s) {
    if (typeof Uint8Array.fromBase64 === 'function') { try { return Uint8Array.fromBase64(s); } catch (e) { /* fall through */ } }
    let len = s.length, pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0;
    const out = new Uint8Array((len * 3) / 4 - pad);
    let o = 0, i = 0;
    for (; i + 4 <= len - (pad ? 4 : 0); i += 4) {
      const n = (B64[s.charCodeAt(i)] << 18) | (B64[s.charCodeAt(i + 1)] << 12) | (B64[s.charCodeAt(i + 2)] << 6) | B64[s.charCodeAt(i + 3)];
      out[o++] = n >> 16; out[o++] = (n >> 8) & 255; out[o++] = n & 255;
    }
    if (pad) {
      const n = (B64[s.charCodeAt(i)] << 18) | (B64[s.charCodeAt(i + 1)] << 12) | (B64[s.charCodeAt(i + 2)] << 6) | B64[s.charCodeAt(i + 3)];
      out[o++] = n >> 16; if (pad === 1) out[o++] = (n >> 8) & 255;
    }
    return out;
  }

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src; s.onload = () => { s.remove(); resolve(); };
      s.onerror = () => reject(new Error('読み込めません: ' + src));
      document.head.appendChild(s);
    });
  }

  async function loadEngineData(base, onProgress) {
    const steps = ['busytex-glue.js', 'busytex-wasm.js', 'texmf-index.js'];
    let done = 0;
    const total = () => steps.length + (store.meta.fs ? store.meta.fs.parts : 10);
    for (const f of steps) { await loadScript(base + f); onProgress && onProgress(++done, total()); }
    for (let i = 0; i < store.meta.fs.parts; i++) {
      await loadScript(base + 'texmf-' + String(i).padStart(2, '0') + '.js');
      onProgress && onProgress(++done, total());
    }
    return store;
  }

  // ---------- the worker (runs in a blob: Worker) ----------
  function workerMain() {
    let M = null, header = null, fmt = null, lsrBase = '';
    let cache = { key: null, files: [], bibSig: null };   // 前回の .aux 等（再実行回数を減らす）
    const CACHE_EXT = /\.(aux|toc|lof|lot|bbl|out|nav|snm|blg)$/i;
    const LSR = '/texmf/texmf-dist/ls-R';
    const HEADER_SIZE = 2 ** 26;
    const PROJECT = '/home/web_user/project';
    const USER_DIRS = {
      tex: '/texmf/texmf-dist/tex/latex/usb-user',
      ttf: '/texmf/texmf-dist/fonts/truetype/usb-user',
      otf: '/texmf/texmf-dist/fonts/opentype/usb-user',
      bst: '/texmf/texmf-dist/bibtex/bst/usb-user',
      bib: '/texmf/texmf-dist/bibtex/bib/usb-user',
    };
    let out = '';
    const post = (o, tr) => postMessage(o, tr || []);

    async function gunzip(parts, size) {
      const stream = new Blob(parts).stream().pipeThrough(new DecompressionStream('gzip'));
      const buf = new Uint8Array(size); let off = 0;
      const r = stream.getReader();
      for (;;) { const { done, value } = await r.read(); if (done) break; buf.set(value, off); off += value.length; }
      if (off !== size) throw new Error('展開サイズ不一致 ' + off + ' != ' + size);
      return buf;
    }

    function mkdirp(FS, p, made) {
      if (!p || p === '/' || made.has(p)) return;
      mkdirp(FS, p.slice(0, p.lastIndexOf('/')) || '/', made);
      try { FS.mkdir(p); } catch (e) { /* exists */ }
      made.add(p);
    }
    function rmrf(FS, p) {
      let st; try { st = FS.stat(p); } catch (e) { return; }
      if (FS.isDir(st.mode)) { for (const e of FS.readdir(p)) if (e !== '.' && e !== '..') rmrf(FS, p + '/' + e); FS.rmdir(p); }
      else FS.unlink(p);
    }

    async function init(m) {
      post({ type: 'status', text: 'エンジン準備中（展開）…' });
      importScripts(URL.createObjectURL(new Blob([m.glue], { type: 'text/javascript' })));
      const wasmBytes = await gunzip([m.wasmGz], m.wasmSize);
      const wasmModule = await WebAssembly.compile(wasmBytes);
      const img = await gunzip(m.fsParts, m.fsMeta.size);
      post({ type: 'status', text: 'エンジン準備中（ファイル配置）…' });
      const env = {
        TEXMFDIST: '/texlive/texmf-dist:/texmf/texmf-dist',
        TEXMFVAR: '/texlive/texmf-dist/texmf-var',
        TEXMFCNF: '/texlive/texmf-dist/web2c',
        TEXMFLOG: '/tmp/texmf.log',
        FONTCONFIG_PATH: '/etc/fonts',
        max_print_line: '2000', error_line: '254', half_error_line: '238',
      };
      const Module = {
        thisProgram: '/bin/busytex', noInitialRun: true,
        print: t => { out += t + '\n'; }, printErr: t => { out += t + '\n'; },
        instantiateWasm(imports, cb) { WebAssembly.instantiate(wasmModule, imports).then(inst => cb(inst)); return {}; },
        preRun: [() => {
          Object.assign(Module.ENV, env);
          const FS = Module.FS, made = new Set(['/']);
          for (const [p, off, size] of m.fsMeta.files) {
            mkdirp(FS, p.slice(0, p.lastIndexOf('/')), made);
            try { FS.unlink(p); } catch (e) {}
            FS.writeFile(p, img.subarray(off, off + size), { canOwn: true });
          }
          Object.values(USER_DIRS).forEach(d => mkdirp(FS, d, made));
          mkdirp(FS, PROJECT, made);
          mkdirp(FS, '/var/cache/fontconfig', made);
          lsrBase = m.fsMeta.lsr;
          FS.writeFile(LSR, lsrBase);
        }],
      };
      M = await self.busytex(Module);
      fmt = {
        xelatex: '/texlive/texmf-dist/texmf-var/web2c/xetex/xelatex.fmt',
        pdflatex: '/texlive/texmf-dist/texmf-var/web2c/pdftex/pdflatex.fmt',
      };
      header = Uint8Array.from(M.HEAPU8.subarray(0, HEADER_SIZE));
      post({ type: 'ready' });
    }

    function run(args) {
      out = '';
      let code;
      try { code = M.callMain(args); } catch (e) { code = (e && e.status !== undefined) ? e.status : -1; out += '\n[例外] ' + e; }
      try { M._flush_streams && M._flush_streams(); } catch (e) {}
      M.HEAPU8.fill(0); M.HEAPU8.set(header);
      return { code, out };
    }
    const read = (p, enc) => { try { return M.FS.readFile(p, enc ? { encoding: 'utf8' } : undefined); } catch (e) { return null; } };

    function writeTree(FS, root, files) {
      const made = new Set(['/']);
      for (const f of files) {
        const p = root + '/' + f.path;
        mkdirp(FS, p.slice(0, p.lastIndexOf('/')), made);
        FS.writeFile(p, f.data);
      }
    }

    function compile(m) {
      const FS = M.FS, t0 = Date.now();
      // project files
      try { FS.chdir('/'); } catch (e) {}
      rmrf(FS, PROJECT); FS.mkdir(PROJECT);
      writeTree(FS, PROJECT, m.files);
      if (cache.key === m.cacheKey) {
        const have = new Set(m.files.map(f => f.path));
        writeTree(FS, PROJECT, cache.files.filter(f => !have.has(f.path)));
      } else cache = { key: m.cacheKey, files: [], bibSig: null };
      // user styles from USB styles/ folder
      Object.values(USER_DIRS).forEach(d => { rmrf(FS, d); mkdirp(FS, d, new Set(['/'])); });
      const groups = { tex: [], ttf: [], otf: [], bst: [], bib: [] };
      for (const f of m.userFiles) {
        const ext = f.path.split('.').pop().toLowerCase();
        const g = ext === 'ttf' || ext === 'ttc' ? 'ttf' : ext === 'otf' ? 'otf' : ext === 'bst' ? 'bst' : ext === 'bib' ? 'bib' : 'tex';
        groups[g].push(f);
      }
      for (const g in groups) writeTree(FS, USER_DIRS[g], groups[g]);
      // extend kpathsea's ls-R with the user files (otherwise kpathsea would not see them)
      const dirs = {};
      for (const g in groups) for (const f of groups[g]) {
        const full = ('.' + USER_DIRS[g].slice('/texmf/texmf-dist'.length) + '/' + f.path).split('/');
        for (let k = 3; k < full.length; k++) {
          const d = full.slice(0, k).join('/');
          (dirs[d] = dirs[d] || new Set()).add(full[k]);
        }
      }
      let extra = '';
      for (const d in dirs) extra += '\n' + d + ':\n' + Array.from(dirs[d]).join('\n') + '\n';
      FS.writeFile(LSR, lsrBase + extra);

      const main = m.main;                       // e.g. "main.tex" or "chap/main.tex"
      const dir = main.includes('/') ? main.slice(0, main.lastIndexOf('/')) : '';
      const base = main.slice(main.lastIndexOf('/') + 1).replace(/\.tex$/i, '');
      FS.chdir(dir ? PROJECT + '/' + dir : PROJECT);
      const engine = m.engine === 'pdflatex' ? 'pdflatex' : 'xelatex';
      const texArgs = [engine, '--no-shell-escape', '--interaction=nonstopmode', '--file-line-error', '--fmt', fmt[engine]];
      if (engine === 'xelatex') texArgs.push('--no-pdf'); else texArgs.push('--output-format=pdf');
      texArgs.push(base + '.tex');

      const steps = [];
      const tex = () => { const t = Date.now(); const r = run(texArgs); steps.push({ cmd: engine, code: r.code, ms: Date.now() - t }); return r; };
      const hints = l => /(Rerun to get|Label\(s\) may have changed|Please rerun|Rerun LaTeX|There were undefined references|Citation .* undefined)/.test(l);
      const auxNow = () => read(base + '.aux', true) || '';
      let r = tex();
      let log = read(base + '.log', true) || r.out;
      let prevAux = null;
      const bibSig = () => {
        const a = auxNow().split('\n').filter(l => /^\\(citation|bibdata|bibstyle|abx@aux@cite)/.test(l)).join('\n');
        let s = a;
        for (const f of m.files.concat(m.userFiles)) if (/\.(bib|bst)$/i.test(f.path)) s += '\n#' + f.path + ':' + f.data.length + ':' + Array.from(f.data.subarray(0, 64)).join(',') + ':' + Array.from(f.data.subarray(-64)).join(',');
        return s;
      };
      if (/\\bibdata\{/.test(auxNow()) && (bibSig() !== cache.bibSig || !read(base + '.bbl'))) {
        const t = Date.now();
        const b = run(['bibtex8', '--8bit', base + '.aux']);
        steps.push({ cmd: 'bibtex8', code: b.code, ms: Date.now() - t });
        steps.blg = read(base + '.blg', true) || b.out;
        r = tex(); log = read(base + '.log', true) || r.out;
      }
      // 相互参照が落ち着くまで再実行（.aux が変化しなくなったら終了、最大 3 回）
      for (let i = 0; i < 3 && hints(log); i++) {
        const a = auxNow();
        if (prevAux !== null && a === prevAux) break;
        prevAux = a;
        r = tex(); log = read(base + '.log', true) || r.out;
      }
      let dvi = '';
      if (engine === 'xelatex' && read(base + '.xdv')) {
        const t = Date.now();
        const d = run(['xdvipdfmx', '-q', '-o', base + '.pdf', base + '.xdv']);
        steps.push({ cmd: 'xdvipdfmx', code: d.code, ms: Date.now() - t }); dvi = d.out;
      }
      // 次回用に .aux などを保存
      try {
        const keep = [];
        const walk = (abs, rel) => {
          for (const e of FS.readdir(abs)) {
            if (e === '.' || e === '..') continue;
            const st = FS.stat(abs + '/' + e);
            if (FS.isDir(st.mode)) walk(abs + '/' + e, rel + e + '/');
            else if (CACHE_EXT.test(e)) keep.push({ path: rel + e, data: FS.readFile(abs + '/' + e) });
          }
        };
        walk(PROJECT, '');
        cache.files = keep;
        cache.bibSig = /\\bibdata\{/.test(auxNow()) ? bibSig() : null;
      } catch (e) {}
      const pdf = read(base + '.pdf');
      const msg = { type: 'result', id: m.id, ok: !!pdf, log, dvi, blg: steps.blg || '', steps, ms: Date.now() - t0, pdf: pdf ? pdf.slice() : null };
      post(msg, msg.pdf ? [msg.pdf.buffer] : []);
    }

    onmessage = async e => {
      const m = e.data;
      try {
        if (m.type === 'init') await init(m);
        else if (m.type === 'compile') compile(m);
      } catch (err) {
        post({ type: 'error', id: m.id, message: String((err && err.stack) || err) });
      }
    };
  }

  // ---------- engine wrapper used by the page ----------
  class TeXEngine {
    constructor(store, onStatus) {
      this.store = store; this.onStatus = onStatus || (() => {});
      this.worker = null; this.ready = null; this.seq = 0; this.pending = new Map();
    }
    start() {
      const src = '(' + workerMain.toString() + ')();';
      const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
      this.worker = new Worker(url);
      this.ready = new Promise((resolve, reject) => {
        this.worker.onmessage = e => {
          const m = e.data;
          if (m.type === 'status') this.onStatus(m.text);
          else if (m.type === 'ready') resolve();
          else if (m.type === 'result' || m.type === 'error') {
            const p = this.pending.get(m.id);
            if (p) { this.pending.delete(m.id); m.type === 'result' ? p.resolve(m) : p.reject(new Error(m.message)); }
            else if (m.type === 'error') reject(new Error(m.message));
          }
        };
        this.worker.onerror = e => reject(new Error(e.message || 'worker error'));
      });
      const s = this.store;
      // copies (not transfers) so the worker can be restarted after a timeout
      this.worker.postMessage({ type: 'init', glue: s.texts.glue, wasmGz: s.bins.wasm.gz, wasmSize: s.bins.wasm.size, fsParts: s.parts.fs, fsMeta: s.meta.fs });
      return this.ready;
    }
    stop() {
      if (this.worker) this.worker.terminate();
      this.worker = null;
      for (const p of this.pending.values()) p.reject(new Error('停止しました'));
      this.pending.clear();
    }
    async compile(job, timeoutMs) {
      await this.ready;
      const id = ++this.seq;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          this.stop();
          reject(new Error('TIMEOUT'));
        }, timeoutMs || 180000);
        this.pending.set(id, { resolve: v => { clearTimeout(timer); resolve(v); }, reject: e => { clearTimeout(timer); reject(e); } });
        this.worker.postMessage(Object.assign({ type: 'compile', id }, job));
      });
    }
  }

  window.TeXUSBCore = { loadEngineData, TeXEngine, store };
})();

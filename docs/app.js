// Kilat Docs Interactive Controls & Zero-Dep Syntax Highlighter
function escapeHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

const LANG_KEYWORDS = {
  ts: new Set([
    'import', 'from', 'export', 'default', 'const', 'let', 'var', 'function', 'async', 'await',
    'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break', 'continue',
    'try', 'catch', 'finally', 'throw', 'new', 'class', 'extends', 'implements', 'interface',
    'type', 'enum', 'namespace', 'as', 'in', 'of', 'typeof', 'keyof', 'void', 'null',
    'undefined', 'true', 'false', 'this', 'super', 'static', 'readonly', 'private', 'public',
    'protected', 'satisfies', 'declare',
  ]),
  js: new Set([
    'import', 'from', 'export', 'default', 'const', 'let', 'var', 'function', 'async', 'await',
    'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break', 'continue',
    'try', 'catch', 'finally', 'throw', 'new', 'class', 'extends', 'typeof', 'void', 'null',
    'undefined', 'true', 'false', 'this', 'super', 'static', 'in', 'of',
  ]),
  go: new Set([
    'package', 'import', 'func', 'var', 'const', 'type', 'struct', 'interface', 'map', 'chan',
    'go', 'defer', 'return', 'if', 'else', 'for', 'range', 'switch', 'case', 'default',
    'break', 'continue', 'select', 'nil', 'true', 'false', 'err', 'make', 'new',
  ]),
  rust: new Set([
    'use', 'mod', 'pub', 'fn', 'let', 'mut', 'const', 'static', 'struct', 'enum', 'impl',
    'trait', 'type', 'where', 'for', 'in', 'loop', 'while', 'if', 'else', 'match', 'return',
    'async', 'await', 'move', 'ref', 'self', 'Self', 'super', 'crate', 'true', 'false', 'as',
  ]),
  python: new Set([
    'import', 'from', 'as', 'def', 'class', 'return', 'yield', 'async', 'await', 'if', 'elif',
    'else', 'for', 'while', 'in', 'not', 'and', 'or', 'is', 'try', 'except', 'finally',
    'raise', 'with', 'pass', 'break', 'continue', 'lambda', 'None', 'True', 'False', 'self',
  ]),
  bash: new Set([
    'bun', 'bunx', 'curl', 'git', 'cd', 'npm', 'npx', 'pnpm', 'export', 'echo', 'cat',
    'ls', 'mkdir', 'rm', 'cp', 'mv', 'docker', 'sudo', 'if', 'then', 'else', 'fi', 'for', 'do', 'done',
  ]),
  json: new Set(['true', 'false', 'null']),
};

const BUILTIN_TYPES = new Set([
  'Promise', 'Response', 'Request', 'Record', 'Array', 'Map', 'Set', 'Uint8Array', 'Error',
  'URL', 'Headers', 'Date', 'Buffer', 'String', 'Number', 'Boolean', 'Object', 'JSX',
  'HtmlEscapedString', 'Middleware', 'KilatJS', 'KilatContext', 'HTTPException', 'ProblemDetail',
  'MqttBroker', 'CoapRouter', 'ShadowStore', 'CborRpcServer', 'CborRpcClient', 'MemoryStore',
  'JobQueue', 'CronScheduler', 'McpServer', 'CircuitBreaker', 'Option', 'Result', 'Vec', 'VecDeque',
]);

function span(cls, text) {
  return `<span class="tok-${cls}">${escapeHtml(text)}</span>`;
}

function highlightCode(code, lang = 'ts') {
  const norm = (lang || 'ts').toLowerCase();
  if (norm === 'text' || norm === 'plain') {
    return escapeHtml(code);
  }

  if (norm === 'json') {
    const jsonRe = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}[\],:]/g;
    let out = '';
    let last = 0;
    let m;
    while ((m = jsonRe.exec(code)) !== null) {
      if (m.index > last) out += escapeHtml(code.slice(last, m.index));
      const [full, str, colon, kw] = m;
      if (str) {
        out += colon ? span('attr', str) + span('op', colon) : span('str', str);
      } else if (kw) {
        out += span('num', kw);
      } else if (/^-?\d/.test(full)) {
        out += span('num', full);
      } else {
        out += span('op', full);
      }
      last = jsonRe.lastIndex;
    }
    if (last < code.length) out += escapeHtml(code.slice(last));
    return out;
  }

  if (norm === 'bash' || norm === 'sh' || norm === 'shell') {
    const bashRe = /(#[^\n]*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(--?[a-zA-Z0-9_-]+)|\b(\d+(?:\.\d+)?)\b|\b([a-zA-Z_][a-zA-Z0-9_-]*)\b|([|&;><=]+)/g;
    const kw = LANG_KEYWORDS.bash;
    let out = '';
    let last = 0;
    let m;
    while ((m = bashRe.exec(code)) !== null) {
      if (m.index > last) out += escapeHtml(code.slice(last, m.index));
      const [, cmt, str, flag, num, ident, op] = m;
      if (cmt) out += span('cmt', cmt);
      else if (str) out += span('str', str);
      else if (flag) out += span('attr', flag);
      else if (num) out += span('num', num);
      else if (ident) out += kw.has(ident) ? span('kw', ident) : escapeHtml(ident);
      else if (op) out += span('op', op);
      last = bashRe.lastIndex;
    }
    if (last < code.length) out += escapeHtml(code.slice(last));
    return out;
  }

  const kwSet = LANG_KEYWORDS[norm] || LANG_KEYWORDS.ts;
  const hasHashCmt = norm === 'python';
  const tokenRe = hasHashCmt
    ? /(#[^\n]*|\/\*[\s\S]*?\*\/)|("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\b(0x[0-9a-fA-F_]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b|(\.[a-zA-Z_][a-zA-Z0-9_]*)|\b([a-zA-Z_][a-zA-Z0-9_]*)(?=\s*\()|\b([a-zA-Z_][a-zA-Z0-9_]*)\b|(=>|===|!==|==|!=|<=|>=|\?\?|\.\.\.|[+\-*/%=<>!&|^~?:]+)/g
    : /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\b(0x[0-9a-fA-F_]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b|(\.[a-zA-Z_][a-zA-Z0-9_]*)|\b([a-zA-Z_$][a-zA-Z0-9_$]*)(?=\s*\()|\b([a-zA-Z_$][a-zA-Z0-9_$]*)\b|(=>|===|!==|==|!=|<=|>=|\?\?|\.\.\.|[+\-*/%=<>!&|^~?:]+)/g;

  let out = '';
  let last = 0;
  let m;
  while ((m = tokenRe.exec(code)) !== null) {
    if (m.index > last) out += escapeHtml(code.slice(last, m.index));
    const [, cmt, str, num, dotProp, fnCall, ident, op] = m;
    if (cmt) {
      out += span('cmt', cmt);
    } else if (str) {
      out += span('str', str);
    } else if (num) {
      out += span('num', num);
    } else if (dotProp) {
      out += span('op', '.') + span('attr', dotProp.slice(1));
    } else if (fnCall) {
      if (kwSet.has(fnCall)) out += span('kw', fnCall);
      else if (BUILTIN_TYPES.has(fnCall) || /^[A-Z]/.test(fnCall)) out += span('type', fnCall);
      else out += span('fn', fnCall);
    } else if (ident) {
      if (kwSet.has(ident)) out += span('kw', ident);
      else if (BUILTIN_TYPES.has(ident) || /^[A-Z][a-zA-Z0-9_]*$/.test(ident)) out += span('type', ident);
      else out += escapeHtml(ident);
    } else if (op) {
      out += span('op', op);
    }
    last = tokenRe.lastIndex;
  }
  if (last < code.length) out += escapeHtml(code.slice(last));
  return out;
}

function detectLanguage(pre) {
  const explicit = pre.getAttribute('data-lang');
  if (explicit) return explicit.trim().toLowerCase();
  const wrap = pre.closest('.code-wrap');
  const head = wrap ? wrap.querySelector('.code-head span')?.textContent?.trim().toLowerCase() : '';
  if (!head) return 'ts';
  if (head.includes('layout') || head.endsWith('.txt')) return 'text';
  if (head.includes('terminal') || head.endsWith('.sh') || head.includes('bash')) return 'bash';
  if (head.endsWith('.json')) return 'json';
  if (head.endsWith('.go')) return 'go';
  if (head.endsWith('.rs')) return 'rust';
  if (head.endsWith('.py')) return 'python';
  if (head.endsWith('.js') || head.endsWith('.jsx') || head.endsWith('.mjs')) return 'js';
  return 'ts';
}

document.addEventListener('DOMContentLoaded', () => {
  // Syntax highlight all code blocks
  document.querySelectorAll('pre').forEach((pre) => {
    const lang = detectLanguage(pre);
    const rawCode = pre.textContent || '';
    pre.innerHTML = highlightCode(rawCode, lang);
  });

  // Copy buttons
  document.querySelectorAll('[data-copy]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const targetId = btn.getAttribute('data-copy');
      const el = targetId === 'prev' ? btn.previousElementSibling : document.getElementById(targetId);
      const text = el ? el.textContent.trim() : '';
      try {
        await navigator.clipboard.writeText(text);
        const orig = btn.textContent;
        btn.textContent = 'COPIED';
        btn.classList.add('copied');
        setTimeout(() => { btn.textContent = orig; btn.classList.remove('copied'); }, 1400);
      } catch {}
    });
  });

  // Tab groups
  document.querySelectorAll('[data-tabs]').forEach((group) => {
    const buttons = group.querySelectorAll('.tab-btn');
    const panels = group.querySelectorAll('.tab-panel');
    buttons.forEach((btn, idx) => {
      btn.addEventListener('click', () => {
        buttons.forEach((b) => b.classList.remove('active'));
        panels.forEach((p) => p.classList.remove('active'));
        btn.classList.add('active');
        if (panels[idx]) panels[idx].classList.add('active');
      });
    });
  });

  // Scrollspy for docs sidebar
  const sidebarLinks = Array.from(document.querySelectorAll('.docs-sidebar a[href^="#"]'));
  const docBlocks = sidebarLinks
    .map((a) => document.querySelector(a.getAttribute('href')))
    .filter(Boolean);

  if (sidebarLinks.length && docBlocks.length && 'IntersectionObserver' in window) {
    const setActive = (id) => {
      sidebarLinks.forEach((a) => {
        a.classList.toggle('active', a.getAttribute('href') === `#${id}`);
      });
    };
    setActive(docBlocks[0].id);

    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        if (visible.length > 0) {
          setActive(visible[0].target.id);
        }
      },
      { rootMargin: '-84px 0px -65% 0px', threshold: 0.05 }
    );
    docBlocks.forEach((block) => observer.observe(block));
  }
});

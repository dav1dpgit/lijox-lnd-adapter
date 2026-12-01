// 0.146.2 — the Console's text size, its inline styles and its grey class, read from console.js as written.
// The operator's phone, 2026-11-30: two text sizes in one table; every value in the pane's grey.
//   node console-style.test.js
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, 'console.js'), 'utf8');
const { CSP } = require('./console.js');
let fails = 0, n = 0; const check = (c, m) => { n++; if (!c) { fails++; console.log('FAIL · ' + m); } else console.log('  ok · ' + m); };
const count = (s) => src.split(s).length - 1;
// the "…" placeholder stands in the file as backslash-u-2-0-2-6 (it is inside the page's template string)
const DOTS = String.fromCharCode(92) + 'u2026';

// 1 — iPhone Safari enlarges text in a block wider than the screen unless the page says not to. Chrome does not, so no
//     browser check here can see that fault: this line is the check for it.
check(count('html{-webkit-text-size-adjust:100%;text-size-adjust:100%}') === 1, '1 the stylesheet tells the browser not to enlarge text (text-size-adjust: 100%)');
// 2 — the Console's own CSP refuses every style attribute, so none may be written
check(!/\sstyle=["']/.test(src), '2 console.js writes no style attribute');
check(!/setAttribute\(\s*['"]style/.test(src), '2 … and sets none from its script');
// 3 — the grey belongs to the placeholder, not to the pane (a pane that keeps it turns every value grey)
check(!/<div id="[a-z]+" class="dim">/.test(src), '3 no pane carries the grey class');
check(count('><div class="dim">' + DOTS + '</div></div>') === 22, '3 … the placeholder is grey by itself, in all 22 panes (' + count('><div class="dim">' + DOTS + '</div></div>') + ')');
// 4 — the CSP is not loosened to make a style apply
check(typeof CSP === 'string' && !/unsafe-inline/.test(CSP) && !/unsafe-hashes/.test(CSP) && /style-src 'sha256-[A-Za-z0-9+\/=]+'/.test(CSP), '4 the CSP has no unsafe-inline and no unsafe-hashes; the one stylesheet is named by its hash');
// 5 — every class the page now uses for a spacing or a size is in the stylesheet
for (const rule of ['.mt6{margin-top:6px}', '.mt8{margin-top:8px}', '.mt10{margin-top:10px}', '.mb6{margin-bottom:6px}', '.mb8{margin-bottom:8px}', '.ml8{margin-left:8px}', '.mono.f11{font-size:11px}', '.gap{margin:6px 0}'])
  check(count(rule) === 1, '5 the stylesheet has ' + rule);
for (const [cls, uses] of [['dim mb6', 3], ['dim gap', 3], ['mono f11', 1], ['mt10', 1], ['fa ml8', 1], ['mt8', 1], ['dim mt6', 2], ['dim mb8', 1], ['warn mt6', 1]])
  check(count('class="' + cls + '"') === uses, '5 class="' + cls + '" is used ' + uses + ' time' + (uses === 1 ? '' : 's') + ' (' + count('class="' + cls + '"') + ')');
check(count('<div class="gap">') === 1, '5 <div class="gap"> is used once');

console.log(fails ? ('\n' + fails + ' FAILED') : ('console-style: ' + n + ' passed, 0 failed'));
process.exit(fails ? 1 : 0);

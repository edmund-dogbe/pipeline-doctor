// Local test for Pipeline Doctor v3 (AI diagnosis). No network, no Anthropic API calls.
// Runs Trim and redact -> Find files -> Bundle context -> Validate diagnosis -> Telegram text,
// with GitHub responses from fixtures/github/ and hand-written mock "Diagnose" outputs.
//
// Usage (from the n8n folder):  node test/render-v3.js [workflow.json]

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const wf = JSON.parse(fs.readFileSync(process.argv[2] || path.join(root, 'pipeline-doctor.workflow.v3.json'), 'utf8'));
const node = name => { const n = wf.nodes.find(x => x.name === name); if (!n) throw new Error('missing node ' + name); return n; };

// ---------- n8n mocks ----------
function makeDollar(nodes) {
  return name => {
    const v = nodes[name];
    if (v === undefined) throw new Error(`mock has no node "${name}"`);
    const items = Array.isArray(v) ? v : [{ json: v }];
    return { first: () => items[0], all: () => items, item: items[0] };
  };
}
const items = arr => ({ first: () => arr[0], all: () => arr });
async function runCode(name, inputItems, nodes) {
  const fn = new Function('$input', '$', `return (async () => {\n${node(name).parameters.jsCode}\n})();`);
  return fn(items(inputItems), makeDollar(nodes));
}
function renderTemplate(param, $json, nodes) { // "=text {{ expr }} text" -> string
  const $ = makeDollar(nodes);
  return param.replace(/^=/, '').replace(/\{\{([\s\S]+?)\}\}/g, (_, expr) => String(new Function('$', '$json', `return (${expr});`)($, $json)));
}
function renderTelegram($json, nodes) {
  const expr = node('Telegram alert').parameters.text.replace(/^=\{\{\s*/, '').replace(/\s*\}\}\s*$/, '');
  return new Function('$', '$json', `return ${expr};`)(makeDollar(nodes), $json);
}

// ---------- checks ----------
const problems = [];
const check = (label, cond, detail) => { if (!cond) problems.push(`${label}: ${detail}`); };
function validateHtml(label, html) {
  check(label, html.length <= 3500, `message is ${html.length} chars`);
  const stack = [];
  for (const m of html.matchAll(/<\/?([a-z]+)[^>]*>/g)) {
    check(label, ['b', 'i', 'code', 'pre', 'a'].includes(m[1]), `unexpected tag ${m[0]}`);
    if (m[0].startsWith('</')) check(label, stack.pop() === m[1], `unbalanced ${m[0]}`); else stack.push(m[1]);
  }
  check(label, stack.length === 0, 'unclosed tags');
  const text = html.replace(/<\/?(b|i|code|pre|a)( href="[^"]*")?>/g, '');
  check(label, !/[<>]/.test(text), 'unescaped < or >');
  check(label, !/&(?!amp;|lt;|gt;|quot;)/.test(text), 'unescaped &');
  // Anything Telegram could auto-link must be inside <code>, <pre> or our own <a>
  const outside = html.replace(/<pre>[\s\S]*?<\/pre>|<code>[\s\S]*?<\/code>|<a [^>]*>[\s\S]*?<\/a>/g, ' ');
  const linky = outside.match(/\b[\w-]+(?:\.[\w-]+)*\.(?:py|pyi|md|sh|io|ai|dev|app|com|net|org|txt|ya?ml|json|toml|cfg|ini|js|ts|go|rs|rb|php|cs|kt|java|lock)\b/gi);
  check(label, !linky, `Telegram could auto-link: ${linky}`);
}

// ---------- pipeline ----------
const repo = 'edmund-dogbe/pipeline-doctor-demo';
const b64 = s => Buffer.from(s).toString('base64');
async function pipeline({ fixture, branch, step, diagnose, fetchOverride }) {
  const nodes = {
    Context: { repo, branch, workflow_name: 'CI', workflow_path: '.github/workflows/ci.yml', head_sha: 'abc123',
      run_url: `https://github.com/${repo}/actions/runs/46853315174` },
    'Pick failed job': { job_name: 'test', step_name: step },
  };
  const log = fs.readFileSync(path.join(root, 'fixtures', fixture + '.log'), 'utf8');
  nodes['Trim and redact'] = (await runCode('Trim and redact', [{ json: { data: log } }], nodes))[0].json;

  const tree = JSON.parse(fs.readFileSync(path.join(root, 'fixtures/github', fixture + '.tree.json'), 'utf8'));
  const found = await runCode('Find files', [{ json: tree }], nodes);
  nodes['Find files'] = found;

  // "Fetch files": one output item per requested path, errors stay in place (On Error: Continue)
  const contents = JSON.parse(fs.readFileSync(path.join(root, 'fixtures/github', fixture + '.contents.json'), 'utf8'));
  const fetched = found.map(f => {
    if (fetchOverride && f.json.path in fetchOverride) return { json: fetchOverride[f.json.path] };
    return { json: contents.find(c => c.path === f.json.path) || { error: { message: '404 Not Found' } } };
  });
  const bundle = (await runCode('Bundle context', fetched, nodes))[0].json;
  nodes['Bundle context'] = bundle;

  const prompt = renderTemplate(node('Diagnose').parameters.text, bundle, nodes);
  const validated = (await runCode('Validate diagnosis', [{ json: diagnose }], nodes))[0].json;
  const msg = renderTelegram(validated, nodes);
  return { trim: nodes['Trim and redact'], found: found.map(f => f.json.path), bundle, prompt, validated, msg };
}

// ---------- mocked "Diagnose" outputs ----------
const fixedCalc = 'def add(a, b):\n    return a + b\n';
const cases = [
  {
    title: 'A. pytest failure: fixable',
    fixture: 'pytest-failure', branch: 'break/failing-test', step: 'Run pytest -q',
    diagnose: { output: {
      category: 'test_failure', confidence: 0.95, fixable: true,
      root_cause: 'add() in app/calc.py subtracts instead of adding (`return a - b`), so test_add gets -1 instead of 5.',
      changes: [{ path: 'app/calc.py', new_content: fixedCalc }],
      explanation: 'Change `return a - b` to `return a + b` in app/calc.py. The test is correct and stays unchanged.',
    } },
    expect: { available: true, fixable: true, files: ['app/calc.py'], problems: 0 },
  },
  {
    title: 'B. flake8 failure: the model also changes a file that was not fetched',
    fixture: 'flake8-failure', branch: 'break/lint-error', step: 'Run flake8 app tests',
    fetchOverride: { 'requirements.txt': { error: { message: '404 Not Found' } } }, // a missing file must not stop the run
    diagnose: { output: {
      category: 'lint', confidence: 0.9, fixable: true,
      root_cause: 'app/calc.py imports os but never uses it, so flake8 reports F401.',
      changes: [
        { path: 'app/calc.py', new_content: 'def add(a, b):\n    return a + b\n' },
        { path: 'app/utils.py', new_content: '# tidy-up the model was not asked for\n' },
      ],
      explanation: 'Remove the unused `import os` line from app/calc.py.',
    } },
    expect: { available: true, fixable: true, files: ['app/calc.py'], problemIncludes: 'app/utils.py: that file was not fetched' },
  },
  {
    title: 'C. ModuleNotFoundError: the model says it needs a human',
    fixture: 'module-not-found', branch: 'break/missing-dep-plain', step: 'Run pytest -q',
    diagnose: { output: {
      category: 'dependency', confidence: 0.7, fixable: false, changes: [],
      root_cause: 'app/calc.py imports requests, but requests is not in requirements.txt, so pytest cannot import the module.',
      explanation: 'Add requests to requirements.txt if the code needs it, or delete the unused import. A person should choose, because nothing calls requests yet.',
    } },
    expect: { available: true, fixable: false, files: [], problems: 0 },
  },
  {
    title: 'D. pytest failure: the Diagnose step errors (e.g. API down)',
    fixture: 'pytest-failure', branch: 'break/failing-test', step: 'Run pytest -q',
    diagnose: { error: 'The service is receiving too many requests from you [429 rate_limit_error]' },
    expect: { available: false, fixable: false, files: [] },
  },
];

(async () => {
  for (const c of cases) {
    const r = await pipeline(c);
    const v = r.validated;
    check(c.title, v.diagnosis_available === c.expect.available, `diagnosis_available=${v.diagnosis_available}`);
    check(c.title, v.fixable === c.expect.fixable, `fixable=${v.fixable}`);
    check(c.title, JSON.stringify(v.changes.map(x => x.path)) === JSON.stringify(c.expect.files), `changes=${v.changes.map(x => x.path)}`);
    if ('problems' in c.expect) check(c.title, v.problems.length === c.expect.problems, `problems=${JSON.stringify(v.problems)}`);
    if (c.expect.problemIncludes) check(c.title, v.problems.some(p => p.includes(c.expect.problemIncludes)), `problems=${JSON.stringify(v.problems)}`);
    validateHtml(c.title, r.msg);
    console.log(`\n${'='.repeat(78)}\n${c.title}\n${'='.repeat(78)}`);
    console.log(`files picked: ${r.found.join(', ')} | missing: ${r.bundle.missing_files.join(', ') || 'none'} | prompt: ${r.prompt.length} chars`);
    console.log(`validate: fixable=${v.fixable} changes=[${v.changes.map(x => x.path)}] problems=${JSON.stringify(v.problems)}`);
    console.log(`message: ${r.msg.length} chars\n${'-'.repeat(78)}\n${r.msg}`);
  }

  // ---------- extra safety checks (not rendered) ----------
  console.log(`\n${'='.repeat(78)}\nExtra safety checks\n${'='.repeat(78)}`);
  const base = cases[0];
  const CI = Buffer.from(JSON.parse(fs.readFileSync(path.join(root, 'fixtures/github/pytest-failure.contents.json'), 'utf8')).find(f => f.path === '.github/workflows/ci.yml').content, 'base64').toString();
  const testFile = 'from app.calc import add\n\n\ndef test_add():\n    assert add(2, 3) == 5\n';
  const extra = [
    ['deleting the test is dropped', { changes: [{ path: 'tests/test_calc.py', new_content: 'from app.calc import add\n' }] }, 'weaken tests'],
    ['skipping the test is dropped', { changes: [{ path: 'tests/test_calc.py', new_content: 'import pytest\n' + testFile.replace('def test_add', '@pytest.mark.skip\ndef test_add') }] }, 'weaken tests'],
    ['gutting the CI workflow is dropped', { changes: [{ path: '.github/workflows/ci.yml', new_content: 'name: CI\non: [push]\n' }] }, 'weaken the CI workflow'],
    ['adding continue-on-error to CI is dropped', { changes: [{ path: '.github/workflows/ci.yml', new_content: CI.replace('run: pytest -q', 'run: pytest -q\n        continue-on-error: true') }] }, 'weaken the CI workflow'],
    ['confidence 0.55 is not auto-fixable', { confidence: 0.55, changes: [{ path: 'app/calc.py', new_content: fixedCalc }] }, 'below 60%'],
    ['a [REDACTED] marker is dropped', { changes: [{ path: 'app/calc.py', new_content: 'TOKEN = "[REDACTED]"\n' + fixedCalc }] }, 'redaction marker'],
    ['an unchanged file is dropped', { changes: [{ path: 'app/calc.py', new_content: 'def add(a, b):\n    return a - b\n' }] }, 'does not change anything'],
    ['category outside the enum becomes "other"', { category: 'typo' }, 'using "other"'],
  ];
  for (const [label, patch, expectProblem] of extra) {
    const d = { output: { ...base.diagnose.output, ...patch } };
    const r = await pipeline({ ...base, diagnose: d });
    const ok = r.validated.problems.some(p => p.includes(expectProblem));
    check(label, ok, `problems=${JSON.stringify(r.validated.problems)}`);
    if (patch.changes) check(label, r.validated.fixable === false, 'should not be fixable');
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}: ${r.validated.problems.find(p => p.includes(expectProblem)) || r.validated.problems}`);
  }
  // A truncated file can't be rewritten
  {
    const big = 'x = 1\n'.repeat(2000) + fixedCalc;
    const r = await pipeline({ ...base, fetchOverride: { 'app/calc.py': { type: 'file', encoding: 'base64', path: 'app/calc.py', content: b64(big) } } });
    const ok = r.validated.problems.some(p => p.includes('truncated')) && r.bundle.files_text.includes('TRUNCATED');
    check('truncated file', ok, JSON.stringify(r.validated.problems));
    console.log(`${ok ? 'ok  ' : 'FAIL'} a truncated file (12 KB) is marked TRUNCATED for the AI and its change is dropped`);
  }
  // Very long AI text + long log: still under 3,500 and diagnosis kept
  {
    const long = 'word '.repeat(600);
    const r = await pipeline({ ...base, diagnose: { output: { ...base.diagnose.output, root_cause: long, explanation: long } } });
    const ok = r.msg.length <= 3500 && r.msg.includes('🩺 Diagnosis') && r.msg.includes('[error] Process completed');
    check('long AI text', ok, `length ${r.msg.length}`);
    validateHtml('long AI text', r.msg);
    console.log(`${ok ? 'ok  ' : 'FAIL'} 3,000-char AI cause and fix -> message ${r.msg.length} chars, diagnosis and error line kept`);
  }
  // Prompt sanity: system message has no template braces; user prompt carries the files
  {
    const sys = node('Diagnose').parameters.messages.messageValues[0].message;
    const r = await pipeline(base);
    const ok = !/[{}]/.test(sys) && r.prompt.includes('===== FILE: app/calc.py =====') && r.prompt.includes('return a - b');
    check('prompt', ok, 'system prompt braces or missing file content');
    console.log(`${ok ? 'ok  ' : 'FAIL'} system prompt has no { } and the user prompt includes app/calc.py's real content (${r.prompt.length} chars)`);
  }

  console.log(`\n${problems.length ? 'FAILED CHECKS:\n- ' + problems.join('\n- ') : 'ALL CHECKS PASSED'}`);
  process.exit(problems.length ? 1 : 0);
})();

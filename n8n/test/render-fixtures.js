// Local test for the "Trim and redact" + "Telegram alert" nodes.
// Pulls the code straight out of the workflow file, runs it on the fixture logs with
// mocked n8n globals ($input, $, $json), and prints the Telegram message each would send.
//
// Usage (from the n8n folder):  node test/render-fixtures.js [workflow.json]

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const wfFile = process.argv[2] || path.join(root, 'pipeline-doctor.workflow.v2.json');
const wf = JSON.parse(fs.readFileSync(wfFile, 'utf8'));
const node = name => wf.nodes.find(n => n.name === name);

const trimCode = node('Trim and redact').parameters.jsCode;
const tgText = node('Telegram alert').parameters.text;
const tgExpr = tgText.replace(/^=\{\{\s*/, '').replace(/\s*\}\}\s*$/, '');

// ---- run the Code node the way n8n does: an async function body with n8n globals ----
async function runTrim(log, ctx, job) {
  const $input = { first: () => ({ json: { data: log } }), all: () => [{ json: { data: log } }] };
  const $ = name => {
    const data = { Context: ctx, 'Pick failed job': job }[name];
    if (!data) throw new Error(`No node called "${name}" in mock`);
    return { first: () => ({ json: data }), item: { json: data } };
  };
  const fn = new Function('$input', '$', `return (async () => {\n${trimCode}\n})();`);
  const out = await fn($input, $);
  return out[0].json;
}

// ---- evaluate the Telegram text expression with $json = Trim and redact's output ----
function renderTelegram(trimOut, ctx, job) {
  const $ = name => ({ item: { json: { Context: ctx, 'Pick failed job': job }[name] } });
  return new Function('$', '$json', `return ${tgExpr};`)($, trimOut);
}

// ---- checks ----
const problems = [];
function check(label, cond, detail) { if (!cond) problems.push(`${label}: ${detail}`); }

function validateTelegramHtml(label, html) {
  check(label, html.length <= 3500, `message is ${html.length} chars (limit 3500)`);
  const allowed = new Set(['b', 'i', 'code', 'pre', 'a']);
  const stack = [];
  for (const m of html.matchAll(/<\/?([a-z]+)[^>]*>/g)) {
    const [tag, name] = [m[0], m[1]];
    check(label, allowed.has(name), `unexpected tag ${tag}`);
    if (tag.startsWith('</')) check(label, stack.pop() === name, `unbalanced ${tag}`);
    else stack.push(name);
  }
  check(label, stack.length === 0, `unclosed tags: ${stack.join(',')}`);
  const text = html.replace(/<\/?(b|i|code|pre|a)( href="[^"]*")?>/g, '');
  check(label, !/[<>]/.test(text), 'raw < or > left in text (not escaped)');
  check(label, !/&(?!amp;|lt;|gt;|quot;)/.test(text), 'raw & left in text (not escaped)');
}

function validateTrim(label, out) {
  for (const k of ['error_summary', 'log_excerpt', 'failure_type']) check(label, typeof out[k] === 'string', `missing ${k}`);
  const types = ['pytest', 'flake8', 'dependency', 'syntax', 'workflow', 'unknown'];
  check(label, types.includes(out.failure_type), `bad failure_type ${out.failure_type}`);
  const summary = out.error_summary.split('\n');
  check(label, summary.length >= 1 && summary.length <= 5, `error_summary has ${summary.length} lines`);
  check(label, out.log_excerpt.split('\n').length <= 25, 'log_excerpt over 25 lines');
  const all = out.error_summary + '\n' + out.log_excerpt;
  check(label, !/\x1b|\[\d+(;\d+)*m|\b\d+;\d+m/.test(all), 'ANSI colour fragment left');
  for (const [what, re] of [
    ['pip download/install line', /^\s*(Collecting|Downloading|Installing collected|Successfully installed)/m],
    ['env: block', /^env:$|^\s+pythonLocation:/m], ['shell: line', /^shell: /m],
    ['##[group]/##[endgroup] marker', /##\[(end)?group\]/], ['[command] line', /^\[command\]/m],
    ['post-job cleanup', /Post job cleanup/], ['timestamp', /^\d{4}-\d{2}-\d{2}T/m],
  ]) check(label, !re.test(all), `${what} left in output`);
}

const ctxFor = branch => ({
  repo: 'edmund-dogbe/pipeline-doctor-demo', branch, workflow_name: 'CI',
  run_url: 'https://github.com/edmund-dogbe/pipeline-doctor-demo/actions/runs/46853315174',
});

const fixtures = [
  { file: 'pytest-failure.log', branch: 'break/failing-test', step: 'Run pytest -q', expectType: 'pytest', expectIn: 'FAILED tests/test_calc.py::test_add - assert -1 == 5' },
  { file: 'flake8-failure.log', branch: 'break/lint-error', step: 'Run flake8 app tests', expectType: 'flake8', expectIn: "app/calc.py:1:1: F401 'os' imported but unused" },
  { file: 'module-not-found.log', branch: 'break/missing-dep-plain', step: 'Run pytest -q', expectType: 'dependency', expectIn: "ModuleNotFoundError: No module named 'requests'" },
];

(async () => {
  for (const f of fixtures) {
    const log = fs.readFileSync(path.join(root, 'fixtures', f.file), 'utf8');
    const ctx = ctxFor(f.branch), job = { job_name: 'test', step_name: f.step };
    const out = await runTrim(log, ctx, job);
    validateTrim(f.file, out);
    check(f.file, out.failure_type === f.expectType, `failure_type ${out.failure_type}, expected ${f.expectType}`);
    check(f.file, out.error_summary.includes(f.expectIn), `error_summary missing "${f.expectIn}"`);
    const msg = renderTelegram(out, ctx, job);
    validateTelegramHtml(f.file, msg);
    console.log(`\n${'='.repeat(78)}\n${f.file}  →  ${msg.length} chars, type=${out.failure_type}\n${'='.repeat(78)}\n${msg}`);
  }

  // ---- edge cases ----
  console.log(`\n${'='.repeat(78)}\nEdge cases\n${'='.repeat(78)}`);
  const job = { job_name: 'test', step_name: 'Run pytest -q' };

  // a) Telegram-mangled colour fragments, HTML special chars and a secret
  const mangled = [
    '##[group]Run pytest -q', '36;1mpytest -q0m', '[36;1mpytest -q[0m', 'shell: /usr/bin/bash -e {0}', 'env:', '  FOO: bar', '##[endgroup]',
    'E       assert compare(a < b && c > d) == "x"', 'token=ghp_' + 'a'.repeat(36), 'Took 10m in total',
    '=========================== short test summary info ============================',
    'FAILED tests/test_x.py::test_lt - assert 1 < 0 & ok', '1 failed in 0.01s', '##[error]Process completed with exit code 1.',
  ].join('\n');
  const o1 = await runTrim(mangled, ctxFor('fix/<weird>&branch'), job);
  validateTrim('mangled', o1);
  check('mangled', !/ghp_a{36}/.test(o1.log_excerpt), 'GitHub token not redacted');
  check('mangled', o1.log_excerpt.includes('Took 10m in total'), 'real text "10m" was wrongly stripped');
  const m1 = renderTelegram(o1, ctxFor('fix/<weird>&branch'), job);
  validateTelegramHtml('mangled', m1);
  console.log('a) mangled colours + <>& + secret:', o1.log_excerpt.split('\n').join(' ⏎ '));
  console.log('   branch line renders as:', m1.split('\n')[1]);

  // b) very long log: must stay under 3,500 chars and keep the lines nearest the error
  const long = ['##[group]Run pytest -q', '##[endgroup]']
    .concat(Array.from({ length: 300 }, (_, i) => `line ${i} ` + 'x'.repeat(200)))
    .concat(['FINAL LINE BEFORE ERROR', '##[error]Process completed with exit code 1.']).join('\n');
  const o2 = await runTrim(long, ctxFor('main'), job);
  const m2 = renderTelegram(o2, ctxFor('main'), job);
  validateTelegramHtml('long', m2);
  check('long', m2.includes('FINAL LINE BEFORE ERROR') && m2.includes('[error] Process completed'), 'lines nearest the error were dropped');
  check('long', !m2.includes('line 275 '), 'top lines should have been truncated');
  console.log(`b) 300-line log → message ${m2.length} chars, kept lines ${(m2.match(/line \d+/g) || []).slice(0, 1)} … FINAL LINE BEFORE ERROR`);

  // c) no recognisable pattern → fallback = 3 lines before ##[error]
  const o3 = await runTrim(['##[group]Run ./deploy.sh', '##[endgroup]', 'step one', 'step two', 'step three', 'something odd happened', '##[error]Process completed with exit code 3.'].join('\n'), ctxFor('main'), { job_name: 'deploy', step_name: 'Deploy' });
  check('fallback', o3.error_summary === 'step two\nstep three\nsomething odd happened', `got ${JSON.stringify(o3.error_summary)}`);
  check('fallback', o3.failure_type === 'unknown', `type ${o3.failure_type}`);
  console.log('c) fallback summary:', JSON.stringify(o3.error_summary), '| type:', o3.failure_type, '| custom step name "Deploy" still focused on:', o3.log_excerpt.split('\n')[0]);

  console.log(`\n${problems.length ? 'FAILED CHECKS:\n- ' + problems.join('\n- ') : 'ALL CHECKS PASSED'}`);
  process.exit(problems.length ? 1 : 0);
})();

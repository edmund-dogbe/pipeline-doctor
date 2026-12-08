// Local test for Pipeline Doctor v4 (approve on Telegram -> fix PR -> verify on doctor/ branches).
// Runs the real v4 graph node by node: real Code, IF conditions, HTTP URLs and bodies, Telegram texts.
// GitHub is an in-memory fake, the approval tap is simulated, and nothing touches the network.
//
// Usage (from the n8n folder):  node test/render-v4.js [workflow.json] [--quiet]

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const args = process.argv.slice(2);
const QUIET = args.includes('--quiet');
const wfFile = args.find(a => !a.startsWith('--')) || path.join(root, 'pipeline-doctor.workflow.v4.json');
const wf = JSON.parse(fs.readFileSync(wfFile, 'utf8'));
const byName = Object.fromEntries(wf.nodes.map(n => [n.name, n]));

// ---------- a tiny n8n runner ----------
function evaluate(value, ctx) {
  if (Array.isArray(value)) return value.map(v => evaluate(v, ctx));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, evaluate(v, ctx)]));
  if (typeof value !== 'string' || !value.startsWith('=')) return value;
  const src = value.slice(1);
  const run = expr => new Function('$', '$json', '$execution', '$env', `return (${expr});`)(ctx.$, ctx.$json, ctx.$execution, ctx.$env);
  const whole = src.match(/^\{\{([\s\S]*)\}\}$/);
  if (whole && !whole[1].includes('}}')) return run(whole[1]);
  return src.replace(/\{\{([\s\S]+?)\}\}/g, (_, e) => String(run(e)));
}

function makeRunner(test) {
  const runData = {};
  const log = { http: [], telegram: [], path: [] };
  const loopState = {};
  const $ = name => {
    const runs = runData[name];
    if (!runs) throw new Error(`$('${name}') used before "${name}" ran`);
    const out = b => runs[runs.length - 1][b || 0] || [];
    return { first: b => out(b)[0], all: b => out(b), get item() { return out(0)[0]; } };
  };
  const $execution = { id: '901', resumeUrl: 'https://doctor.example.com/webhook-waiting/901?signature=tok123' };
  const $env = { TELEGRAM_CHAT_ID: '12345' };
  const ctxFor = item => ({ $, $json: item ? item.json : {}, $execution, $env });

  async function exec(name, items, from) {
    const node = byName[name];
    if (!node) throw new Error('no node ' + name);
    const p = node.parameters;
    switch (node.type) {
      case 'n8n-nodes-base.code': {
        const fn = new Function('$input', '$', `return (async () => {\n${p.jsCode}\n})();`);
        const out = await fn({ first: () => items[0], all: () => items }, $);
        return [out.map(i => ({ json: i.json }))];
      }
      case 'n8n-nodes-base.if': {
        const yes = [], no = [];
        for (const item of items) {
          const ok = p.conditions.conditions.every(c => {
            const left = evaluate(c.leftValue, ctxFor(item));
            const right = evaluate(c.rightValue, ctxFor(item));
            const { type, operation } = c.operator;
            if (type === 'boolean') return operation === 'true' ? left === true : left === false;
            if (type === 'number' && operation === 'equals') return Number(left) === Number(right);
            if (type === 'string' && operation === 'equals') return String(left) === String(right);
            throw new Error('runner does not know operator ' + JSON.stringify(c.operator));
          });
          (ok ? yes : no).push(item);
        }
        return [yes, no];
      }
      case 'n8n-nodes-base.httpRequest': {
        const out = [];
        for (const item of items) {
          const e = evaluate(p, ctxFor(item));
          const query = Object.fromEntries(((e.queryParameters || {}).parameters || []).map(q => [q.name, q.value]));
          const req = { node: name, method: e.method || 'GET', url: e.url, query, body: e.sendBody ? e.jsonBody : undefined };
          log.http.push(req);
          const res = test.github.handle(req);
          if (!res) throw new Error(`unexpected HTTP call from "${name}": ${req.method} ${req.url}`);
          out.push({ json: { statusCode: res.status, headers: {}, body: res.body } });
        }
        return [out];
      }
      case 'n8n-nodes-base.telegram': {
        const out = [];
        for (const item of items) {
          const e = evaluate(p, ctxFor(item));
          const buttons = e.replyMarkup === 'inlineKeyboard'
            ? e.inlineKeyboard.rows.flatMap(r => r.row.buttons.map(b => ({ text: b.text, url: b.additionalFields.url }))) : [];
          log.telegram.push({ node: name, text: e.text, buttons, parse_mode: e.additionalFields.parse_mode });
          out.push({ json: { ok: true, result: { message_id: log.telegram.length } } });
        }
        return [out];
      }
      case 'n8n-nodes-base.wait': {
        const tap = test.tap ? test.tap(log) : null; // null = nobody tapped for 24 hours
        if (!tap) return [items];                     // timeout: n8n continues with the Wait node's input
        return [[{ json: { headers: {}, params: {}, query: tap, body: {} } }]];
      }
      case 'n8n-nodes-base.splitInBatches': {
        const size = p.batchSize || 1;
        let s = loopState[name];
        if (!s) s = loopState[name] = { queue: items.slice(), done: [] }; // first call: fill the queue
        else s.done.push(...items);                                       // loop-back: collect results
        if (s.queue.length) return [[], s.queue.splice(0, size)];
        return [s.done, []];
      }
      default:
        throw new Error(`runner can't execute ${node.type} ("${name}")`);
    }
  }

  async function run(name, items, from) {
    log.path.push(name);
    if (log.path.length > 500) throw new Error('runaway loop');
    const outputs = await exec(name, items, from);
    (runData[name] = runData[name] || []).push(outputs);
    const conns = ((wf.connections[name] || {}).main) || [];
    for (let i = 0; i < conns.length; i++) {
      const out = outputs[i] || [];
      if (!out.length) continue;
      for (const t of conns[i] || []) await run(t.node, out, name);
    }
  }
  const seed = (name, json) => { runData[name] = [[[{ json }]]]; };
  const fanOut = async (name) => { // run everything connected to an already-seeded node
    const out = runData[name][0][0];
    for (const t of (wf.connections[name].main[0] || [])) await run(t.node, out, name);
  };
  return { run, seed, fanOut, log, runData };
}

// ---------- an in-memory GitHub ----------
const REPO = 'edmund-dogbe/pipeline-doctor-demo';
const API = 'https://api.github.com/repos/' + REPO;
function fakeGitHub({ files = {}, branches = {}, prs = [], forbid = [], failRef = null, failPr = null } = {}) {
  let n = 0;
  const sha = () => 'sha' + (++n).toString().padStart(4, '0');
  const state = { files: {}, branches: {}, prs: prs.slice(), commits: [] };
  // files: { "main-sha": { "app/calc.py": "content" } }; branches: { "doctor/fix-1": { sha, message } }
  for (const [commit, tree] of Object.entries(files)) state.files[commit] = Object.fromEntries(Object.entries(tree).map(([p, c]) => [p, { content: c, sha: 'blob-' + p }]));
  for (const [b, v] of Object.entries(branches)) state.branches[b] = { ...v };
  const dec = s => s.split('/').map(decodeURIComponent).join('/');
  return {
    state,
    handle(req) {
      const u = req.url;
      let m;
      if (req.method === 'GET' && (m = u.match(/^.+\/git\/ref\/heads\/(.+)$/))) {
        const b = dec(m[1]);
        return state.branches[b] ? { status: 200, body: { ref: 'refs/heads/' + b, object: { sha: state.branches[b].sha } } }
          : { status: 404, body: { message: 'Not Found' } };
      }
      if (req.method === 'POST' && u === API + '/git/refs') {
        if (typeof req.body !== 'object') throw new Error('create ref body is not an object');
        if (failRef) return failRef;
        const b = req.body.ref.replace(/^refs\/heads\//, '');
        if (state.branches[b]) return { status: 422, body: { message: 'Reference already exists' } };
        state.branches[b] = { sha: req.body.sha, message: '(failing commit)' };
        state.files[req.body.sha] = state.files[req.body.sha] || {};
        return { status: 201, body: { ref: req.body.ref } };
      }
      if ((m = u.match(/^.+\/contents\/(.+)$/))) {
        const p = dec(m[1]);
        if (req.method === 'GET') {
          const b = state.branches[req.query.ref];
          const f = b && (state.files[b.sha] || {})[p];
          return f ? { status: 200, body: { path: p, sha: f.sha, type: 'file' } } : { status: 404, body: { message: 'Not Found' } };
        }
        if (req.method === 'PUT') {
          if (typeof req.body !== 'object') throw new Error('PUT body is not an object');
          if (forbid.some(f => p.startsWith(f))) return { status: 403, body: { message: 'Resource not accessible by personal access token' } };
          const b = state.branches[req.body.branch];
          if (!b) return { status: 404, body: { message: 'Branch not found' } };
          const tree = { ...(state.files[b.sha] || {}) };
          const cur = tree[p];
          if (cur && req.body.sha !== cur.sha) return { status: 409, body: { message: `${p} does not match ${req.body.sha}` } };
          if (!cur && req.body.sha) return { status: 422, body: { message: 'sha given for a new file' } };
          const content = Buffer.from(req.body.content, 'base64').toString('utf8');
          tree[p] = { content, sha: 'blob-' + sha() };
          const commit = sha();
          state.files[commit] = tree;
          state.branches[req.body.branch] = { sha: commit, message: req.body.message };
          state.commits.push({ path: p, branch: req.body.branch, message: req.body.message, content, newFile: !cur });
          return { status: cur ? 200 : 201, body: { commit: { sha: commit } } };
        }
      }
      if (req.method === 'POST' && u === API + '/pulls') {
        if (typeof req.body !== 'object') throw new Error('PR body is not an object');
        if (failPr) return failPr;
        const pr = { number: 40 + state.prs.length, html_url: `https://github.com/${REPO}/pull/${40 + state.prs.length}`,
          title: req.body.title, head: req.body.head, base: req.body.base, body: req.body.body };
        state.prs.push(pr);
        return { status: 201, body: pr };
      }
      if (req.method === 'GET' && u === API + '/pulls') {
        const head = String(req.query.head || '').split(':').pop();
        return { status: 200, body: state.prs.filter(p => p.head === head) };
      }
      if (req.method === 'GET' && (m = u.match(/^.+\/branches\/(.+)$/))) {
        const b = state.branches[dec(m[1])];
        return b ? { status: 200, body: { name: dec(m[1]), commit: { sha: b.sha, commit: { message: b.message } } } }
          : { status: 404, body: { message: 'Branch not found' } };
      }
      return null;
    },
  };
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
  const outside = html.replace(/<pre>[\s\S]*?<\/pre>|<code>[\s\S]*?<\/code>|<a [^>]*>[\s\S]*?<\/a>/g, ' ');
  const linky = outside.match(/\b[\w-]+(?:\.[\w-]+)*\.(?:py|pyi|md|sh|io|ai|dev|app|com|net|org|txt|ya?ml|json|toml|cfg|ini|js|ts|go|rs|rb|php|cs|kt|java|lock)\b/gi);
  check(label, !linky, `Telegram could auto-link: ${linky}`);
}
const writes = log => log.http.filter(r => r.method !== 'GET');
const show = (label, log) => {
  if (QUIET) return;
  console.log(`\n================ ${label} ================`);
  for (const m of log.telegram) {
    console.log(`--- [${m.node}]${m.buttons.length ? '  buttons: ' + m.buttons.map(b => `[${b.text}] -> ${b.url}`).join('  ') : ''}`);
    console.log(m.text);
  }
};

// ---------- scenarios ----------
const RUN_ID = 46853315174;
const CALC_BROKEN = 'def add(a, b):\n    return a - b\n';
const CALC_FIXED = 'def add(a, b):\n    return a + b\n';
const ctx = (over = {}) => ({
  action: 'completed', repo: REPO, run_id: RUN_ID, run_url: `https://github.com/${REPO}/actions/runs/${RUN_ID}`,
  workflow_name: 'CI', workflow_path: '.github/workflows/ci.yml', branch: 'break/failing-test', head_sha: 'base0001',
  conclusion: 'failure', event: 'push', is_fork: false, is_doctor_branch: false, ...over,
});
const diagnosis = (over = {}) => ({
  error_summary: 'FAILED tests/test_calc.py::test_add - assert -1 == 5',
  log_excerpt: '>       assert add(2, 3) == 5\nE       assert -1 == 5',
  failure_type: 'pytest', step_name: 'Run pytest -q', missing_files: [], diagnosis_available: true,
  category: 'test_failure', confidence: 0.97, fixable: true,
  root_cause: 'The add function in app/calc.py subtracts its arguments instead of adding them, so add(2, 3) returns -1 and test_add fails.',
  explanation: 'Change `a - b` to `a + b` in app/calc.py. The test is correct and the implementation was wrong.',
  changes: [{ path: 'app/calc.py', new_content: CALC_FIXED }], problems: [], ...over,
});
const baseFiles = { base0001: { 'app/calc.py': CALC_BROKEN, 'requirements.txt': 'pytest\nflake8\n',
  '.github/workflows/ci.yml': 'name: CI\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: pytest -q\n' } };

async function alertFlow({ label, c = ctx(), d = diagnosis(), github = fakeGitHub({ files: baseFiles }), tap }) {
  const r = makeRunner({ github, tap });
  r.seed('Context', c);
  r.seed('Pick failed job', { job_name: 'test', step_name: d.step_name });
  r.seed('Validate diagnosis', d);
  await r.run('Telegram alert', [{ json: d }], 'Validate diagnosis');
  r.log.telegram.forEach((m, i) => validateHtml(`${label} msg ${i + 1}`, m.text));
  show(label, r.log);
  return { ...r, github };
}
async function contextFlow({ label, c, github }) {
  const r = makeRunner({ github });
  r.seed('Context', c);
  await r.fanOut('Context');
  r.log.telegram.forEach((m, i) => validateHtml(`${label} msg ${i + 1}`, m.text));
  show(label, r.log);
  return { ...r, github };
}
const approve = () => ({ approved: 'true' });
const BRANCH = 'doctor/fix-' + RUN_ID;

(async () => {
  // Static checks on the workflow file
  for (const n of wf.nodes) {
    const jb = n.parameters && n.parameters.jsonBody;
    if (jb !== undefined) check('static', /^=\{\{[\s\S]*\}\}$/.test(jb) && !/^=\{\{\s*["']?\s*\{\s*"/.test(jb), `"${n.name}" jsonBody is not a JS expression: ${jb}`);
  }
  check('static', byName['Commit loop'].parameters.batchSize === 1, 'Commit loop batch size is not 1');
  check('static', byName['Wait for approval'].parameters.resumeAmount === 24 && byName['Wait for approval'].parameters.resumeUnit === 'hours', 'approval does not expire after 24 hours');
  const tele = wf.nodes.filter(n => n.type === 'n8n-nodes-base.telegram');
  for (const n of tele) check('static', n.parameters.additionalFields.parse_mode === 'HTML' && n.credentials.telegramApi, `"${n.name}" is not HTML or has no credential`);
  for (const n of wf.nodes.filter(n => n.type === 'n8n-nodes-base.httpRequest' && n.name !== 'Download logs'))
    check('static', n.credentials && n.credentials.httpHeaderAuth, `"${n.name}" has no GitHub credential`);

  // A. Happy path: approve, two existing files, one commit each, then a PR
  {
    const d = diagnosis({ category: 'dependency', root_cause: 'app/calc.py imports "requests" but requirements.txt does not list it, so test collection fails.',
      explanation: 'Add requests to requirements.txt and keep add() correct.',
      changes: [{ path: 'app/calc.py', new_content: 'import requests\n\n\n' + CALC_FIXED }, { path: 'requirements.txt', new_content: 'pytest\nflake8\nrequests\n' }] });
    const r = await alertFlow({ label: 'A. happy path (approve, 2 files)', d, tap: approve });
    const w = writes(r.log);
    check('A', w.map(x => x.method + ' ' + x.url.replace(API, '')).join(' | ') ===
      `POST /git/refs | PUT /contents/app/calc.py | PUT /contents/requirements.txt | POST /pulls`, 'unexpected write sequence: ' + w.map(x => x.method + ' ' + x.url).join(' | '));
    const seq = r.log.http.map(x => x.node).filter(n => ['Get file SHA', 'Commit file'].includes(n)).join(',');
    check('A', seq === 'Get file SHA,Commit file,Get file SHA,Commit file', 'files were not committed one at a time: ' + seq);
    const ref = w[0].body;
    check('A', ref.ref === 'refs/heads/' + BRANCH && ref.sha === 'base0001', 'branch not created from head_sha: ' + JSON.stringify(ref));
    const put = w[1].body;
    check('A', put.sha === 'blob-app/calc.py' && put.branch === BRANCH, 'PUT missing the existing file sha or branch');
    const msg = put.message;
    check('A', /^fix\(ci\): .{1,60} \[pipeline-doctor\]$/.test(msg) && msg.includes('"requests"'), 'bad commit message: ' + msg);
    const pr = w[3].body;
    check('A', pr.head === BRANCH && pr.base === 'break/failing-test', 'PR head/base wrong');
    for (const s of ['**Cause:**', '**Fix:**', '**Confidence:** 97%', '`dependency`', '- `app/calc.py`', '- `requirements.txt`', ctx().run_url,
      'Approved on Telegram. Review before merging: this PR is never auto-merged.'])
      check('A', pr.body.includes(s), 'PR body is missing ' + s);
    check('A', r.github.state.commits.length === 2 && r.github.state.files[r.github.state.branches[BRANCH].sha]['requirements.txt'].content.includes('requests'), 'fix not on the branch');
    const [alert, ask, done] = r.log.telegram;
    check('A', r.log.telegram.length === 3, `expected 3 messages, got ${r.log.telegram.length}`);
    check('A', alert.text.includes('approve or decline it in the next message'), 'alert does not point at the approval');
    check('A', ask.buttons.length === 2 && ask.buttons[0].url === 'https://doctor.example.com/webhook-waiting/901?signature=tok123&approved=true' &&
      ask.buttons[1].url.endsWith('&approved=false'), 'approval buttons wrong: ' + JSON.stringify(ask.buttons));
    check('A', ask.text.includes('<pre>import requests') && ask.text.includes('Expires in 24 hours'), 'approval preview missing');
    check('A', done.text.includes('Fix PR opened') && done.text.includes('/pull/40'), 'no PR link in the result');
    if (!QUIET) console.log('\n--- PR body (Markdown) ---\n' + pr.body + '\n--- commit message ---\n' + msg);
  }

  // B. Declined
  {
    const r = await alertFlow({ label: 'B. declined', tap: () => ({ approved: 'false' }) });
    check('B', writes(r.log).length === 0 && r.log.http.length === 0, 'GitHub was called after a decline');
    check('B', r.log.telegram[2] && r.log.telegram[2].text === '❌ Fix declined, no changes made', 'wrong decline text');
  }

  // C. Expired (nobody taps for 24 hours)
  {
    const r = await alertFlow({ label: 'C. expired', tap: null });
    check('C', r.log.http.length === 0, 'GitHub was called after expiry');
    check('C', r.log.telegram[2] && r.log.telegram[2].text === '⌛ Approval expired, no changes made', 'wrong expiry text');
  }

  // D. New file: "Get file SHA" answers 404, so the PUT must not send a sha
  {
    const github = fakeGitHub({ files: { base0001: { ...baseFiles.base0001 } } });
    delete github.state.files.base0001['app/calc.py'];
    const r = await alertFlow({ label: 'D. new file (404 on Get file SHA)', github, tap: approve });
    const put = writes(r.log).find(x => x.method === 'PUT');
    check('D', put && !('sha' in put.body), 'PUT for a new file sent a sha');
    check('D', r.github.state.commits[0] && r.github.state.commits[0].newFile, 'file was not created');
    check('D', r.log.telegram[2].text.includes('Fix PR opened'), 'no PR after creating a new file');
  }

  // E. 403 on a workflow file: workflow files go first, nothing else is committed, no PR, clear message
  {
    const d = diagnosis({ category: 'config', root_cause: 'The CI workflow runs pytest before installing requirements.',
      changes: [{ path: 'app/calc.py', new_content: CALC_FIXED },
        { path: '.github/workflows/ci.yml', new_content: 'name: CI\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: pip install -r requirements.txt\n      - run: pytest -q\n' }] });
    const r = await alertFlow({ label: 'E. 403 on a workflow file', d, github: fakeGitHub({ files: baseFiles, forbid: ['.github/workflows/'] }), tap: approve });
    const puts = writes(r.log).filter(x => x.method === 'PUT').map(x => x.url.replace(API + '/contents/', ''));
    check('E', puts.join(',') === '.github/workflows/ci.yml', 'workflow file was not tried first, or other files were committed: ' + puts);
    check('E', !writes(r.log).some(x => x.url === API + '/pulls'), 'a PR was opened after a failed commit');
    const t = r.log.telegram[2] ? r.log.telegram[2].text : '';
    check('E', t.includes('403') && t.includes('Workflows: Read and write') && t.includes('No pull request was opened') && t.includes('Nothing was committed'), 'unclear 403 message');
  }

  // F. Branch already exists (second approval for the same run): no new branch, commits or PR
  {
    const existingPr = [{ number: 38, html_url: `https://github.com/${REPO}/pull/38`, head: BRANCH, title: 'fix(ci): earlier' }];
    const r = await alertFlow({ label: 'F. branch already exists', github: fakeGitHub({ files: baseFiles, branches: { [BRANCH]: { sha: 'x1', message: 'm' } }, prs: existingPr }), tap: approve });
    check('F', writes(r.log).length === 0, 'wrote to GitHub although the branch exists: ' + writes(r.log).map(x => x.method + ' ' + x.url));
    check('F', r.log.telegram[2] && r.log.telegram[2].text.includes('already exists') && r.log.telegram[2].text.includes('/pull/38'), 'no link to the existing PR');
    const r2 = await alertFlow({ label: 'F2. branch exists, no PR', github: fakeGitHub({ files: baseFiles, branches: { [BRANCH]: { sha: 'x1', message: 'm' } } }), tap: approve });
    check('F2', writes(r2.log).length === 0 && r2.log.telegram[2].text.includes('Delete the branch'), 'wrong text without a PR');
  }

  // G. Doctor branch: success on the doctor's latest commit -> "Fix verified"
  const doctorGitHub = () => fakeGitHub({ branches: { [BRANCH]: { sha: 'fix0002', message: 'fix(ci): add requests [pipeline-doctor]' } },
    prs: [{ number: 40, html_url: `https://github.com/${REPO}/pull/40`, head: BRANCH }] });
  const doctorCtx = over => ctx({ branch: BRANCH, is_doctor_branch: true, head_sha: 'fix0002', run_id: 46900000001,
    run_url: `https://github.com/${REPO}/actions/runs/46900000001`, ...over });
  {
    const r = await contextFlow({ label: 'G. doctor branch: success', c: doctorCtx({ conclusion: 'success' }), github: doctorGitHub() });
    check('G', r.log.telegram.length === 1 && r.log.telegram[0].text === `✅ Fix verified: CI is green on <code>${BRANCH}</code>. PR: <a href="https://github.com/${REPO}/pull/40">#40</a>`, 'wrong verified text');
  }
  // H. Doctor branch: failure -> hand over, and never diagnose or offer a fix
  {
    const r = await contextFlow({ label: 'H. doctor branch: still fails', c: doctorCtx({ conclusion: 'failure' }), github: doctorGitHub() });
    check('H', r.log.telegram.length === 1 && r.log.telegram[0].text.startsWith(`❌ The doctor's fix on <code>${BRANCH}</code> still fails. Over to you: <a href="https://github.com/${REPO}/actions/runs/46900000001">`), 'wrong still-fails text');
    check('H', !r.log.path.includes('List jobs') && !r.log.path.includes('Ask approval'), 'a doctor/ failure went into diagnosis');
  }
  // I. Stale run (created the branch at the failing commit, then the fix landed): stay quiet
  {
    const r = await contextFlow({ label: 'I. doctor branch: superseded run', c: doctorCtx({ conclusion: 'failure', head_sha: 'base0001' }), github: doctorGitHub() });
    check('I', r.log.telegram.length === 0, 'reported a superseded run');
  }
  // J. pull_request run on the doctor branch: no duplicate message
  {
    const r = await contextFlow({ label: 'J. doctor branch: pull_request event', c: doctorCtx({ conclusion: 'success', event: 'pull_request' }), github: doctorGitHub() });
    check('J', r.log.telegram.length === 0 && r.log.http.length === 0, 'acted on a pull_request run');
  }
  // K. Not fixable: alert only, no approval
  {
    const r = await alertFlow({ label: 'K. not fixable', d: diagnosis({ fixable: false, changes: [] }), tap: approve });
    check('K', r.log.telegram.length === 1 && !r.log.path.includes('Ask approval'), 'offered a fix for an unfixable diagnosis');
  }
  // L. Creating the branch fails (token without Contents write)
  {
    const r = await alertFlow({ label: 'L. branch creation 403', github: fakeGitHub({ files: baseFiles, failRef: { status: 403, body: { message: 'Resource not accessible by personal access token' } } }), tap: approve });
    check('L', r.log.telegram[2].text.includes("Couldn't create branch") && r.log.telegram[2].text.includes('Contents: Read and write'), 'unclear branch failure');
    check('L', !writes(r.log).some(x => x.method === 'PUT'), 'committed without a branch');
  }
  // M. PR creation fails
  {
    const r = await alertFlow({ label: 'M. PR creation 422', github: fakeGitHub({ files: baseFiles, failPr: { status: 422, body: { message: 'Validation Failed', errors: [{ message: 'A pull request already exists' }] } } }), tap: approve });
    check('M', r.log.telegram[2].text.includes('opening the pull request failed') && r.log.telegram[2].text.includes('/compare/'), 'unclear PR failure');
  }
  // N. Big fix: many long files still fit in one Telegram message
  {
    const big = Array.from({ length: 6 }, (_, i) => ({ path: `app/module_${i}.py`, new_content: ('x = "<tag> & stuff"\n').repeat(200) }));
    const files = { base0001: Object.fromEntries(big.map(f => [f.path, 'old\n'])) };
    const r = await alertFlow({ label: 'N. six long files', d: diagnosis({ changes: big }), github: fakeGitHub({ files }), tap: null });
    check('N', r.log.telegram[1].text.length <= 3500, 'approval message too long');
    if (!QUIET) console.log(`(approval message length: ${r.log.telegram[1].text.length})`);
  }

  console.log(problems.length ? '\nPROBLEMS:\n' + problems.join('\n') : '\nALL CHECKS PASSED');
  process.exit(problems.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

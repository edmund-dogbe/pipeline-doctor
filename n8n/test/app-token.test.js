// Unit test for the "Get installation token" Code node (GitHub App auth) in v5.
// Generates THROWAWAY RSA keys with openssl in a temp folder (deleted at the end); never uses a real key.
// The token endpoint is mocked: nothing is sent to GitHub.
//
// Usage (from the n8n folder):  node test/app-token.test.js [workflow.json]

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const wf = JSON.parse(fs.readFileSync(process.argv[2] || path.join(root, 'pipeline-doctor.workflow.v5.json'), 'utf8'));
const nodeCode = name => wf.nodes.find(n => n.name === name).parameters.jsCode;

// ---------- throwaway keys ----------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-app-token-'));
const genKey = (file, traditional) => {
  execFileSync('openssl', ['genrsa', ...(traditional ? ['-traditional'] : []), '-out', path.join(tmp, file), '2048'], { stdio: 'ignore' });
  return fs.readFileSync(path.join(tmp, file), 'utf8');
};
const pkcs1 = genKey('pkcs1.pem', true);   // "BEGIN RSA PRIVATE KEY", the format GitHub gives you
const pkcs8 = genKey('pkcs8.pem', false);  // "BEGIN PRIVATE KEY"
const other = genKey('other.pem', true);   // an unrelated key, to prove the signature check means something
fs.rmSync(tmp, { recursive: true, force: true });
const pub = pem => crypto.createPublicKey(pem);
const b64 = s => Buffer.from(s).toString('base64');

// ---------- run the node ----------
const ctx = (over = {}) => ({ action: 'completed', repo: 'octo-org/widgets', installation_id: 777, ...over });
async function runNode(name, { context = ctx(), env = {}, respond } = {}) {
  const requests = [];
  const logs = [];
  const helpers = {
    async httpRequest(opts) {
      requests.push(opts);
      return respond ? respond(opts) : { statusCode: 201, body: { token: 'test-installation-token', expires_at: '2026-12-08T17:00:00Z' } };
    },
  };
  const $ = n => { if (n !== 'Context') throw new Error('unexpected $(' + n + ')'); return { first: () => ({ json: context }) }; };
  const $env = { GITHUB_APP_ID: '123456', GITHUB_APP_PRIVATE_KEY_B64: b64(pkcs1), ALLOWED_INSTALLATION_IDS: '777', ...env };
  const realLog = console.log, realErr = console.error;
  console.log = (...a) => logs.push(a.join(' ')); console.error = (...a) => logs.push(a.join(' '));
  try {
    const fn = new Function('$', '$env', '$input', 'require', `return (async () => {\n${nodeCode(name)}\n})();`);
    const out = await fn.call({ helpers }, $, $env, { first: () => ({ json: context }), all: () => [{ json: context }] }, require);
    return { out, requests, logs };
  } catch (error) {
    return { error, requests, logs };
  } finally {
    console.log = realLog; console.error = realErr;
  }
}
const decode = jwt => {
  const [h, p, s] = jwt.split('.');
  const dec = x => JSON.parse(Buffer.from(x.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  return { header: dec(h), payload: dec(p), signed: h + '.' + p, sig: Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64'), raw: [h, p, s] };
};

const problems = [];
const check = (label, cond, detail) => { if (!cond) problems.push(`${label}: ${detail}`); };

(async () => {
  for (const name of ['Get installation token', 'Refresh installation token']) {
    check('static', nodeCode(name) === nodeCode('Get installation token'), `"${name}" code differs from "Get installation token"`);
  }

  // 1. Happy path, PKCS#1 key (GitHub's format)
  {
    const t0 = Math.floor(Date.now() / 1000);
    const r = await runNode('Get installation token');
    check('happy', !r.error, 'threw: ' + (r.error && r.error.message));
    const req = r.requests[0] || {};
    check('happy', r.requests.length === 1 && req.method === 'POST' &&
      req.url === 'https://api.github.com/app/installations/777/access_tokens', 'wrong request: ' + req.method + ' ' + req.url);
    check('happy', req.headers && req.headers.Accept === 'application/vnd.github+json' && req.headers['X-GitHub-Api-Version'] === '2022-11-28', 'missing GitHub headers');
    check('happy', JSON.stringify(req.body) === JSON.stringify({ repositories: ['widgets'] }), 'token not limited to the repo: ' + JSON.stringify(req.body));
    const jwt = String((req.headers || {}).Authorization || '').replace(/^Bearer /, '');
    const d = decode(jwt);
    check('jwt', d.raw.every(x => /^[A-Za-z0-9_-]+$/.test(x)), 'not base64url (padding or + /)');
    check('jwt', d.header.alg === 'RS256' && d.header.typ === 'JWT', 'header ' + JSON.stringify(d.header));
    check('jwt', d.payload.iss === 123456, 'iss ' + JSON.stringify(d.payload.iss));
    check('jwt', Math.abs(d.payload.iat - (t0 - 60)) <= 2, `iat ${d.payload.iat} is not now - 60 (${t0 - 60})`);
    check('jwt', Math.abs(d.payload.exp - (t0 + 540)) <= 2, `exp ${d.payload.exp} is not now + 540 (${t0 + 540})`);
    check('jwt', d.payload.exp - d.payload.iat === 600, 'lifetime is not 10 minutes');
    check('jwt', Object.keys(d.payload).sort().join() === 'exp,iat,iss', 'unexpected claims ' + Object.keys(d.payload));
    check('jwt', crypto.verify('RSA-SHA256', Buffer.from(d.signed), pub(pkcs1), d.sig), 'signature does not verify with the app key');
    check('jwt', !crypto.verify('RSA-SHA256', Buffer.from(d.signed), pub(other), d.sig), 'signature verifies with an unrelated key');
    const json = r.out && r.out[0] && r.out[0].json;
    check('happy', json && Object.keys(json).sort().join() === 'expires_at,installation_id,token' &&
      json.token === 'test-installation-token' && json.expires_at === '2026-12-08T17:00:00Z', 'output ' + JSON.stringify(json));
    check('happy', r.logs.length === 0, 'the node logged something: ' + r.logs.join(' | '));
    console.log('JWT header :', JSON.stringify(d.header));
    console.log('JWT payload:', JSON.stringify(d.payload), `(now ${t0}: iat = now - ${t0 - d.payload.iat}, exp = now + ${d.payload.exp - t0})`);
    console.log('JWT signature verifies with the throwaway key:', crypto.verify('RSA-SHA256', Buffer.from(d.signed), pub(pkcs1), d.sig));
  }
  // 2. PKCS#8 key also works; a non-numeric iss (Client ID) stays a string
  {
    const r = await runNode('Get installation token', { env: { GITHUB_APP_PRIVATE_KEY_B64: b64(pkcs8), GITHUB_APP_ID: 'Iv23liExampleClientId' } });
    const d = decode(String(r.requests[0].headers.Authorization).replace(/^Bearer /, ''));
    check('pkcs8', !r.error && crypto.verify('RSA-SHA256', Buffer.from(d.signed), pub(pkcs8), d.sig), 'PKCS#8 key failed');
    check('pkcs8', d.payload.iss === 'Iv23liExampleClientId', 'client-id iss changed: ' + d.payload.iss);
  }
  // 3. Allowlist: other installation, no installation, spaces in the list
  {
    let r = await runNode('Get installation token', { context: ctx({ installation_id: 999 }) });
    check('allowlist', !r.error && Array.isArray(r.out) && r.out.length === 0 && r.requests.length === 0, 'did not drop another installation silently');
    r = await runNode('Get installation token', { context: ctx({ installation_id: null }) });
    check('allowlist', !r.error && r.out.length === 0 && r.requests.length === 0, 'did not drop an event without installation (repo webhook)');
    r = await runNode('Get installation token', { env: { ALLOWED_INSTALLATION_IDS: ' 111 , 777,222 ' } });
    check('allowlist', !r.error && r.out.length === 1, 'list with spaces not parsed');
    r = await runNode('Get installation token', { env: { ALLOWED_INSTALLATION_IDS: '' } });
    check('allowlist', r.error && /ALLOWED_INSTALLATION_IDS is not set/.test(r.error.message) && r.requests.length === 0, 'unset allowlist should fail loudly');
  }
  // 4. Only "completed" events need a token
  {
    const r = await runNode('Get installation token', { context: ctx({ action: 'in_progress' }) });
    check('completed', !r.error && r.out.length === 0 && r.requests.length === 0, 'minted a token for an in_progress event');
  }
  // 5. Errors are clear and never contain the JWT or the key
  {
    let jwt = '';
    const r = await runNode('Get installation token', { respond: o => { jwt = o.headers.Authorization; return { statusCode: 401, body: { message: 'A JSON web token could not be decoded' } }; } });
    const msg = r.error ? r.error.message : '';
    check('error', /HTTP 401/.test(msg) && /could not be decoded/.test(msg), 'unclear error: ' + msg);
    check('error', !msg.includes(jwt.replace('Bearer ', '')) && !msg.includes('PRIVATE KEY') && !msg.includes(b64(pkcs1).slice(0, 40)), 'error leaks the JWT or key');
    const bad = await runNode('Get installation token', { env: { GITHUB_APP_PRIVATE_KEY_B64: b64('not a key') } });
    check('error', bad.error && /not a valid base64-encoded PEM/.test(bad.error.message) && bad.requests.length === 0, 'bad key not reported clearly');
    const noId = await runNode('Get installation token', { env: { GITHUB_APP_ID: '' } });
    check('error', noId.error && /GITHUB_APP_ID/.test(noId.error.message), 'missing app id not reported');
    console.log('Example error (401):', msg);
  }

  console.log(problems.length ? '\nPROBLEMS:\n' + problems.join('\n') : '\nALL CHECKS PASSED');
  process.exit(problems.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

# Pipeline Doctor

**When a GitHub Actions run fails, Pipeline Doctor sends you a Telegram message saying what broke, why, and how to fix it. Tap ✅, and it opens a pull request with the fix and checks that CI passes.**

It runs on a small server you own: [n8n](https://n8n.io) on AWS EC2, set up with Terraform and Docker. An AI model reads the failed job's log and the relevant files from your repository, then suggests a fix. Claude is the default, but you can use OpenAI, Gemini, Mistral, a self-hosted model through Ollama, or any chat model n8n supports. See [docs/models.md](docs/models.md).

```
🔴 CI failed · my-app
🌿 Branch: feature/totals
⚙️ CI → test → Run pytest -q
🏷️ Type: pytest

❌ What failed
• FAILED tests/test_calc.py::test_add - assert -1 == 5

📄 Key log lines
>       assert add(2, 3) == 5
E       assert -1 == 5
...

🩺 Diagnosis (97% confident · test_failure)
Cause: The add function in app/calc.py subtracts its arguments instead of adding them.
Fix: Change a - b to a + b in app/calc.py. The test is correct and the implementation was wrong.
Files: app/calc.py
✅ Auto-fix available: approve or decline it in the next message

🔗 Open the run on GitHub
```

```
🛠️ Approve this fix?            [✅ Create fix PR]  [❌ Decline]
📝 app/calc.py
def add(a, b):
    return a + b
```

```
🔧 Fix PR opened: #12 fix(ci): The add function in app/calc.py subtracts… [pipeline-doctor]
✅ Fix verified: CI is green on doctor/fix-46853315174. PR: #12
```

## Features

- **Fast alerts.** You get a message a few seconds after a run fails.
- **Short, readable logs.** The alert shows only the lines that matter. Colour codes, setup noise and timestamps are stripped out.
- **Secrets redacted.** Tokens, keys and passwords are removed from the log before it is sent to Telegram or the AI.
- **AI diagnosis with the model you choose.** It gives the root cause, a category, a confidence score and a suggested fix. You can use Claude, OpenAI, Gemini, a self-hosted model and more.
- **Checked suggestions.** A fix is dropped if it touches files the AI never saw, deletes or skips tests, or weakens your CI.
- **One-tap fixes, never auto-merged.**
  - You see a preview of each changed file and tap **✅ Create fix PR**.
  - Pipeline Doctor opens a pull request into the failing branch. You review and merge it yourself.
  - If nobody answers within 24 hours, the offer expires.
- **Checks its own work.** When CI finishes on the fix branch, you hear whether the fix passed. A fix that still fails is handed back to you, never retried in a loop.
- **Signed webhooks only.** Requests without a valid GitHub signature are ignored.
- **GitHub App authentication.** Short-lived, repository-scoped installation tokens replace a long-lived personal access token.
- **Locked-down server.** It has no SSH. Only the webhook paths are public, and the n8n editor is reached through an AWS SSM tunnel.

## How it works

```mermaid
flowchart LR
    A[GitHub Actions run fails] -->|signed GitHub App webhook| B[n8n on EC2]
    B --> C[Download the failed job's log]
    C --> D[Trim and redact the log]
    D --> E[Fetch related repo files]
    E --> F[AI model diagnoses]
    F --> G[Validate the suggestion]
    G --> H[Telegram alert]
    H --> I{You approve?}
    I -- yes --> J[Pull request with the fix]
    J --> K[CI result on the fix branch]
    I -- no or 24 h pass --> L[No changes made]
```

[docs/how-it-works.md](docs/how-it-works.md) covers each step in detail.

## Get started

You need an AWS account, a domain name, a GitHub repository that uses Actions, a GitHub App you create for it (the guide shows how), a Telegram account, and an API key for an AI provider (Anthropic by default) or your own model server. Setup takes about an hour.

**👉 Follow [docs/setup.md](docs/setup.md)**

Want a model other than Claude? See [docs/models.md](docs/models.md).

Something not working? See [docs/troubleshooting.md](docs/troubleshooting.md).

## Cost

| Item | Approximate cost |
|---|---|
| EC2 `t4g.small`, 20 GB disk and a public IP (us-east-1, on-demand) | about $17 a month |
| AI diagnosis | a few cents per failed run with a hosted model (it depends on the model); free with your own model server |
| Telegram, n8n, Caddy | free |

These are AWS on-demand prices at the time of writing. Check current pricing for your region.

## Repository layout

```
terraform/       AWS server: EC2, Elastic IP, security group, IAM role for SSM, S3 bucket for backups
docker/          docker-compose.yml, Caddyfile, .env.example and backup.sh for the server
n8n/             The n8n workflow to import, plus local tests and log fixtures
examples/        A tiny Python repo you can use to try Pipeline Doctor
docs/            Setup, choosing a model, how it works, troubleshooting
```

Import **`n8n/pipeline-doctor.workflow.v5.json`**. It uses a GitHub App rather than a personal access token. The older files in `n8n/` are earlier versions of the workflow:

- `pipeline-doctor.workflow.v4.json` uses a GitHub personal access token.
- `pipeline-doctor.workflow.v3.json` adds the AI diagnosis, but has no approval or pull requests.
- `pipeline-doctor.workflow.v2.json` sends alerts without the AI diagnosis.
- `pipeline-doctor-phase4.json` is the first working version.

## Development

The workflow can be tested locally with Node.js 18 or later and the `openssl` command from OpenSSL 3 or later, which the GitHub App tests use to make throwaway keys. The tests make no network calls:

- They use saved logs and GitHub responses.
- The AI model is mocked.
- GitHub writes go to an in-memory fake.

```bash
cd n8n
node test/app-token.test.js                                # GitHub App JWT and installation-token handling
node test/render-v5.js                                     # approval, fix PR, doctor/ branches: runs the real v5 graph
node test/render-v3.js pipeline-doctor.workflow.v5.json   # file selection, AI validation, alert formatting
node test/render-fixtures.js                              # log trimming and redaction
```

`render-v5.js` prints every Telegram message and the pull request description for each scenario. Add `--quiet` to see only the result.

To add a test case, save a real failed job log in `n8n/fixtures/`.

## Roadmap

- [x] Telegram alerts with a trimmed, redacted log
- [x] AI diagnosis with suggestions checked against safety rules
- [x] Approve a fix from Telegram
- [x] Open a pull request with the approved fix
- [x] Report whether CI passes on the fix

## Contributing

Issues and pull requests are welcome. Please run the tests in `n8n/test/` before opening a pull request, and never commit `.env` files or Terraform state.

## License

[MIT](LICENSE)

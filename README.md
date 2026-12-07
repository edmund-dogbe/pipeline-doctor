# Pipeline Doctor

**When a GitHub Actions run fails, Pipeline Doctor sends you a Telegram message saying what broke, why, and how to fix it.**

It runs on a small server you own: [n8n](https://n8n.io) on AWS EC2, set up with Terraform and Docker. Claude reads the failed job's log and the relevant files from your repository, then suggests a fix.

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
✅ Auto-fix available

🔗 Open the run on GitHub
```

## Features

- **Fast alerts.** You get a message a few seconds after a run fails.
- **Short, readable logs.** The alert shows only the lines that matter. Colour codes, setup noise and timestamps are stripped out.
- **Secrets redacted.** Tokens, keys and passwords are removed from the log before it is sent to Telegram or the AI.
- **AI diagnosis.** Claude gives the root cause, a category, a confidence score and a suggested fix.
- **Checked suggestions.** A fix is dropped if it touches files the AI never saw, deletes or skips tests, or weakens your CI.
- **Signed webhooks only.** Requests without a valid GitHub signature are ignored.
- **Locked-down server.** It has no SSH. Only the webhook paths are public, and the n8n editor is reached through an AWS SSM tunnel.

## How it works

```mermaid
flowchart LR
    A[GitHub Actions run fails] -->|signed webhook| B[n8n on EC2]
    B --> C[Download the failed job's log]
    C --> D[Trim and redact the log]
    D --> E[Fetch related repo files]
    E --> F[Claude diagnoses]
    F --> G[Validate the suggestion]
    G --> H[Telegram alert]
```

[docs/how-it-works.md](docs/how-it-works.md) covers each step in detail.

## Get started

You need an AWS account, a domain name, a GitHub repository that uses Actions, a Telegram account and an Anthropic API key. Setup takes about an hour.

**👉 Follow [docs/setup.md](docs/setup.md)**

Something not working? See [docs/troubleshooting.md](docs/troubleshooting.md).

## Cost

| Item | Approximate cost |
|---|---|
| EC2 `t4g.small`, 20 GB disk and a public IP (us-east-1, on-demand) | about $17 a month |
| Claude diagnosis | a few cents per failed run |
| Telegram, n8n, Caddy | free |

These are AWS on-demand prices at the time of writing. Check current pricing for your region.

## Repository layout

```
terraform/       AWS server: EC2, Elastic IP, security group, IAM role for SSM, S3 bucket for backups
docker/          docker-compose.yml, Caddyfile and .env.example for the server
n8n/             The n8n workflow to import, plus local tests and log fixtures
examples/        A tiny Python repo you can use to try Pipeline Doctor
docs/            Setup, how it works, troubleshooting
```

Import **`n8n/pipeline-doctor.workflow.v3.json`**. The older files in `n8n/` are earlier versions of the workflow:

- `pipeline-doctor.workflow.v2.json` sends alerts without the AI diagnosis.
- `pipeline-doctor-phase4.json` is the first working version.

## Development

The workflow's code nodes can be tested locally with Node.js 18 or later. The tests use saved logs and GitHub responses. They make no network calls, and the Anthropic API is mocked.

```bash
cd n8n
node test/render-v3.js        # current workflow: file selection, AI validation, Telegram formatting
node test/render-fixtures.js  # v2 workflow: log trimming and redaction
```

To add a test case, save a real failed job log in `n8n/fixtures/`.

## Roadmap

- [x] Telegram alerts with a trimmed, redacted log
- [x] AI diagnosis with suggestions checked against safety rules
- [ ] Approve a fix from Telegram
- [ ] Open a pull request with the approved fix

## Contributing

Issues and pull requests are welcome. Please run the tests in `n8n/test/` before opening a pull request, and never commit `.env` files or Terraform state.

## License

[MIT](LICENSE)

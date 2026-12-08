# Troubleshooting

Start in two places:

- **GitHub:** **GitHub App settings → Advanced → Recent deliveries** shows what the App sent and what came back. (Repository webhooks apply only to a legacy v4 installation.)
- **n8n:** the **Executions** tab (through the SSM tunnel). Click a run, then click any node to see its input, its output or its error.

## GitHub shows a failed delivery

| What you see | Cause | Fix |
|---|---|---|
| **404** | The workflow isn't published. Saving only creates a draft. | Open the workflow and click **Publish**. |
| **404** | Wrong webhook URL in the GitHub App settings. | It must be `https://<your domain>/webhook/pipeline-doctor`. |
| **Timeout** or **connection refused** | DNS doesn't point at the server yet, or the stack isn't running. | `nslookup <your domain>` should return the server's IP. On the server, run `docker compose ps`. |
| **SSL error** | Caddy couldn't get a certificate. | Port 80 must be reachable and DNS must be correct. Check `docker compose logs caddy`. |

## The delivery shows 200, but no Telegram message arrives

A 200 only means n8n received the event. Open **Executions** and find the run.

| What you see | Cause | Fix |
|---|---|---|
| No execution at all | The run succeeded, came from a fork, or the event wasn't "completed". This is expected. | Only completed, failed runs from your own repository produce alerts. |
| **Verify signature**: "Bad webhook signature" | The webhook's Secret in GitHub doesn't match `GITHUB_WEBHOOK_SECRET` in `docker/.env`. | Make them identical, run `docker compose up -d`, then **Redeliver** in GitHub. |
| **Verify signature**: "GITHUB_WEBHOOK_SECRET is not set" | The variable is missing in `.env`, or the containers weren't recreated after editing it. | Fix `.env`, then run `docker compose up -d`. A plain `restart` doesn't reload `.env`. |
| **Get installation token**: `ALLOWED_INSTALLATION_IDS is not set` | The App installation allowlist is empty in `.env`. | Set it to the App installation ID, then run `docker compose up -d`. Multiple trusted installations are comma-separated. |
| An execution stops at **Get installation token** with no output | The event was from another App installation, a legacy repository webhook, or a non-completed event. | This is intentional. Check the App installation ID in GitHub's delivery payload and add it to `ALLOWED_INSTALLATION_IDS` only if that account or organisation should be trusted. |
| **Get installation token**: `HTTP 401`, `HTTP 404`, or `HTTP 422` | The App ID or private key is wrong, or the App is not installed on the repository that failed. | Check `GITHUB_APP_ID`, base64-encode the complete PEM key onto one line again, verify the App installation includes the repository, then run `docker compose up -d`. |
| **List jobs** or **Get logs**: 401 or 403 | The App lacks **Actions: Read-only**, is not installed on this repository, or the installation token could not access it. | In the GitHub App settings, grant Actions read access and ensure the repository is included in the App installation. Reinstall or accept the permission update if GitHub asks. |
| **Telegram alert**: "chat not found" | Wrong `TELEGRAM_CHAT_ID`, or you never messaged the bot. | Send the bot a message, then repeat step 1 of the [setup](setup.md#1-collect-your-secrets). |
| **Telegram alert**: "can't parse entities" | The message contains HTML that Telegram rejects. | Please [open an issue](https://github.com/edmund-dogbe/pipeline-doctor/issues) and attach the execution's input. |

## The alert says "🩺 Diagnosis unavailable"

The AI step failed and the alert was sent without it. In **Executions**, open **Validate diagnosis**. Its `problems` output shows the reason.

| Reason contains | Fix |
|---|---|
| `401`, `authentication`, `invalid api key` | The key in the AI credential is wrong. For Anthropic, use a Console API key (it starts with `sk-ant-api`). |
| `credit balance`, `quota`, `billing` | Add credits or billing with your AI provider. |
| `model` not found, or `does not exist` | Your account can't use that model ID. Choose another one in the chat model node under **Diagnose**. |
| `Failed to parse` or `output parser` | The model's answer wasn't valid JSON in the expected shape. Raise the node's **Maximum Number of Tokens** to 8,000 or more. If it keeps happening, use a larger model (see [models.md](models.md#what-makes-a-good-model-for-this)). |
| `temperature` is not supported | Some reasoning models reject a temperature setting. Remove **Sampling Temperature** from the chat model node's options. |
| `context length`, `too many tokens` | The model's context window is too small. Lower `MAX_FILES` in **Find files** or `MAX_CHARS` in **Bundle context**, or use a model with a larger window. |
| `ECONNREFUSED`, `ETIMEDOUT` (self-hosted model) | The n8n server can't reach your model server. Check its Base URL, and make sure the network allows traffic from the server to it. |
| `429`, `rate limit`, `overloaded` | Rate limited or busy. The next failure will usually work. Turning on **Retry On Fail** in the Diagnose node's Settings also helps. |

## The diagnosis is there, but "Needs a human"

Either the AI said the fix is outside the code (secrets, outages, runner problems), or its confidence was under 60%, or every change it proposed was dropped by the safety checks. The dropped changes and the reasons are listed in **Validate diagnosis → problems**.

## Approving fixes

| What you see | Cause | Fix |
|---|---|---|
| No "Approve this fix?" message after the alert | The diagnosis wasn't auto-fixable (the alert says "Needs a human"), or the run was on a `doctor/` branch. | Expected. See [the section above](#the-diagnosis-is-there-but-needs-a-human). |
| A button opens a page saying the execution "has finished already" | You already answered, or the 24 hours ran out. | Nothing to do. Each approval works once. |
| A button opens a page with `Invalid token` | The link was changed or cut short. | Tap the button in Telegram instead of copying the link. |
| A button's page doesn't load | `/webhook-waiting/*` isn't reachable from the internet. | Keep the `@public` paths in `docker/Caddyfile` as shipped, and check that `WEBHOOK_URL` in `docker-compose.yml` is `https://<your domain>/`. |
| The execution shows **Waiting** in n8n | The workflow is waiting for your answer. | Expected. It continues when you tap a button, or after 24 hours. |
| "⚠️ Couldn't create branch … 403" | The GitHub App cannot write to the repository. | Give the App **Contents: Read and write**, ensure its installation includes this repository, then re-run the failed job. |
| "⚠️ Couldn't commit `.github/workflows/…`" | Changing workflow files needs an extra permission. | Give the App **Workflows: Read and write**, accept the updated installation permission if prompted, delete the `doctor/fix-…` branch, then re-run the failed job. |
| "⚠️ The fix is committed …, but opening the pull request failed" | A 403 means the App lacks **Pull requests: Read and write**, or you added it but haven't accepted it on the installation yet. Otherwise the failing branch was deleted, or a pull request already exists. | Fix the cause, then use the "Open the pull request by hand" link in the message. |
| "✅ Fix verified … PR: couldn't check (GitHub answered 403)" | The fix passed, but the App can't read pull requests. | Give the App **Pull requests: Read and write**, then accept the updated permissions on its installation (**Settings → Applications → Installed GitHub Apps → Configure**). |
| "ℹ️ A fix for this run already exists" | You re-ran a failed job. GitHub reuses the run ID, and so does the branch name. | Use the linked pull request. To start over, delete the `doctor/fix-…` branch on GitHub, then re-run the job. |
| No "✅ Fix verified" message | Only **push** runs on the branch's latest commit count, and only if that commit is Pipeline Doctor's (its message contains `[pipeline-doctor]`). | Make sure your CI runs on pushes to `doctor/**` branches (see [Limits](how-it-works.md#limits)). After you push your own commit to the branch, it's yours: no more messages. |

## Can't open the n8n editor

- **The tunnel command fails with "SessionManagerPlugin is not found".** Install the [Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html).
- **The tunnel fails with "TargetNotConnected".** The server is still booting, or the SSM agent can't reach AWS. Wait a few minutes, then check the instance in the EC2 console.
- **localhost:5678 doesn't load.** The tunnel must stay open while you use the editor. Restart it.
- **The editor isn't at `https://<your domain>`.** That's on purpose: only webhook paths are public.

## Useful server commands

Run these on the server, from `/opt/pipeline-doctor/docker`, as the `ubuntu` user:

```bash
docker compose ps                 # are all three containers running?
docker compose logs -f n8n        # n8n logs
docker compose logs caddy         # HTTPS and certificate problems
docker compose up -d              # apply .env or docker-compose.yml changes
```

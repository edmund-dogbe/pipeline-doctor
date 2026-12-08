# Setup

This guide takes you from nothing to a working Pipeline Doctor. Every failed GitHub Actions run gets a Telegram alert with a diagnosis, and, when the fix is safe, a one-tap pull request. It takes about an hour.

**You need:**

- An AWS account, with the [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html) configured (`aws sts get-caller-identity` works).
- [Terraform](https://developer.hashicorp.com/terraform/install) 1.6 or later.
- The AWS [Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html), so you can reach the server without SSH.
- A domain or subdomain where you can add a DNS record, for example `doctor.example.com`.
- A GitHub repository that uses Actions.
- Telegram, on your phone or desktop.
- An API key for an AI model provider. The workflow uses Anthropic (Claude) out of the box. To use OpenAI, Gemini, a self-hosted model or another provider, see [models.md](models.md).

Throughout this guide, `doctor.example.com` stands for your domain.

---

## 1. Collect your secrets

Gather these before touching the server. Keep them in a password manager, not in a repo.

**Telegram bot token and chat ID**

1. In Telegram, open **@BotFather** and send `/newbot`. Follow the prompts, then copy the **bot token**.
2. Open your new bot and send it any message, for example `hi`.
3. In a browser, open `https://api.telegram.org/bot<BOT_TOKEN>/getUpdates`. Find `"chat":{"id":...}` and copy that number. This is your **chat ID**.

**GitHub token**

Create a [fine-grained personal access token](https://github.com/settings/personal-access-tokens/new):

- **Repository access:** only the repositories you want to watch.
- **Permissions:**

  | Permission | Access | Needed for |
  |---|---|---|
  | Actions | Read | Reading job logs |
  | Contents | Read and write | Reading files; creating the fix branch and its commits |
  | Pull requests | Read and write | Opening the fix pull request |
  | Workflows | Read and write | *Optional.* Only for fixes to files in `.github/workflows/` |
  | Metadata | Read | Added automatically |

  For alerts and diagnoses only, Actions **Read** and Contents **Read** are enough. Approved fixes will then fail with a clear message.
- Note the expiry date. Everything stops working once the token expires.

**AI provider key**

- **Anthropic (default):** create a key at [console.anthropic.com](https://console.anthropic.com) → **API Keys**. Console keys start with `sk-ant-api`. The account needs credits.
- **Another provider:** get a key from that provider instead, or set up your own model server. [models.md](models.md) lists the options.

**Three random values**

Run this three times and save each result:

```bash
openssl rand -hex 32
```

They become `POSTGRES_PASSWORD`, `N8N_ENCRYPTION_KEY` and `GITHUB_WEBHOOK_SECRET`.

> ⚠️ **Back up `N8N_ENCRYPTION_KEY`.** n8n uses it to encrypt your saved credentials. If you lose it, a restored database cannot be used.

## 2. Create the server

```bash
cd terraform
terraform init
terraform apply
```

This creates:

- A `t4g.small` Ubuntu 24.04 server with Docker installed.
- An Elastic IP, so the address never changes.
- A security group that allows only HTTP and HTTPS (no SSH).
- An IAM role for AWS Systems Manager (SSM).
- An S3 bucket for backups.
- An alarm that automatically recovers the server if its hardware fails.

When it finishes, note the outputs:

```
public_ip   = "203.0.113.10"
instance_id = "i-0123456789abcdef0"
connect     = "aws ssm start-session --target i-0123456789abcdef0 --region us-east-1"
```

The default region is `us-east-1`. To use another one, run `terraform apply -var region=eu-west-2`.

## 3. Point your domain at the server

At your DNS provider, add an **A record** for `doctor.example.com` with the value `public_ip`. Check that it resolves:

```bash
nslookup doctor.example.com
```

The server needs this before it can get an HTTPS certificate.

## 4. Start Pipeline Doctor on the server

Open a shell on the server using the `connect` command from step 2:

```bash
aws ssm start-session --target <instance_id> --region us-east-1
```

Then, on the server:

```bash
sudo -iu ubuntu
cloud-init status --wait        # first boot only: waits until Docker is installed

git clone https://github.com/edmund-dogbe/pipeline-doctor.git /opt/pipeline-doctor
cd /opt/pipeline-doctor/docker
cp .env.example .env
nano .env                       # fill in every value from step 1
chmod 600 .env

docker compose up -d
```

Check that it's up. You should see `200`:

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://doctor.example.com/healthz
```

If you get no response, wait a minute while Caddy fetches the HTTPS certificate. Then check `docker compose logs caddy`.

## 5. Open the n8n editor

The editor isn't public. On your **own computer**, open a tunnel and leave it running:

```bash
aws ssm start-session --target <instance_id> --region us-east-1 \
  --document-name AWS-StartPortForwardingSession \
  --parameters '{"portNumber":["5678"],"localPortNumber":["5678"]}'
```

Open **http://localhost:5678** and create your n8n owner account.

## 6. Add three credentials in n8n

Go to **Credentials → Add credential** and create these three:

| Credential type | Name it | Fill in |
|---|---|---|
| **Header Auth** | `GitHub PAT` | Name: `Authorization` · Value: `Bearer <your GitHub token>` |
| **Telegram API** | `Telegram account` | Access Token: your bot token |
| **Anthropic**, or your provider's type | `Anthropic` (any name works) | API Key: your key |

Saving the AI credential should show **"Connection tested successfully"**. If it doesn't, the key is wrong or the account has no credits.

## 7. Import the workflow

1. Download [`n8n/pipeline-doctor.workflow.v4.json`](../n8n/pipeline-doctor.workflow.v4.json).
2. In n8n, create a new workflow. In the **⋯** menu (top right), choose **Import from File** and select the file.
3. Open each node below and choose the credential. Nodes without a credential show a red warning.

   | Credential | Nodes |
   |---|---|
   | `GitHub PAT` | List jobs, Get logs, List repo files, Fetch files, Get doctor branch, Find doctor PR, Check fix branch, Find existing PR, Create fix branch, Get file SHA, Commit file, Create PR |
   | `Telegram account` | Telegram alert, Ask approval, Send fix status, Send doctor result |
   | `Anthropic` (or your provider: see the note below) | Anthropic Chat Model |

   **Not using Claude?** Delete the **Anthropic Chat Model** node and connect your provider's chat model to the **Model** input of **Diagnose** instead. [models.md](models.md#switch-to-another-model) walks through it.

4. Click **Save**, then **Publish**.

> Saving only creates a draft. GitHub gets a 404 until you click **Publish**.

## 8. Connect GitHub

In your repository, go to **Settings → Webhooks → Add webhook**:

| Field | Value |
|---|---|
| Payload URL | `https://doctor.example.com/webhook/pipeline-doctor` |
| Content type | `application/json` |
| Secret | your `GITHUB_WEBHOOK_SECRET` |
| Which events? | **Let me select individual events** → tick only **Workflow runs** |

Save it. GitHub sends a test "ping", which should show a green tick under **Recent Deliveries**.

## 9. Try it

Break something on a branch and push it. If your repository looks like [`examples/demo-repo`](../examples/demo-repo), this works:

```bash
git switch -c break/failing-test
sed -i 's/a + b/a - b/' app/calc.py
git commit -am "Break add()"
git push -u origin break/failing-test
```

About a minute after the run fails, you should get two Telegram messages:

1. **The alert,** with the diagnosis.
2. **"🛠️ Approve this fix?",** with a preview of the change.

Tap **✅ Create fix PR**. A browser tab confirms your answer; you can close it. Then:

- **"🔧 Fix PR opened"** arrives with a link to a pull request from `doctor/fix-<run_id>` into `break/failing-test`.
- **About a minute later, "✅ Fix verified"** arrives, once CI passes on the fix branch.
- **Review and merge the pull request yourself.** Pipeline Doctor never merges.

Other things worth trying:

| Branch | Change | Expected diagnosis |
|---|---|---|
| `break/lint-error` | add `import os` (unused) to `app/calc.py` | `lint`: remove the import |
| `break/missing-dependency` | use `requests` in the code without adding it to `requirements.txt` | `dependency`: add `requests` to `requirements.txt` |

To watch a run, open n8n's **Executions** tab. You can click any node to see exactly what it received and sent.

---

## Keeping it running

- **Token expiry.** When your GitHub token expires, regenerate it and paste the new value into the `GitHub PAT` credential. Changing a token's permissions doesn't change its value.
- **Upgrading n8n.** The version is pinned in `docker/docker-compose.yml`. Back up first, then change the tag and run `docker compose up -d`.
- **Changing `.env`.** Use `docker compose up -d` to apply changes, not `docker compose restart`. Only `up` reloads `.env`.
- **Backups.** See [Backups](#backups) below.
- **Tearing down.** Empty the backup bucket, then run `terraform destroy`.

## Backups

[`docker/backup.sh`](../docker/backup.sh) dumps n8n's database and uploads it to the S3 bucket Terraform created. Terraform already allows the server to write to that bucket, and the bucket deletes backups after 30 days.

**Set it up once,** on the server as the `ubuntu` user:

```bash
cd /opt/pipeline-doctor/docker
nano .env                     # set BACKUP_BUCKET to the backup_bucket Terraform output
                              # (and AWS_REGION, if you didn't use us-east-1)
./backup.sh                   # run it once: it prints "backup done: n8n-YYYY-MM-DD.sql.gz"

# Every day at 02:00 server time (UTC), with a log in /home/ubuntu/backup.log
( crontab -l 2>/dev/null | grep -v backup.sh
  echo '0 2 * * * /opt/pipeline-doctor/docker/backup.sh >> /home/ubuntu/backup.log 2>&1' ) | crontab -
```

**Test a restore** without touching the live database, using a throwaway Postgres container:

```bash
aws s3 cp "s3://<backup_bucket>/n8n-YYYY-MM-DD.sql.gz" ~/restore-test.sql.gz
docker run -d --rm --name restore-test -e POSTGRES_USER=n8n -e POSTGRES_PASSWORD=test -e POSTGRES_DB=n8n postgres:16
sleep 10
gunzip -c ~/restore-test.sql.gz | docker exec -i restore-test psql -q -v ON_ERROR_STOP=1 -U n8n -d n8n
docker exec restore-test psql -U n8n -d n8n -At -c 'select count(*) from workflow_entity;'   # your workflow count
docker stop restore-test && rm ~/restore-test.sql.gz      # --rm deletes the container and its data
```

A backup is only useful together with **`N8N_ENCRYPTION_KEY`**. Without it, a restored n8n can't decrypt your saved credentials.

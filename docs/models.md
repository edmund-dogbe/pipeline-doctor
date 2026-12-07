# Choosing an AI model

Pipeline Doctor isn't tied to one AI provider. The workflow ships with Anthropic's Claude because it's what we test with. You can use OpenAI, Google Gemini, Mistral, a model you host yourself, or any other chat model that n8n supports.

## How the model is connected

The **Diagnose** node (an n8n *Basic LLM Chain*) has a **Model** input underneath it. A chat model node plugs into that input. In the workflow as shipped, it's **Anthropic Chat Model**.

```
                 ┌──────────────┐
Bundle context → │   Diagnose   │ → Validate diagnosis → Telegram alert
                 └──┬────────┬──┘
              Model │        │ Output Parser
     ┌──────────────┴──┐  ┌──┴───────────────────────┐
     │ <any chat model>│  │ Structured Output Parser │
     └─────────────────┘  └──────────────────────────┘
```

Everything else is the same whichever model you use: the instructions to the AI, the answer format, the safety checks and the alert.

## Supported providers

All of these are built into n8n. Use the one you have an account with.

| Provider | n8n node to add | What you need |
|---|---|---|
| **Anthropic** (default) | Anthropic Chat Model | API key from [console.anthropic.com](https://console.anthropic.com) |
| **OpenAI** | OpenAI Chat Model | API key from [platform.openai.com](https://platform.openai.com) |
| **Google Gemini** | Google Gemini Chat Model | API key from [Google AI Studio](https://aistudio.google.com) |
| **Azure OpenAI** | Azure OpenAI Chat Model | Resource name, API key and deployment name |
| **AWS Bedrock** | AWS Bedrock Chat Model | AWS access keys allowed to call `bedrock:InvokeModel`, with model access enabled in Bedrock |
| **Mistral** | Mistral Cloud Chat Model | API key from [console.mistral.ai](https://console.mistral.ai) |
| **Groq** | Groq Chat Model | API key from [console.groq.com](https://console.groq.com) |
| **DeepSeek** | DeepSeek Chat Model | API key from [platform.deepseek.com](https://platform.deepseek.com) |
| **OpenRouter** (many providers with one key) | OpenRouter Chat Model | API key from [openrouter.ai](https://openrouter.ai) |
| **Ollama** (self-hosted) | Ollama Chat Model | An Ollama server the n8n server can reach (see [Self-hosted models](#self-hosted-models)) |
| **Any OpenAI-compatible API** (vLLM, LM Studio, LiteLLM, Together, …) | OpenAI Chat Model | In the OpenAI credential, set **Base URL** to the provider's endpoint |

The node names above are as they appear in n8n's node picker. If a provider is missing, search the picker for "Chat Model". n8n adds new ones regularly.

## What makes a good model for this

The model has to read a log and several source files, then return **valid JSON** containing **whole files**. Before you choose, check these:

- **It follows instructions and reliably returns JSON.** Larger, recent models do this well. Small models, under about 14B parameters, often break the format, and then you get "Diagnosis unavailable".
- **Its context window holds about 20,000 tokens.** That's the worst case: 6 files of 8,000 characters each, plus the log.
- **It can write about 8,000 tokens of output,** because a fix includes the full content of each changed file.

Any current flagship or mid-size model from the hosted providers above meets these. Pick by price, speed, or where you're allowed to send your code.

## Switch to another model

Do this in the n8n editor (open it through the SSM tunnel, as in [setup step 5](setup.md#5-open-the-n8n-editor)).

1. **Add a credential for your provider.** Go to **Credentials → Add credential**, search for your provider (for example *OpenAI*), and paste your API key. The name can be anything.
2. **Open the workflow** and **delete the Anthropic Chat Model** node, which sits under **Diagnose**.
3. **Add your model.** Click the **+** on the **Model** input of **Diagnose**, then choose your provider's chat model node.
4. **Set it up:**
   - **Credential:** the one from step 1.
   - **Model:** choose one from the list, or type its ID.
   - **Options → Maximum Number of Tokens:** `8000` or more. If this is too low, the answer is cut off and can't be parsed.
   - **Options → Sampling Temperature:** `0` to `0.2`, if the model accepts it, for steady, repeatable answers. Some newer reasoning models reject a temperature setting. For those, leave it unset.
5. Click **Save**, then **Publish**.
6. **Test it.** Re-run a failed GitHub Actions job and check the Telegram alert. If the alert says "Diagnosis unavailable", open the run in **Executions**. **Validate diagnosis → problems** shows the provider's error, and [troubleshooting](troubleshooting.md#the-alert-says--diagnosis-unavailable) explains what it means.

You don't need to change anything else.

## Self-hosted models

Self-hosting keeps your code on your own machines. Nothing is sent to an AI company.

- **Don't run the model on the Pipeline Doctor server.** A `t4g.small` has 2 GB of memory, which isn't enough for a useful model. Run [Ollama](https://ollama.com), vLLM or LM Studio on a machine with a GPU.
- **Make it reachable from the n8n server, but not from the internet.** Use a private network: the same AWS VPC, a VPN, or Tailscale. Never open Ollama's port (`11434`) to the world, because it has no login.
- **Ollama:** in the **Ollama** credential, set **Base URL** to the model server's address, for example `http://10.0.1.25:11434`. Then use the **Ollama Chat Model** node.
- **vLLM, LM Studio, LiteLLM and similar:** these expose an OpenAI-compatible API. Use the **OpenAI Chat Model** node and put the server's URL in the credential's **Base URL**, for example `http://10.0.1.25:8000/v1`.
- **Choose a large enough model.** Pick a recent instruction-tuned model, ideally 30B parameters or more. Smaller models often return broken JSON.

## Privacy

Whatever model you choose receives the redacted log **and up to 6 repository files, which are not redacted**. Check that your provider's data policy is acceptable for your code. If code must not leave your network, use a self-hosted model.

## Tips

- **Tune the instructions** in the **Diagnose** node → **System message**. They're written for any model, but a weaker model can benefit from extra examples.
- **Send less** if your model has a small context window: lower `MAX_FILES` in **Find files** or `MAX_CHARS` in **Bundle context**.
- **Be stricter or looser** about auto-fixes by changing `MIN_CONFIDENCE` in **Validate diagnosis**. The default is 0.6. Different models judge their own confidence differently, so watch a few real failures before trusting a new model's scores.
- **Retry on failure:** in the **Diagnose** node's **Settings**, turn on **Retry On Fail** to ride out brief rate limits or provider outages.

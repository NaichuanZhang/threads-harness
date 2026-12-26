# Claude through a cloud account, with LiteLLM

[LiteLLM](https://docs.litellm.ai) is a proxy. It lets the bot use the Claude models of a
cloud account, such as Amazon Bedrock, and keeps the login of that account away from the
bot. This guide runs it as the helper of [`npm run start:mac`](mac.md).

**Whoever pays for the cloud account must allow this use.** For an account of your
employer, ask first. The bot can use a lot of tokens, so set a budget alert there.

## Set it up

You need Python 3.10 or newer (the one that comes with macOS is older), and a cloud login
that works in your terminal. Run everything in `data/helper`, which the bot's sessions
cannot read:

```bash
mkdir -p data/helper && cd data/helper
python3 -m venv venv
venv/bin/pip install 'litellm[proxy]==1.114.2'
(umask 077; echo "sk-$(openssl rand -hex 24)" > litellm-key)
```

Keep the version pinned. This program sees every message and your cloud login, so update
it when you choose to.

`litellm.yaml` says which models there are. The names on the left are the ones the bot
looks for. Fill in the model ids of your cloud account:

```yaml
model_list:
  - model_name: anthropic.claude-opus-5-5
    litellm_params: { model: bedrock/YOUR-OPUS-MODEL-ID }
  - model_name: anthropic.claude-sonnet-5-5
    litellm_params: { model: bedrock/YOUR-SONNET-MODEL-ID }
  - model_name: anthropic.claude-haiku-5-5
    litellm_params: { model: bedrock/YOUR-HAIKU-MODEL-ID }
litellm_settings:
  drop_params: true # leave out options the cloud does not know
```

`litellm.sh` starts it, for this Mac only (`127.0.0.1`):

```bash
#!/bin/bash
export AWS_PROFILE=your-profile AWS_REGION=your-region
export LITELLM_MASTER_KEY="$(cat litellm-key)"
export LITELLM_TELEMETRY=False DISABLE_ADMIN_UI=True LITELLM_LOCAL_MODEL_COST_MAP=True
exec venv/bin/litellm --config litellm.yaml --host 127.0.0.1 --port 4000
```

```bash
chmod +x litellm.sh
```

For another cloud, change the two `AWS_` variables and the `bedrock/` in front of the
model ids: see [LiteLLM's list of providers](https://docs.litellm.ai/docs/providers).

## Connect the bot

If you have not run `npm run setup` yet, do it now, in the checkout. When it asks for an
Anthropic API key, type `skip`. It ends by saying that the bot cannot answer yet. The
lines below take care of that.

Add the helper to `.env`:

```bash
MAC_HELPER_COMMAND='./litellm.sh'
MAC_HELPER_URL='http://127.0.0.1:4000/health/liveliness'
```

And these two lines, with the key from `data/helper/litellm-key`. Leave
`ANTHROPIC_API_KEY` empty, and do not set `CLAUDE_CODE_USE_BEDROCK` or a switch like it:
the bot would then go to the cloud itself, without LiteLLM.

```bash
ANTHROPIC_BASE_URL=http://127.0.0.1:4000
ANTHROPIC_AUTH_TOKEN=<the key>
```

Then run `npm run start:mac`. The first start can take half a minute.

**If the bot starts but does not answer**, look at the end of `data/helper/helper.log`.
Often the cloud login has expired. Log in again; the bot can keep running.

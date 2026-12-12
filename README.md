# AI Office

A pixel-art office building where a small AI company works on your goals.

You type a goal in the office chat. Sonnet (the team lead) splits it into tasks and Opus advises.
Department leads (Claude Haiku) brief free AI models that do the work. Each lead reviews the
result and sends it back up to twice when it is not good enough. Then Sonnet writes a report.
You watch the bots walk between rooms while they work.

It costs nothing to run if you use a Claude Pro or Max plan and free models:

- **Claude models** run through the Claude Code CLI (`claude -p`) on your own Claude plan.
- **Worker bots** are free AI models. Add your free keys in the office (**Bots & keys**) and
  switch on the models you want: Groq, OpenRouter, Google Gemini, Cerebras, Mistral, Ollama on
  your own PC, or [OmniRoute](https://www.npmjs.com/package/omniroute) if you use it.
- **Paid models** (OpenAI, DeepSeek, paid OpenRouter models) stay locked until you turn on
  "Allow paid models". They cost money every time they work.

## What you need

- Windows 10 or 11 (the launcher scripts are PowerShell; `node company.mjs` also works elsewhere)
- [Node.js](https://nodejs.org) 22 or newer
- Claude Code, signed in with your Claude plan:
  ```powershell
  npm install -g @anthropic-ai/claude-code
  claude
  ```
- At least one free AI key, for example from [Groq](https://console.groq.com/keys) or
  [OpenRouter](https://openrouter.ai/settings/keys). OmniRoute is optional.

## Set up

1. Download this repository (Code > Download ZIP) and unzip it, or clone it.
2. Start the office (see Run), click **Bots & keys** at the top, pick a provider, paste your key
   and switch on the models you want. Each one becomes a bot in the department that suits it
   (code models in Engineering, reasoning models in Research & Planning, the rest in Content);
   you can move it to another department.
3. Keys are saved only on your PC, in `.env`, which is in `.gitignore`. Never commit it or share it.
4. Optional: to also save reports in an Obsidian vault, add `OFFICE_VAULT=C:\path\to\your\vault` to `.env`.

## Run

Double-click `launch.vbs`, or run:

```powershell
powershell -ExecutionPolicy Bypass -File .\launch.ps1
```

The launcher starts OmniRoute if it is installed and not running, then starts the office on
http://127.0.0.1:3335 and opens it in its own window. To stop it, run `stop-office.ps1`.

You can also give goals from a terminal while the office runs:

```powershell
node company.mjs goal "Write a small Python tip calculator"
```

## Change the team

Worker bots are set in **Bots & keys** and saved in `office-roster.json` (not committed).
The rest is in `company.json`:

- `spareModels`: OmniRoute models to try when every bot's model fails or is rate limited
- `departments`: the department leads and the Claude model each uses

Department leads use an agent persona from `~/.claude/agents/<agent>.md` when you have one
installed (for example from [agency-agents](https://github.com/msitarzewski/agency-agents)).
Without one, they use a short default persona.

## Files

| Path | What it is |
| --- | --- |
| `company.mjs` | The office server and the team's workflow |
| `lib.mjs` | Calls to the AI providers and to the Claude Code CLI |
| `providers.mjs` | The providers, keys, model lists and worker bots |
| `building/` | The building page and its pixel art |
| `bridge.mjs` | Older pipeline that shows runs in Claude Office |
| `launch.ps1`, `launch.vbs`, `stop-office.ps1` | Start and stop scripts |

Results of each run are saved in `results/`. They stay on your computer and are not committed.

## Credits

The office art in `building/assets` is from [Claude Office](https://github.com/W17ant/Claude-Office)
by W17ANT, used under the MIT licence (see `building/assets/LICENSE-claude-office.txt`).

# AI Office

A pixel-art office building where a small AI company works on your goals.

You type a goal in the office chat. Sonnet (the team lead) splits it into tasks and Opus advises.
Department leads (Claude Haiku) brief free AI models that do the work. Each lead reviews the
result and sends it back up to twice when it is not good enough. Then Sonnet writes a report.
You watch the bots walk between rooms while they work.

It costs nothing to run if you use a Claude Pro or Max plan and free models:

- **Claude models** run through the Claude Code CLI (`claude -p`) on your own Claude plan.
- **Worker models** are free models served by [OmniRoute](https://www.npmjs.com/package/omniroute)
  on your own computer.

## What you need

- Windows 10 or 11 (the launcher scripts are PowerShell; `node company.mjs` also works elsewhere)
- [Node.js](https://nodejs.org) 22 or newer
- Claude Code, signed in with your Claude plan:
  ```powershell
  npm install -g @anthropic-ai/claude-code
  claude
  ```
- OmniRoute, with at least one free provider connected (for example OpenRouter free models or Groq):
  ```powershell
  npm install -g omniroute
  omniroute
  ```
  Open http://localhost:20128, connect your free providers, and create an API key.

## Set up

1. Download this repository (Code > Download ZIP) and unzip it, or clone it.
2. In the folder, copy `.env.example` to `.env`.
3. Put your OmniRoute API key in `.env`:
   ```
   OMNIROUTE_API_KEY=your-key-here
   ```
   `.env` is in `.gitignore`. Never commit it or share it.
4. Optional: to also save reports in an Obsidian vault, add `OFFICE_VAULT=C:\path\to\your\vault`.

## Run

Double-click `launch.vbs`, or run:

```powershell
powershell -ExecutionPolicy Bypass -File .\launch.ps1
```

The launcher starts OmniRoute if it is not running, then starts the office on
http://127.0.0.1:3335 and opens it in its own window. To stop it, run `stop-office.ps1`.

You can also give goals from a terminal while the office runs:

```powershell
node company.mjs goal "Write a small Python tip calculator"
```

## Change the team

Edit `company.json`:

- `workers`: the free models, which department each works in, and what each is good at
- `spareModels`: models to try when a worker's model fails or is rate limited
- `departments`: the department leads and the Claude model each uses

Department leads use an agent persona from `~/.claude/agents/<agent>.md` when you have one
installed (for example from [agency-agents](https://github.com/msitarzewski/agency-agents)).
Without one, they use a short default persona.

## Files

| Path | What it is |
| --- | --- |
| `company.mjs` | The office server and the team's workflow |
| `lib.mjs` | Calls to OmniRoute and to the Claude Code CLI |
| `building/` | The building page and its pixel art |
| `bridge.mjs` | Older pipeline that shows runs in Claude Office |
| `launch.ps1`, `launch.vbs`, `stop-office.ps1` | Start and stop scripts |

Results of each run are saved in `results/`. They stay on your computer and are not committed.

## Credits

The office art in `building/assets` is from [Claude Office](https://github.com/W17ant/Claude-Office)
by W17ANT, used under the MIT licence (see `building/assets/LICENSE-claude-office.txt`).

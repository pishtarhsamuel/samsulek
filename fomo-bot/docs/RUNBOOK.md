# Runbook: running the paper bot on your PC

For the owner. Windows, PowerShell. Paper only: no real money, no wallet, no key. In this phase the bot buys nothing at all;
it watches, answers you in Telegram and shows that starting and stopping work. You type everything in this file yourself.

**Three rules**
- Never paste your Telegram token, or any password or key, into a chat with Claude. If the token was ever visible to anyone else, in the bot's window, in a picture or in a chat, or if you pasted it at the normal PowerShell prompt by mistake (PowerShell saves what you type there): send `/revoke` to BotFather. It must show a **different** token; if not, stop the bot and tell Claude. Then Ctrl+C, and start with the new one.
- Paper trades need no wallet. If anything ever asks you for a private key or seed phrase, stop.
- If a stop command got no answer, it was **not** done. Do it at the PC: `.\fomo kill`, or Ctrl+C in the bot's window. Neither sells anything: `.\fomo kill` stops new buys only; Ctrl+C ends the whole program, automatic sales too. To sell, send `/panic` again while the bot runs.

## 1. Before the first time (once, about 20 minutes)

1. Install **Node 26.13.0**, exactly this version: https://nodejs.org/dist/v26.13.0/node-v26.13.0-x64.msi (Next, Next, Install).
2. Open **Windows Terminal** (Start menu, type "Terminal"). Do not use the old black console window: a click in it can freeze the bot.
3. Check Node. It must say `v26.13.0`:

   ```powershell
   node --version
   ```
4. Get the newest code and go to the bot's folder. It is the folder `fomo-bot` inside your copy of the project. One line at a time:

   ```powershell
   cd $HOME\samsulek
   ```
   ```powershell
   git fetch origin
   ```
   ```powershell
   git checkout ccr-b67b75ef-9wt6mh
   ```
   ```powershell
   git pull
   ```
   ```powershell
   cd fomo-bot
   ```
   If the first line says the path does not exist, there is no copy there yet. Type `cd $HOME`, then `git clone https://github.com/pishtarhsamuel/samsulek.git`, and start step 4 again.
   If `git checkout` or `git pull` shows an error: stop and send it to Claude. Delete nothing.
5. Check your PC. It takes about 3 minutes and asks you to press a few keys:

   ```powershell
   .\fomo check
   ```
   The last lines must say `ALL GOOD`. If a check failed: stop here and send Claude the lines (there is nothing secret in them).
   If Windows asks "Terminate batch job (Y/N)?" after a Ctrl+C, here or with the bot: type `y` and press Enter. The program has ended by then.
   Then press the Up arrow a few times: none of the three pasted lines may come up.
6. Make a **new** Telegram bot: in Telegram, open `@BotFather`, send `/newbot`, choose a name. It gives you a token (a long text with a `:`). Use this bot for nothing else.
7. Set up the bot:

   ```powershell
   .\fomo setup
   ```
   It asks for the paper amount, twice. Type `0.55`. **This can never be changed later.** It ends with "Set up. Paper account: 0.55 SOL."

## 2. Start

```powershell
.\fomo start
```

1. It asks for the token. Copy **only** the token from BotFather, paste it with a right click, press Enter. Nothing shows while you paste: that is right. Then copy some other text, so that the token is no longer in the clipboard. If you use the clipboard history (Windows key + V), delete it there too.
2. You should see `boot-ok` and "The bot has started (paper, no real money)". Two "ExperimentalWarning" lines from Node are normal. So is `no-audit-anchor`, but only at the very first start, and `day-clock-untrusted` in the first minute.
3. The first time only: connect your phone. Open a **second** window in the same folder and type:

   ```powershell
   .\fomo pair
   ```
   It shows a line like `/pair ABCD...`. Send exactly that to your bot in Telegram within 10 minutes. The bot answers "Paired".

Keep the bot's window open. Do not let the PC sleep while it runs. While the bot is off, nothing happens, and in this phase nothing can be lost by that.
Run only **one** bot at a time on your internet connection: a second one (also on another PC at home) could make the free data server block both. Run `.\fomo check` only while the bot is stopped, for the same reason.
The bot reads about 12 GB of data a day while it runs (more on busy days): do not run it on a mobile hotspot or a plan with a data limit.

## 3. Stop

- **Normal stop:** press Ctrl+C in the bot's window. It can take up to 35 seconds. If Windows then asks "Terminate batch job (Y/N)?", type `Y`. Then close the window.
- A second Ctrl+C is not needed: it hurries, and leaves an unfinished order to the next start.
- Closing the window with the X counts as a crash. The bot survives it, but your phone gets no "stopped" message.

| You want | Phone | PC |
|---|---|---|
| No new buys for now | `/pause`, later `/resume pause` | |
| No new buys until I say so at the PC | `/kill`, then tap Confirm | `.\fomo kill` in a second window |
| Sell everything, no new buys | `/panic`, then tap Confirm | |
| The program off | | Ctrl+C |

`/kill` does **not** end the program and sells nothing. `/kill` and `/panic` pause new buys at once, also before you tap Confirm; if that question never arrives, `/status` shows whether the pause is on.

**If nothing works:** press Ctrl+C in the bot's window. Or make an empty file named `KILL` (no `.txt`) in the folder that this opens:

```powershell
explorer "$env:LOCALAPPDATA\fomo-bot\data\run"
```

**To lift KILL or a halt**, with the bot stopped, in its folder:

```powershell
.\fomo reset-halt --clear-kill
```
It lists what is set and asks you to type a code it shows. Without `--clear-kill` it lifts the halts and leaves KILL on.

**It lifts ALL halts in the list at once; you cannot choose.** If the list shows one that section 6 says not to lift, or one you do not know: do not type the code. Press Ctrl+C and tell Claude.

A pause stays on after this: when the bot runs again, send `/resume pause` in Telegram.

## 4. The first run: a test of the stop buttons (about 45 minutes)

Tick each line. If one does something else, stop with Ctrl+C and tell Claude which line.

| # | Do | You should see |
|---|---|---|
| 1 | `.\fomo start`, pair, `/status` | "Paired", then the status |
| 2 | `/pause`, `/resume pause` and Confirm | Paused; the pause is lifted |
| 3 | `/kill`, tap **Cancel** | KILL is not set, but the pause stays; end it with `/resume pause` and Confirm |
| 4 | `/panic` (no button comes: nothing is open) | "New buys are stopped (paused). There is nothing to sell." |
| 5 | second window: `.\fomo kill` | "KILL is set"; a moment later `/status` shows KILL |
| 6 | Ctrl+C | "The bot is stopping. No position is open." here and on the phone |
| 7 | `.\fomo start` again, `/status` | KILL is still on |
| 8 | Ctrl+C, then `.\fomo reset-halt --clear-kill` | only KILL in the list, no halt; after the code: "Lifted..." |
| 9 | `.\fomo start`, `/resume pause` and Confirm, leave it for one hour. Then in a second window: `.\fomo report` | it still runs; send Claude the report and one `/status` (no token in them). The report also says how the live feed did; it counts from 10 minutes on |
| 10 | Put the PC to sleep for 5 minutes, wake it, wait 2 minutes | "The bot stood still for more than a minute (did the PC sleep?)" |
| 11 | Leave it on for a night, sleep switched off | it still runs in the morning |
| 12 | At the end: is the free space `.\fomo check` named the same as in Explorer? | yes |

## 5. What looks strange but is normal

- **No new buys** for at least 5 minutes after every start, and for 15 minutes after a sleep or after too many restarts in half an hour.
- `/status` counts "dropped" messages: old questions a newer one replaced, and old start and stop messages of an earlier run.
- A `/panic` or `/sell` that you confirmed and a stop cut off is carried out at the **next start**, even days later.
- "The Telegram account paired now stays until the new code is used": you made a new pairing code; the old phone works until then.
- If a message says a pairing code was made and it was not you: someone can run programs on your PC. Stop the bot, `/revoke` the token, and do not start again until the PC is checked. Tell Claude.

## 6. When it does not start, or halts

**Delete nothing and move nothing.** Write down the code and tell Claude.

| It says | What it means | Do |
|---|---|---|
| "The bot is not set up here" | no `.\fomo setup` yet, or another Windows user | section 1, step 7 |
| "The bot is running already", or "Stop the bot first" | it runs in another window | use that one, or Ctrl+C there |
| `boot:path` | the folder breaks a rule (OneDrive, a network drive, a link) | send Claude the sentence |
| Node is not v26.13.0, or a variable "is set" | the wrong Node, or a setting in this window | a fresh window; section 1, step 1 |
| `LIVE is set` | this bot trades on paper only | `Remove-Item Env:LIVE` |
| `boot:health`, `boot:audit-chain`, `boot:audit-anchor`, `boot:book`, `boot:conservation` | the stored books do not add up. The bot does not start and sells nothing | keep every file, tell Claude |
| any other `boot:...` | an inner check failed | tell Claude the code |
| Telegram refused the token | it is wrong or was revoked | get it from BotFather, start again |
| another program uses this Telegram bot | two bots with one token | stop the other one; one token, one bot |

`reset-halt` lifts every halt in its list at once. So look at the whole list first; one "do not lift" in it means: do not type the code.

| Halt (new buys stay off) | What it means | Do |
|---|---|---|
| `disk-db` | the disk is almost full (under 300 MB), or the database could not be written | make room, then `reset-halt` |
| `daily-stop-twice:paper` | the daily loss limit was hit on two days in a row | look at the trades first; `/resume streak` |
| `peak-halt:paper` | the account fell too far below its best value | look at the trades first; `/resume peak` |
| `equity-zero:paper`, `sanity-max:paper`, `sanity-bankroll:paper`, `paper-ledger:paper`, `day-state-error:paper` | the numbers do not make sense | do not lift it; tell Claude |
| `clock-backwards:paper`, `clock-wall-mono:paper`, `clock-chain:paper` | the PC's clock jumped back, or does not agree with its own timer or with the chain | set the clock right (Settings, Time, Sync now), then `reset-halt`. If it comes back, do not keep lifting it; tell Claude |
| any other halt | | do not lift it; tell Claude |

## 7. The token, if you prefer not to paste it at each start

Not recommended. If you do it, never type the token inside a command. In the bot's window:

```powershell
$env:FOMO_BOT_TOKEN = Read-Host -MaskInput "Token"
```
```powershell
Clear-Host
```
`-MaskInput` needs PowerShell 7; if it is unknown, paste the token at `.\fomo start` instead. After the last stop, and then close the window:

```powershell
Remove-Item Env:FOMO_BOT_TOKEN
```
Other programs that run as your Windows user can read the bot's folder, and the token while the bot runs. So: no strange programs on this PC.

## 8. Going back to older code

Only with Claude's help, because everything written since is lost.

1. Stop the bot (Ctrl+C).
2. In `%LOCALAPPDATA%\fomo-bot\data`, rename `fomo.sqlite` to `fomo-newer.sqlite` (and files named `fomo.sqlite-wal` or `-shm` in the same way). Keep them.
3. Copy the newest copy from **before** the change out of `db-copies` into the folder and name it `fomo.sqlite`. If there is no copy from before the change, stop here.
4. In the folder `run`, rename `audit-anchor.json` to `audit-anchor-newer.json`: it belongs to the newer file, and the start would be refused (`boot:audit-anchor`).
5. Before the start, **always** type `.\fomo kill`. The older file does not know the newer halts, KILL or positions. Lift KILL only after you went through them with Claude; for that, send Claude the text of `/status` from before, or what you wrote down (Claude cannot read the bot's folder).
6. Start the older code. The warning `no-audit-anchor` is expected this once.

#!/usr/bin/env python3
"""PreToolUse guardrail hook for Claude Code in this repository.

DENY (Claude cannot do these at all):
  - start the bot in live mode (LIVE=true in any spelling, persistent Windows
    user/machine variables or registry, --live, --mode live and abbreviations, mode: live)
  - reset a risk halt, clear the kill switch, or run code that calls the risk-state API
  - modify bot runtime state (state/ directory and its files, any case, path or glob)
  - read, write, or search .env files (any case, glob, brace form, NTFS stream) or wallet keypairs
  - dump environment variables or expand secret-looking variables (sh/PowerShell/cmd,
    python/node/perl/ruby/awk/jq, /proc/*/environ, Windows registry Environment)
  - move funds or create wallets via the Solana CLI
  - read, write, or search key material: *.key and *.pem files and anything in a
    `secrets` folder (any reader: cat, python, node, cp, base64, git show, ssh, scp)
  - run owner-only fomo-bot commands (wallet-create, wallet-backup, arm-live,
    signer arm, apply-pending; `fomo setup`, `start`, `pair`, `reset-halt`). Start and
    setup may be run by node with `--data` below a temp folder; `fomo kill` is allowed
  - give FOMO_BOT_TOKEN a value
  - Docker commands that can print secrets or reach the signer (docker inspect,
    docker compose config, exec/run/cp/attach/logs aimed at the signer, secrets or
    the live wallet)
  - read, search or modify fomo-bot runtime data (fomo-bot/data/ and the owner's
    AppData/Local/fomo-bot: KILL flag, database with the owner's Telegram id, backups)
  - searches that ignore .gitignore, `git clean -x`, `git stash --all`

ASK (the owner must approve in the permission prompt):
  - edit guardrail files: .claude/settings*.json, .claude/hooks/,
    config/risk.yaml (hard risk limits), ops/go_live_checklist.md,
    fomo-bot/src/config/caps.ts (fomo-bot hard caps), fomo-bot/ops/go-live-checklist.md

Wildcards are judged by what they could MATCH (brace expansion + fnmatch), not by
how they look: bash rules for leading dots in the Bash tool, Windows rules (where
`*` matches dot-files) for PowerShell/cmd, ripgrep rules for the Grep/Glob tools.
Paths are compared case-insensitively with trailing dots/spaces and NTFS stream
suffixes removed, because the owner runs Windows. Input is decoded as UTF-8.
Fails closed: malformed input or an internal error results in DENY.
Standard library only, so it works before any project dependency is installed.

This is defense in depth, not a sandbox. Pattern checks can be evaded by a
determined process; the real backstops are (1) live credentials never exist
where Claude runs and (2) live mode and halt resets need typed confirmation on a
real terminal (TTY).
"""

from __future__ import annotations

import fnmatch
import json
import re
import sys
from typing import Any

# ---------------------------------------------------------------------------
# Shell command patterns
# ---------------------------------------------------------------------------

_VAR = r"(?:[A-Za-z0-9]+_)*LIVE"  # LIVE, SAMSULEK_LIVE, BOT_LIVE, ...
_TRUTHY = r"[\"']?(?:true|1|yes|on|y)\b"
_SECRETISH = r"[A-Za-z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE|MNEMONIC|SEED_PHRASE)[A-Za-z0-9_]*"
_REGISTRY_ENV = (
    r"\b(?:HKCU|HKLM|HKEY_CURRENT_USER|HKEY_LOCAL_MACHINE)\b:?[\\/]+(?:[^|;&\s'\"]*[\\/])?Environment\b"
)

LIVE_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(rf"\b{_VAR}\s*=\s*{_TRUTHY}", re.I), "sets LIVE to a truthy value"),
    (re.compile(rf"\b{_VAR}\s*=\s*(?:\$\(|`|\$\{{?\w)", re.I), "sets LIVE from a computed value"),
    (re.compile(rf"\bexport\s+{_VAR}\b", re.I), "exports a LIVE variable"),
    (re.compile(rf"env:[\\/]?{_VAR}\b", re.I), "sets LIVE (PowerShell env: drive)"),
    (re.compile(rf"env:[\\/]?['\"]?\s+-Name\s+['\"]?{_VAR}\b", re.I), "sets LIVE (PowerShell env: drive)"),
    (re.compile(rf"\bsetx?\s+{_VAR}\b", re.I), "sets LIVE (Windows)"),
    (re.compile(r"SetEnvironmentVariable", re.I), "sets a persistent environment variable"),
    (re.compile(_REGISTRY_ENV, re.I), "touches the registry environment (persistent variables)"),
    (re.compile(r"\bWin32_Environment\b", re.I), "touches persistent environment variables"),
    (re.compile(r"(?<![\w-])--live(?![\w-])", re.I), "passes --live"),
    (re.compile(r"(?<![\w-])--m(?:o(?:d(?:e)?)?)?(?:\s+|\s*=\s*)[\"']?live\b", re.I), "passes --mode live"),
    (re.compile(r"\bmode\s*:\s*[\"']?live\b", re.I), "sets mode: live in a config"),
]

OWNER_ONLY_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"\breset-halt\b", re.I), "resets a risk halt"),
    (re.compile(r"--clear-kill\b", re.I), "clears the kill switch"),
]
# Only when the command RUNS code (python -c, heredoc, pipe into an interpreter);
# mentioning these names in git grep / pytest -k is fine.
STATE_API_RE = re.compile(r"\b(?:RiskStateStore|clear_halt|clear_kill|_clear_flag|write_day|write_peak)\b")
CODE_EXEC_RE = re.compile(
    r"(?:\bpython[\d.]*|\bpy|\buv\s+run\s+python[\d.]*)\b[^|;&]*\s-c\b"
    r"|<<"
    r"|\|\s*(?:python[\d.]*|py|uv\s+run\s+python[\d.]*)\b",
    re.I,
)

# .env or .env.<anything> in any case, also followed by glob chars, ':' streams or dots.
# Does not match .venv, .envrc, os.environ, process.env.X, or env.example.
ENV_FILE_RE = re.compile(r"(?:^|[^\w.])\.env(?!\w)", re.I)
ENV_NAMES = (".env", ".env.local", ".env.production")
STATE_NAMES = (
    "state",
    "halt.json",
    "kill.json",
    "risk_day.json",
    "equity_peak.json",
    "ledger.json",
    "sim_broker.json",
    "state_history.jsonl",
    "run.lock",
)

KEYPAIR_RE = re.compile(r"(?:\.config[/\\]solana|\bid\.json\b|keypair[^\s/\\]*\.json)", re.I)

# Key material (fomo-bot keeps server secrets in a `secrets` folder and the live key in a
# `.key` file): any mention in a command is refused, whatever program would read it.
SECRET_DIR_IN_SHELL_RE = re.compile(r"(?:^|[\s/\\'\"=:~])secrets(?=$|[\s/\\'\";|&)])", re.I)
KEY_FILE_IN_SHELL_RE = re.compile(r"[\w./\\~-]\.(?:key|pem)\b", re.I)
KEY_SAMPLE_NAMES = ("wallet.key", "live-wallet.key", "server.pem")

# Owner-only fomo-bot commands: wallet creation and backup, arming live, applying a delayed
# loosening. The owner runs them by hand at the server.
FOMO_OWNER_ONLY_RE = re.compile(
    r"\b(?:wallet-create|wallet-backup|arm-live|apply-pending)\b|\bsigner\s+arm\b", re.I
)

# Docker commands that can print secrets or reach the signer.
DOCKER_SECRET_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (
        re.compile(r"\bdocker(?:-compose)?\b[^|;&]*\binspect\b", re.I),
        "docker inspect can print container environment and secret mounts",
    ),
    (
        re.compile(r"\bdocker(?:\s+compose|-compose)\b[^|;&]*\bconfig\b", re.I),
        "docker compose config prints the resolved configuration, secrets included",
    ),
    (
        re.compile(
            r"\bdocker(?:\s+compose|-compose)?\b[^|;&]*\b(?:exec|run|cp|attach|logs)\b[^|;&]*"
            r"\b(?:signer|secrets|live-wallet)\b",
            re.I,
        ),
        "docker command aimed at the signer, a secrets folder or the live wallet",
    ),
]

# fomo-bot runtime data (KILL flag, database, backups): only the bot and the owner touch it, reads
# included (the database holds the owner's Telegram id). Checked on text with '/' as the only slash.
FOMO_DATA_IN_SHELL_RE = re.compile(r"fomo-bot/data(?![\w-]|\.\w)", re.I)
# The same as it is written, `..` and all: for a command that writes.
FOMO_DATA_WRITTEN_RE = re.compile(r"fomo-bot[/\\]+data(?=$|[\s/\\'\";|&)])", re.I)
FOMO_APPDATA_IN_SHELL_RE = re.compile(
    r"(?:LOCALAPPDATA|AppData/Local)[%}'\")]*[\s/,'\"]+(?:-ChildPath\s+['\"]?)?fomo-bot(?![\w-]|\.\w)", re.I
)
# The same folder by its short name, when the command names fomo-bot or runs inside it.
_WORD_START = r"(?:^|(?<=[\s'\"=(,;|&<>{`@]))"
_HERE = r"(?:(?:\.{1,2}|\$PWD|\$\{PWD\}|\$\(pwd\))/)*"
_WORD_END = r"(?=$|[\s'\"`;|&<>)},:])"
DATA_FILE_RE = re.compile(
    _WORD_START + _HERE + r"data/(?![^\s'\"`;|&<>(),]*\.ts(?![\w-]|\.\w))", re.I
)
DATA_FOLDER_RE = re.compile(_WORD_START + _HERE + r"data" + _WORD_END + r"(?!\s*=(?!=))", re.I)
KILL_FILE_RE = re.compile(r"(?:^|(?<=[\s/'\"=(,;|&<>{`@]))(?<!-s )(?<!--signal[ =])KILL" + _WORD_END)
LIST_WORD_RE = re.compile(
    r"(?<![\w.-])(?:cd|pushd|ls|dir|find|tree|du|tar|Get-ChildItem|gci|Set-Location|sl)(?![\w.-])", re.I
)
FILE_MOVE_WORD_RE = re.compile(
    r"(?<![\w.-])(?:rm|rmdir|mv|cp|chmod|chown|shred|del|erase|rd|ri|Remove-Item|Move-Item|Copy-Item"
    r"|Rename-Item)(?![\w.-])",
    re.I,
)

# The owner's own programs of fomo-bot, by the launcher or by node.
FOMO_LAUNCHER_RE = re.compile(
    r"(?:^|[\s/;&|(@{])fomo(?:\.cmd)?(?:\s[^;|&\n]{0,200}?-(?:ArgumentList|Args)\b)?[\s,(@]+"
    r"(?:setup|start|pair|reset-halt)(?![\w.-])",
    re.I,
)
NODE_RUN_RE = re.compile(
    r"(?:^|[\s/;&|({=])(?:(?:node|tsx|ts-node|bun|deno)(?:\.exe|\.cmd)?|\$\{?NODE\}?|\$\((?:which|command\s+-v)\s+node\))"
    r"(?=\s|$)",
    re.I,
)
OWNER_PROGRAM_RE = re.compile(r"(?:^|[\s/=:,(<])(?:pair|reset-halt)\.ts(?![\w-]|\.\w)", re.I)
PAPER_PROGRAM_RE = re.compile(r"(?:^|[\s/=:,(<])(?:start|setup)\.ts(?![\w-]|\.\w)", re.I)
IMPORTED_PROGRAM_RE = re.compile(
    r"\b(?:import|from|require)\b[\s(]*[^\s;]*\bcli/(?:start|setup|pair|reset-halt)\.ts", re.I
)
DATA_OPTION_RE = re.compile(r"--data(?![\w-])(?:(?:\s+|=)(\S+))?")
TEMP_FOLDER_RE = re.compile(
    r"(?:/tmp|/var/tmp|\$TMPDIR|\$\{TMPDIR\}|(?i:%TEMP%|%TMP%|\$env:TEMP|\$env:TMP"
    r"|(?:[a-z]:)?(?:/[\w.~-]+)*/AppData/Local/Temp))/[\w~-][\w.~/-]*"
)
# The one exception to "reset-halt is owner-only": the tests of that program, run by node --test.
RESET_TEST_RUN_RE = re.compile(
    r"^[\s({'\"]*(?:(?:do|time|timeout\s+[\w.]+|(?!FOMO_)\w+=[\w./:$-]*)\s+)*(?:[\w./\\~$:-]*[/\\])?node(?:\.exe)?"
    r"\s(?:.*\s)?--test(?![\w-])",
    re.S,
)
RESET_TEST_FILE_RE = re.compile(
    r"(?<![\w./\\~$:-])(?:[\w./\\~$:-]*[/\\])?tests[/\\]unit[/\\]cli[/\\]reset-halt\.test\.ts(?![\w.-])"
)
BOT_TOKEN_SET_RE = re.compile(
    r"FOMO_BOT_TOKEN['\"\]]*\s*\+?=(?!=)"
    r"|\b(?:export|setx?|read|declare|typeset|local|readonly|printf\s+-v)\b[^;|&\n]{0,200}?\bFOMO_BOT_TOKEN\b"
    r"|env:[\\/]?['\"]?(?:\s+-Name\s+['\"]?)?FOMO_BOT_TOKEN\b"
    r"|\benv\s*\[\s*['\"]?FOMO_BOT_TOKEN\b",
    re.I,
)

# Prefixes after which a command word starts (so `cmd /c set`, `bash -c env`, `{ env; }` count).
_CMD_START = (
    r"(?:^|[;&|(`{]\s*|\b(?:then|do|else|command|builtin|exec|nohup|xargs|sudo|time)\s+"
    r"|\btimeout\s+\S+\s+|\b(?:ba|z|da)?sh\s+-c\s+|\bcmd(?:\.exe)?\s+/[ck]\s+)"
)

# Bare dump commands at a command start. Checked with quoted text blanked out.
BARE_DUMP_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (
        re.compile(
            _CMD_START + r"(?:(?:/usr)?/bin/)?"
            r"(?:export|declare|typeset|export\s+-p|declare\s+-[a-zA-Z]*|typeset\s+-[a-zA-Z]*"
            r"|compgen\s+-[a-zA-Z]*e[a-zA-Z]*)"
            r"\s*(?=$|[;&|)>`}])",
            re.I,
        ),
        "bare export/declare dumps environment variables",
    ),
    (
        # `set` alone dumps everything; `cmd /c set PREFIX` dumps matching variables.
        re.compile(_CMD_START + r"set(?:\s+[A-Za-z_]\w*)?\s*(?=$|[;&|)>`}])", re.I),
        "set dumps environment variables",
    ),
    (
        # `env` is only allowed as `env NAME=value ... command`
        re.compile(
            _CMD_START + r"(?:(?:/usr)?/bin/)?env(?=\s|$|[;&|)>`}])"
            r"(?!(?:\s+[A-Za-z_][A-Za-z0-9_]*=\S*)+\s+[^\s=;&|<>-])"
        ),
        "env without a command dumps environment variables",
    ),
]

# Everything else, checked on the raw text (double quotes still expand variables).
ENV_DUMP_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"\bprintenv\b", re.I), "printenv dumps environment variables"),
    (re.compile(r"/proc/\S*(?:environ|[*?\[])", re.I), "reads a process environment"),
    (
        re.compile(
            r"(?:Get-ChildItem|gci|dir|ls|Get-Item|gi|Get-Content|gc|type|cat)\s+"
            r"(?:-(?:Literal)?Path\s+)?env:",
            re.I,
        ),
        "dumps env (PowerShell)",
    ),
    (re.compile(r"\[(?:System\.)?Environment\]::GetEnvironmentVariables?\b", re.I), "reads env vars (.NET)"),
    (re.compile(r"\benvironb?\b|\bgetenv\b", re.I), "reads env vars from code"),
    (re.compile(r"\bprocess\.env\b|%ENV\b|\bruby\b[^|;&]*\bENV\b"), "reads env vars from code"),
    (re.compile(r"\bjq\b[^|;&]*(?:\benv\b|\$ENV\b)"), "reads env vars (jq)"),
    (re.compile(r"\$\{!"), "indirect variable expansion"),
    (re.compile(rf"\$\{{?{_SECRETISH}\}}?", re.I), "expands a secret-looking variable"),
    (re.compile(rf"\$\{{?env:{_SECRETISH}", re.I), "expands a secret-looking variable (PowerShell)"),
    (re.compile(rf"%{_SECRETISH}%", re.I), "expands a secret-looking variable (cmd)"),
]

# A dump command written in quotes as the command word itself: "env", 'set'.
QUOTED_CMD_DUMP_RE = re.compile(
    r"(?:^|[;&|(`{]\s*)[\"']+(?:env|printenv|set|export|declare|typeset)[\"']+(?=\s|$|[;&|)])", re.I
)

# Dumps hidden inside a quoted wrapper: bash -c "env", cmd /c "set" (checked on the quote-stripped text).
WRAPPED_DUMP_RE = re.compile(
    r"\b(?:(?:ba|z|da)?sh\s+-c|cmd(?:\.exe)?\s+/[ck]|powershell(?:\.exe)?\s+-c\w*|pwsh\s+-c\w*)\s+"
    r"(?:env|printenv|set|export|declare|typeset|Get-ChildItem\s+env:|gci\s+env:)(?=\s|$|[;&|)])",
    re.I,
)

RECURSIVE_SEARCH_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (
        re.compile(r"\b(?:grep|egrep|fgrep)\b[^|;&]*\s(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\b"),
        "recursive grep ignores .gitignore and can read .env; use the Grep tool",
    ),
    (
        re.compile(r"\brg\b[^|;&]*\s(?:-[a-zA-Z]*u[a-zA-Z]*|--no-ignore\S*|--hidden)\b"),
        "rg with ignore-overrides can read .env; use the Grep tool",
    ),
    (
        re.compile(r"\bgit\s+grep\b[^|;&]*--no-exclude-standard"),
        "git grep including ignored files can read .env; use the Grep tool",
    ),
    (
        re.compile(r"\b(?:Select-String|sls)\b[^|;&]*-Recurse|\bfindstr\b[^|;&]*\s/s\b", re.I),
        "recursive search ignores .gitignore and can read .env; use the Grep tool",
    ),
    (
        re.compile(
            r"\b(?:Get-ChildItem|gci|ls|dir)\b[^|]*\|\s*(?:Get-Content|gc|cat|type|Select-String|sls)\b"
            r"|\|\s*xargs\b[^|;&]*\b(?:cat|head|tail|less|more|grep|strings|type)\b"
            r"|-exec\s+(?:cat|head|tail|less|more|grep|strings)\b",
            re.I,
        ),
        "reads every listed file (would include .env); use the Read/Grep tools",
    ),
    (
        re.compile(r"\bgit\s+clean\b[^|;&]*\s-[a-zA-Z]*[xX]", re.I),
        "git clean -x deletes ignored files (secrets, bot state)",
    ),
    (
        re.compile(r"\bgit\s+stash\b[^|;&]*\s(?:-[a-zA-Z]*a[a-zA-Z]*|--a(?:l(?:l)?)?)(?=\s|$|=)"),
        "git stash --all removes ignored files (secrets, bot state)",
    ),
]

FUNDS_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (
        re.compile(r"\bsolana\s+(?:transfer|pay|withdraw\S*|delegate\S*|stake\S*|close\S*)\b", re.I),
        "moves funds via the Solana CLI",
    ),
    (
        re.compile(r"\bspl-token\s+(?:transfer|burn|close|wrap|unwrap|approve|withdraw\S*)\b", re.I),
        "moves tokens via spl-token",
    ),
    (re.compile(r"\bsolana-keygen\b", re.I), "creates or recovers a wallet"),
]

# Commands that write/delete files. `2>&1`, `>/dev/null`, `$null`, `nul` and `->` are not writes.
SHELL_WRITE_HINT_RE = re.compile(
    r"(?:(?<![-=])>(?!&|>?\s*(?:/dev/null|\$null|nul)\b)|\b(?:sed|perl)\b[^|;&]*\s-i|\s-delete\b"
    r"|\b(?:rm|rmdir|mv|cp|tee|chmod|chown|truncate|ln|dd|install|unlink|touch|shred)\b"
    r"|\bgit\s+(?:checkout|restore|rm|mv|reset|stash|apply|am)\b"
    r"|\b(?:Remove-Item|Set-Content|Add-Content|Out-File|Copy-Item|Move-Item|Rename-Item|New-Item"
    r"|Clear-Content|Clear-Item|del|erase|rd|ren|move|copy|ri|sc|ac)\b"
    r"|\b(?:open|write_text|write_bytes|unlink|remove|rmtree|replace|rename)\s*\("
    r"|\b(?:writeFile|appendFile|copyFile|truncate|unlink|rename|mkdir|rm|cp)Sync\b"
    r"|\b(?:writeFile|appendFile|copyFile|createWriteStream|rename|mkdir|sqlite3)\b)",
    re.I,
)

# Bot runtime state (halt/kill flags, ledger): only the bot and the owner touch it.
STATE_IN_SHELL_RE = re.compile(
    r"(?:^|[\s/\\'\"=$(])state(?=$|[\s\"'/\\;|&)])"
    r"|\b(?:halt|kill|risk_day|equity_peak|ledger|sim_broker|state_history|run)\.(?:json|jsonl|lock)\b",
    re.I,
)

# Guardrail files: changing them needs the owner's explicit approval.
PROTECTED_IN_SHELL_RE = re.compile(
    r"(?:\.claude[/\\](?:settings[^\s/\\'\"]*\.json|hooks\b)"
    r"|config[/\\]risk\.ya?ml"
    r"|ops[/\\]go_live_checklist\.md"
    r"|fomo-bot[/\\]src[/\\]config[/\\]caps\.ts"
    r"|fomo-bot[/\\]ops[/\\]go-live-checklist\.md"
    r"|(?<![\w.-])(?:caps\.ts|go-live-checklist\.md)(?![\w-]|\.\w))",
    re.I,
)
DISABLE_HOOKS_RE = re.compile(r"disableAllHooks", re.I)
# Signs that a command is interpreted with Windows wildcard rules (`*` matches dot-files).
WINDOWS_SHELL_RE = re.compile(
    r"\b(?:powershell|pwsh|cmd(?:\.exe)?|findstr|Select-String|sls|Get-Content|gc|Get-ChildItem|gci"
    r"|Remove-Item|ri|Copy-Item|Move-Item|type|dir|del|erase)\b",
    re.I,
)

# ---------------------------------------------------------------------------
# Wildcard semantics
# ---------------------------------------------------------------------------

_WORD_SPLIT_RE = re.compile(r"[\s;|&<>()`]+")
_GLOB_CHARS = frozenset("*?[{")


def brace_expand(word: str, budget: int = 64) -> list[str]:
    m = re.search(r"\{([^{}]*)\}", word)
    if not m or budget <= 0:
        return [word]
    out: list[str] = []
    for alt in m.group(1).split(","):
        out.extend(brace_expand(word[: m.start()] + alt + word[m.end() :], budget - 1))
        if len(out) > 256:
            break
    return out


def pattern_matches(pattern: str, names: tuple[str, ...], dotfiles_need_explicit_dot: bool) -> bool:
    """Could glob ``pattern`` (one path segment) match any of ``names``?"""
    pat = pattern.lower()
    for name in names:
        if dotfiles_need_explicit_dot and name.startswith(".") and not pat.startswith("."):
            # bash: a leading '*', '?' or '[...]' never matches a leading dot... except we
            # fail closed for bracket/? forms, which some shells and options do allow.
            if pat.startswith("*"):
                continue
        if fnmatch.fnmatchcase(name, pat):
            return True
    return False


def _segments(alt: str, last_only: bool) -> list[str]:
    segs = [s for s in re.split(r"[\\/]+", alt) if s]
    return segs[-1:] if last_only else segs


def glob_could_match(
    text: str, names: tuple[str, ...], dotfiles_need_explicit_dot: bool, *, last_only: bool
) -> bool:
    """Could any wildcard word in ``text`` match one of ``names``?

    ``last_only``: compare only the final path segment (for FILE names like .env);
    otherwise any segment (for the state FOLDER and its files).
    """
    for word in _WORD_SPLIT_RE.split(text):
        w = word.strip("'\"")
        if not w or not (set(w) & _GLOB_CHARS):
            continue
        for alt in brace_expand(w):
            for seg in _segments(alt, last_only):
                seg = seg.split(":", 1)[0]  # NTFS stream suffix (or a drive letter: harmless)
                if seg and pattern_matches(seg.rstrip(" ."), names, dotfiles_need_explicit_dot):
                    return True
    return False


def key_file_glob(text: str, dotfiles_need_explicit_dot: bool) -> bool:
    """Could a wildcard word with an extension-like last segment (``*.key``, ``*.*``) match a key file?"""
    for word in _WORD_SPLIT_RE.split(text):
        w = word.strip("'\"")
        if not w or not (set(w) & _GLOB_CHARS):
            continue
        for alt in brace_expand(w):
            for seg in _segments(alt, last_only=True):
                seg = seg.split(":", 1)[0].rstrip(" ")
                if "." in seg and pattern_matches(seg, KEY_SAMPLE_NAMES, dotfiles_need_explicit_dot):
                    return True
    return False


def fomo_data_glob(text: str, dotfiles_need_explicit_dot: bool, *, writes: bool) -> bool:
    """Could a wildcard word name fomo-bot/data (``fomo-bot/*``, ``fomo-bot/d*``, ``*/data``)?

    Two wildcards in a row (``src/*/*``) count only for a command that writes.
    """
    for word in _WORD_SPLIT_RE.split(text):
        w = word.strip("'\"")
        if not w or not (set(w) & _GLOB_CHARS):
            continue
        for alt in brace_expand(w):
            segs = [s.split(":", 1)[0].rstrip(" .") for s in re.split(r"[\\/]+", alt) if s]
            for i in range(len(segs) - 1):
                if not writes and set(segs[i]) & _GLOB_CHARS and set(segs[i + 1]) & _GLOB_CHARS:
                    continue
                if pattern_matches(segs[i], ("fomo-bot",), dotfiles_need_explicit_dot) and pattern_matches(
                    segs[i + 1], ("data",), dotfiles_need_explicit_dot
                ):
                    return True
    return False


# ---------------------------------------------------------------------------
# fomo-bot: its data folder, the owner's programs, the bot token
# ---------------------------------------------------------------------------

_PATH_STOP = r"\s/'\"=:(,;|&<>`"
_DOT_RE = re.compile(r"/(?:\./)+")
_DOTDOT_RE = re.compile(rf"(?<![^{_PATH_STOP}])(?!\.\.?/)[^{_PATH_STOP}]+/\.\./")


def slashed(text: str) -> str:
    """One kind of slash, never two in a row; lines that go on with a backslash or back-tick joined."""
    return re.sub(r"[\\/]+", "/", re.sub(r"[\\`^]\r?\n", " ", text))


def resolve_dots(text: str) -> str:
    """``/./`` and ``x/../`` taken out of every path in a text that went through ``slashed``."""
    before = ""
    while before != text:
        before = text
        text = _DOTDOT_RE.sub("", _DOT_RE.sub("/", text))
    return text


def single_commands(text: str) -> list[str]:
    return re.split(r"[;&|\r\n]+", text)


def in_fomo_bot(command: str, cwd: str) -> bool:
    return "fomo-bot" in command.lower() or "fomo-bot" in _norm(cwd).split("/")


def without_reset_test(command: str) -> str:
    """The command without the reset program's test file where ``node --test`` runs it."""
    parts = re.split(r"([;&|\r\n]+)", command)
    return "".join(
        RESET_TEST_FILE_RE.sub("", p) if RESET_TEST_RUN_RE.search(p) else p for p in parts
    )


def on_temp_folder(single: str) -> bool:
    """``--data`` is there, and every one names a folder below a temp folder, written out."""
    given = [m.group(1) or "" for m in DATA_OPTION_RE.finditer(single)]
    return bool(given) and all(TEMP_FOLDER_RE.fullmatch(d) and ".." not in d.split("/") for d in given)


def check_fomo_data(command: str, cwd: str, windows: bool, writes: bool) -> Decision:
    """G1 and G2 of PHASE3_DESIGN s.24.29."""
    unquoted = re.sub(r"['\"`^]", "", command)
    texts = [resolve_dots(slashed(v)) for v in (command, unquoted, re.sub(r"[\\'\"`^]", "", command))]
    denied = ("deny", "Blocked: fomo-bot runtime data (KILL flag, database) belongs to the bot and the owner, reads too.")
    if writes and (
        FOMO_DATA_WRITTEN_RE.search(command)
        or FOMO_DATA_WRITTEN_RE.search(re.sub(r"[\\'\"`^]", "", command))
        or fomo_data_glob(command, dotfiles_need_explicit_dot=not windows, writes=True)
    ):
        return denied
    for text in texts:
        if FOMO_DATA_IN_SHELL_RE.search(text) or FOMO_APPDATA_IN_SHELL_RE.search(text):
            return denied
        if fomo_data_glob(text, dotfiles_need_explicit_dot=not windows, writes=writes):
            return denied
        if not in_fomo_bot(command, cwd):
            continue
        if DATA_FILE_RE.search(text) or (writes and KILL_FILE_RE.search(text)):
            return denied
        for single in single_commands(text):
            # A mere `>` beside the word is no write to the folder: `grep data x.ts > out`.
            touches = LIST_WORD_RE.search(single) or SHELL_WRITE_HINT_RE.search(single.replace(">", " "))
            if touches and DATA_FOLDER_RE.search(single):
                return denied
            if data_folder_glob(single, windows, below=True):
                return denied
            moved = FILE_MOVE_WORD_RE.search(single)
            if moved and data_folder_glob(single[moved.end() :], windows):
                return denied
    return None


def data_folder_glob(text: str, windows: bool, *, below: bool = False) -> bool:
    """Could a wildcard word mean ``data`` right here (``*``, ``./d*``, ``dat?/run``)?

    ``below``: only a word that goes on below it and has a letter in that part (``d*/bot.db``, not ``*/x``).
    """
    for word in _WORD_SPLIT_RE.split(text):
        w = re.sub(r"^(?:\.{1,2}/)+", "", word.strip("'\""))
        if w and set(w) & _GLOB_CHARS:
            for alt in brace_expand(w):
                segs = _segments(alt, last_only=False)
                if below and (len(segs) < 2 or not segs[0][:1].isalpha()):
                    continue
                if segs and pattern_matches(segs[0], ("data",), dotfiles_need_explicit_dot=not windows):
                    return True
    return False


def check_fomo_programs(command: str) -> Decision:
    """G5, G6 and G8 of PHASE3_DESIGN s.24.29."""
    if BOT_TOKEN_SET_RE.search(command) or BOT_TOKEN_SET_RE.search(re.sub(r"[\\'\"`^]", "", command)):
        return ("deny", "Blocked: command sets the bot's Telegram token. Only the owner does, on their own PC.")
    plain = slashed(re.sub(r"['\"]|`(?!\r?\n)|\^(?!\r?\n)", "", command))
    owner = ("deny", "Blocked: setup, start, pair and reset-halt of fomo-bot are the owner's, typed by hand.")
    if FOMO_LAUNCHER_RE.search(plain):
        return owner
    if NODE_RUN_RE.search(plain) and IMPORTED_PROGRAM_RE.search(plain):
        return owner
    for single in single_commands(plain):
        run = NODE_RUN_RE.search(single)
        if run is None:
            continue
        given = single[run.end() :]
        if OWNER_PROGRAM_RE.search(given):
            return owner
        if PAPER_PROGRAM_RE.search(given) and not on_temp_folder(given):
            return ("deny", "Blocked: start.ts and setup.ts only with --data and a folder written out below a temp folder.")
    return None


# ---------------------------------------------------------------------------
# File-tool path patterns (applied to normalised, lower-case paths)
# ---------------------------------------------------------------------------

PROTECTED_PATH_RES = [
    re.compile(r"(?:^|/)\.claude/settings[^/]*\.json$"),
    re.compile(r"(?:^|/)\.claude/hooks(?:/|$)"),
    re.compile(r"(?:^|/)config/risk\.ya?ml$"),
    re.compile(r"(?:^|/)ops/go_live_checklist\.md$"),
    re.compile(r"(?:^|/)fomo-bot/src/config/caps\.ts$"),
    re.compile(r"(?:^|/)fomo-bot/ops/go-live-checklist\.md$"),
]
STATE_PATH_RE = re.compile(r"(?:^|/)state(?:/|$)")
FOMO_DATA_PATH_RE = re.compile(r"(?:^|/)(?:fomo-bot/data|(?:appdata/local|%?localappdata%?)/fomo-bot)(?:/|$)")
FOMO_ABOVE_DATA_RE = re.compile(r"(?:^|/)(?:appdata(?:/local)?|%?localappdata%?)$")
PROC_ENVIRON_RE = re.compile(r"^/proc/.*/environ$")

FILE_TOOLS = {"Read", "Edit", "Write", "MultiEdit", "NotebookEdit", "NotebookRead"}
WRITE_TOOLS = {"Edit", "Write", "MultiEdit", "NotebookEdit"}
SHELL_TOOLS = {"Bash", "PowerShell", "Monitor"}
_DRIVE_RE = re.compile(r"^[a-z]:$", re.I)


def _norm(path: str) -> str:
    """Lower-case, forward slashes, no NTFS stream suffix, no trailing dots/spaces, no '//' or '/./'."""
    out: list[str] = []
    segs = path.replace("\\", "/").strip().split("/")
    for i, seg in enumerate(segs):
        if seg == "." or (seg == "" and 0 < i < len(segs) - 1):
            continue
        if seg == "..":
            out.append(seg)
            continue
        if ":" in seg and not (i == 0 and _DRIVE_RE.match(seg)):
            seg = seg.split(":", 1)[0]
        out.append(seg.rstrip(" .").lower())
    return "/".join(out)


def is_secret_path(path: str) -> bool:
    p = _norm(path)
    name = p.rsplit("/", 1)[-1]
    if name == ".env" or name.startswith(".env."):
        return True
    if name == "id.json" or ("keypair" in name and name.endswith(".json")):
        return True
    if name.endswith((".key", ".pem")) or "secrets" in p.split("/"):
        return True
    return ".config/solana" in p or bool(PROC_ENVIRON_RE.match(p))


def is_protected_path(path: str) -> bool:
    p = _norm(path)
    return any(r.search(p) for r in PROTECTED_PATH_RES)


def is_state_path(path: str) -> bool:
    return bool(STATE_PATH_RE.search(_norm(path)))


def full_path(path: str, cwd: str) -> str:
    """The path joined to ``cwd`` when it is not absolute, without ``..``."""
    p = _norm(path)
    absolute = p.startswith(("/", "~", "%", "$")) or bool(_DRIVE_RE.match(p.split("/", 1)[0]))
    return resolve_dots(p if absolute or not cwd else _norm(f"{cwd}/{p}"))


def is_fomo_data_path(path: str, cwd: str = "") -> bool:
    return any(FOMO_DATA_PATH_RE.search(p) for p in (_norm(path), resolve_dots(_norm(path)), full_path(path, cwd)))


def search_in_fomo_data(path: str, glob: str, cwd: str) -> bool:
    """Could a Grep or Glob call look into fomo-bot's data folder?

    `**` alone as a part does not count: ripgrep skips the ignored folder, Glob gives names only.
    """
    base = (full_path(path, cwd) if path else _norm(cwd)).rstrip("/")
    if path and (FOMO_ABOVE_DATA_RE.search(base) or is_fomo_data_path(path, cwd)):
        return True
    if not glob:
        return False
    for whole in (glob, f"{base}/{glob}"):
        for alt in brace_expand(resolve_dots(slashed(whole))):
            p = _norm(alt)
            segs = [s for s in p.split("/") if s and s != "**"]
            if FOMO_DATA_PATH_RE.search(p) or FOMO_DATA_PATH_RE.search("/".join(segs)):
                return True
            for i in range(len(segs) - 1):
                if segs[i] == "fomo-bot" and pattern_matches(segs[i + 1], ("data",), dotfiles_need_explicit_dot=False):
                    return True
    return False


def secret_glob(pattern: str) -> bool:
    """True if a Grep/Glob path or glob could target .env, keypair, .key/.pem files or a `secrets` folder.

    ripgrep rules: `*` matches dots. Plain `*` and `**` segments are not compared with `secrets`,
    so ordinary globs such as ``src/**/*.py`` stay usable; ignore files still skip those folders.
    """
    p = _norm(pattern)
    if is_secret_path(p) or "keypair" in p or ENV_FILE_RE.search(p):
        return True
    for alt in brace_expand(pattern):
        segs = _segments(alt, last_only=False)
        for i, seg in enumerate(segs):
            if i == len(segs) - 1 and pattern_matches(
                seg, (*ENV_NAMES, "id.json", *KEY_SAMPLE_NAMES), dotfiles_need_explicit_dot=False
            ):
                return True
            if seg not in ("*", "**") and pattern_matches(seg, ("secrets",), dotfiles_need_explicit_dot=False):
                return True
    return False


# ---------------------------------------------------------------------------
# Decisions
# ---------------------------------------------------------------------------

Decision = tuple[str, str] | None  # ("deny"|"ask", reason) or None = no opinion


def check_shell(command: str, tool: str = "Bash", cwd: str = "") -> Decision:
    windows = tool == "PowerShell" or bool(WINDOWS_SHELL_RE.search(command))
    # Variants: raw; quotes/escapes removed (catches L\IVE=true, "--li""ve", L`IVE);
    # quoted text blanked (so grep alternations like "a|env" aren't read as pipes).
    stripped = re.sub(r"[\\'\"`^]", "", command)
    dequoted = re.sub(r"'[^']*'|\"[^\"]*\"", "''", command)

    for cmd in (command, stripped):
        for pat, why in LIVE_PATTERNS:
            if pat.search(cmd):
                return ("deny", f"Blocked: command {why}. Only the owner starts live mode, by hand.")
        for pat, why in OWNER_ONLY_PATTERNS:
            if pat.search(without_reset_test(cmd)):
                return ("deny", f"Blocked: command {why}. Only the owner does that, by hand at a terminal.")
        if ENV_FILE_RE.search(cmd):
            return ("deny", "Blocked: command touches a .env file. Claude never reads secrets.")
        if KEYPAIR_RE.search(cmd):
            return ("deny", "Blocked: command touches a wallet keypair file.")
        if SECRET_DIR_IN_SHELL_RE.search(cmd) or KEY_FILE_IN_SHELL_RE.search(cmd):
            return ("deny", "Blocked: command touches a secrets folder or a .key/.pem file. Claude never reads secrets.")
        if FOMO_OWNER_ONLY_RE.search(cmd):
            return (
                "deny",
                "Blocked: wallet creation and backup, arming live and applying delayed changes are owner-only.",
            )
        for pat, why in DOCKER_SECRET_PATTERNS:
            if pat.search(cmd):
                return ("deny", f"Blocked: {why}. Claude never reads secrets.")
        for pat, why in FUNDS_PATTERNS:
            if pat.search(cmd):
                return ("deny", f"Blocked: command {why}. Only the owner moves funds or manages wallets.")
    programs = check_fomo_programs(command)
    if programs is not None:
        return programs
    if CODE_EXEC_RE.search(command) and STATE_API_RE.search(command):
        return ("deny", "Blocked: code calling the risk-state API. Only the bot and the owner change risk state.")
    if glob_could_match(command, ENV_NAMES, dotfiles_need_explicit_dot=not windows, last_only=True):
        return ("deny", "Blocked: a wildcard in this command could match the .env file. Name files explicitly.")
    if key_file_glob(command, dotfiles_need_explicit_dot=not windows):
        return ("deny", "Blocked: a wildcard in this command could match a .key or .pem file. Name files explicitly.")
    # Anchored "bare command" dumps are checked with quoted text blanked out (a grep
    # alternation like "a|env" is not a pipe); everything else is checked on the raw text.
    for pat, why in BARE_DUMP_PATTERNS:
        if pat.search(dequoted):
            return ("deny", f"Blocked: {why}. Claude never prints secrets.")
    for pat, why in ENV_DUMP_PATTERNS:
        if pat.search(command):
            return ("deny", f"Blocked: {why}. Claude never prints secrets.")
    if QUOTED_CMD_DUMP_RE.search(command):
        return ("deny", "Blocked: quoted command dumps environment variables. Claude never prints secrets.")
    if WRAPPED_DUMP_RE.search(stripped):
        return ("deny", "Blocked: wrapped command dumps environment variables. Claude never prints secrets.")
    for pat, why in RECURSIVE_SEARCH_PATTERNS:
        if pat.search(command):
            return ("deny", f"Blocked: {why}.")
    writes = SHELL_WRITE_HINT_RE.search(dequoted) or SHELL_WRITE_HINT_RE.search(command)
    if writes and (
        STATE_IN_SHELL_RE.search(command)
        or STATE_IN_SHELL_RE.search(stripped)
        or glob_could_match(command, STATE_NAMES, dotfiles_need_explicit_dot=not windows, last_only=False)
    ):
        return ("deny", "Blocked: command may modify bot state (halt/kill flags, ledger). Owner only.")
    data = check_fomo_data(command, cwd, windows, bool(writes))
    if data is not None:
        return data
    for cmd in (command, stripped):
        if DISABLE_HOOKS_RE.search(cmd):
            return ("ask", "Command mentions disableAllHooks. Owner approval required.")
        if PROTECTED_IN_SHELL_RE.search(cmd) and writes:
            return ("ask", "Command may modify a guardrail file. Owner approval required.")
    return None


def check_file_tool(tool: str, tool_input: dict[str, Any], cwd: str = "") -> Decision:
    path = str(
        tool_input.get("file_path") or tool_input.get("notebook_path") or tool_input.get("path") or ""
    )
    if path and is_secret_path(path):
        return ("deny", "Blocked: .env, keypair, .key/.pem, secrets-folder and process-environment files are off-limits.")
    if tool in WRITE_TOOLS and path and is_state_path(path):
        return ("deny", "Blocked: bot runtime state (halt/kill flags, ledger) is written only by the bot.")
    if path and is_fomo_data_path(path, cwd):
        return ("deny", "Blocked: fomo-bot runtime data (KILL flag, database) belongs to the bot and the owner, reads too.")
    if tool in WRITE_TOOLS and path and is_protected_path(path):
        return ("ask", f"Editing guardrail file {path} needs the owner's explicit approval.")
    return None


def check_search_tool(path_like_values: list[Any], cwd: str = "") -> Decision:
    for val in path_like_values:
        if isinstance(val, str) and val and secret_glob(val):
            return ("deny", "Blocked: search could include .env, keypair, .key/.pem files or a secrets folder.")
    path, glob = (v if isinstance(v, str) else "" for v in path_like_values)
    if search_in_fomo_data(path, glob, cwd):
        return ("deny", "Blocked: search could look into fomo-bot runtime data (KILL flag, database).")
    return None


def decide(payload: dict[str, Any]) -> Decision:
    tool = str(payload.get("tool_name", ""))
    tool_input = payload.get("tool_input") or {}
    cwd = payload.get("cwd")
    cwd = cwd if isinstance(cwd, str) else ""
    if not isinstance(tool_input, dict):
        return ("deny", "Guard hook: unexpected tool_input shape; failing closed.")
    if tool in SHELL_TOOLS:
        return check_shell(str(tool_input.get("command", "")), tool, cwd)
    if tool in FILE_TOOLS:
        return check_file_tool(tool, tool_input, cwd)
    if tool == "Grep":  # Grep's `pattern` is the regex, not a path
        return check_search_tool([tool_input.get("path"), tool_input.get("glob")], cwd)
    if tool == "Glob":
        return check_search_tool([tool_input.get("path"), tool_input.get("pattern")], cwd)
    return None


def emit(decision: str, reason: str) -> None:
    out = {
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": decision,
            "permissionDecisionReason": reason,
        }
    }
    sys.stdout.write(json.dumps(out))


def main() -> int:
    try:
        # Claude Code sends UTF-8. Never decode with the Windows ANSI code page.
        raw = sys.stdin.buffer.read().decode("utf-8")
        payload = json.loads(raw or "{}")
        if not isinstance(payload, dict):
            raise ValueError("payload is not an object")
        result = decide(payload)
    except Exception as exc:  # fail closed
        emit("deny", f"Guard hook error ({type(exc).__name__}); failing closed.")
        return 0
    if result is not None:
        emit(*result)
    # No output = no opinion: the normal permission flow continues.
    # Never emit "allow": that would skip the owner's permission prompts.
    return 0


if __name__ == "__main__":
    sys.exit(main())

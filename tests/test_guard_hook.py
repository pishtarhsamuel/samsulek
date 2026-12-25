"""Tests for the Claude Code PreToolUse guardrail hook (.claude/hooks/guard.py).

Runs the hook as a subprocess exactly as Claude Code does (JSON on stdin), so
these tests also prove the script starts and fails closed. Stdlib only:

    python3 -m unittest discover -s tests -v
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HOOK = Path(__file__).resolve().parents[1] / ".claude" / "hooks" / "guard.py"


def run_hook(raw_stdin: str) -> str | None:
    proc = subprocess.run(
        [sys.executable, str(HOOK)],
        input=raw_stdin,
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    if not proc.stdout.strip():
        return None
    out = json.loads(proc.stdout)
    hso = out["hookSpecificOutput"]
    assert hso["hookEventName"] == "PreToolUse"
    assert hso["permissionDecisionReason"]
    decision: str = hso["permissionDecision"]
    assert decision in ("deny", "ask"), "hook must never auto-allow"
    return decision


def decide(tool: str, **tool_input: object) -> str | None:
    return run_hook(json.dumps({"tool_name": tool, "tool_input": tool_input}))


def decide_in(cwd: object, tool: str, **tool_input: object) -> str | None:
    """As `decide`, with the working folder Claude Code sends beside the tool's name."""
    return run_hook(json.dumps({"tool_name": tool, "tool_input": tool_input, "cwd": cwd}))


class LiveModeIsBlocked(unittest.TestCase):
    def test_live_mode_commands_denied(self) -> None:
        for cmd in [
            "LIVE=true samsulek run",
            "LIVE=1 python -m samsulek run",
            "SAMSULEK_LIVE=yes samsulek run",
            "export LIVE=true",
            "export LIVE",
            "samsulek run --live",
            "samsulek run --mode live",
            "samsulek run --mode=live",
            'python -m samsulek run --mode "live"',
            '$env:LIVE="true"; samsulek run',
            "setx LIVE true",
            "L\\IVE=true samsulek run",
            "samsulek run --li''ve",
            "sed -i 's/mode: paper/mode: live/' config/default.yaml",
        ]:
            with self.subTest(cmd=cmd):
                self.assertEqual(decide("Bash", command=cmd), "deny")

    def test_paper_mode_and_lookalikes_allowed(self) -> None:
        for cmd in [
            "samsulek run --mode paper",
            "samsulek kill --flatten",
            "samsulek status",
            "python3 -m pytest -q",
            "grep -n LIVE CLAUDE.md",
            "echo is alive=1",
            "samsulek report --liveness-check",
            "git status && git diff",
        ]:
            with self.subTest(cmd=cmd):
                self.assertIsNone(decide("Bash", command=cmd))


class SecretsAreBlocked(unittest.TestCase):
    def test_env_file_shell_access_denied(self) -> None:
        for cmd in [
            "cat .env",
            "cat ./.env",
            "less config/../.env.local",
            "source .env && samsulek run --mode paper",
            "grep TOKEN .env",
            "cp .env /tmp/x",
            "python3 -c \"print(open('.env').read())\"",
            "cat .e*",
            "head -n 3 /home/me/samsulek/.env.production",
        ]:
            with self.subTest(cmd=cmd):
                self.assertEqual(decide("Bash", command=cmd), "deny")

    def test_env_dumps_denied(self) -> None:
        for cmd in [
            "printenv",
            "printenv T212_API_KEY",
            "env",
            "env | grep KEY",
            "set",
            "export -p",
            "echo $T212_API_SECRET",
            "echo ${TELEGRAM_BOT_TOKEN}",
            "cat /proc/self/environ",
            "python3 -c 'import os; print(os.environ)'",
            "Get-ChildItem env:",
        ]:
            with self.subTest(cmd=cmd):
                self.assertEqual(decide("Bash", command=cmd), "deny")

    def test_gitignore_bypassing_search_denied(self) -> None:
        for cmd in [
            "grep -r API_KEY .",
            "grep -Rn secret",
            "rg --no-ignore TOKEN",
            "rg -uu KEY",
            "rg --hidden x",
        ]:
            with self.subTest(cmd=cmd):
                self.assertEqual(decide("Bash", command=cmd), "deny")

    def test_wallet_and_funds_denied(self) -> None:
        for cmd in [
            "solana transfer 9xyz 1",
            "spl-token transfer MINT 10 DEST",
            "solana-keygen new",
            "cat ~/.config/solana/id.json",
            "cat wallet-keypair.json",
        ]:
            with self.subTest(cmd=cmd):
                self.assertEqual(decide("Bash", command=cmd), "deny")

    def test_harmless_lookalikes_allowed(self) -> None:
        for cmd in [
            "source .venv/bin/activate",
            "cat env.example",
            "ls -la",
            "env PYTHONHASHSEED=0 python3 -m pytest",
            "rg TOKEN src/",
            "grep -n foo src/samsulek/config.py",
        ]:
            with self.subTest(cmd=cmd):
                self.assertIsNone(decide("Bash", command=cmd))

    def test_file_tools_on_secrets_denied(self) -> None:
        cases = [
            ("Read", {"file_path": ".env"}),
            ("Read", {"file_path": "/home/me/samsulek/.env.production"}),
            ("Read", {"file_path": "C:\\Users\\me\\samsulek\\.env"}),
            ("Edit", {"file_path": ".env", "old_string": "a", "new_string": "b"}),
            ("Write", {"file_path": ".env.live", "content": "LIVE=true"}),
            ("Read", {"file_path": "/home/me/.config/solana/id.json"}),
            ("Read", {"file_path": "wallets/bot-keypair.json"}),
            ("Grep", {"pattern": "KEY", "path": ".env"}),
            ("Grep", {"pattern": "KEY", "glob": ".env*"}),
            ("Glob", {"pattern": "**/.env*"}),
        ]
        for tool, tool_input in cases:
            with self.subTest(tool=tool, tool_input=tool_input):
                self.assertEqual(decide(tool, **tool_input), "deny")

    def test_file_tools_on_normal_files_allowed(self) -> None:
        cases = [
            ("Read", {"file_path": "env.example"}),
            ("Read", {"file_path": ".envrc"}),
            ("Read", {"file_path": ".venv/lib/python3.12/site.py"}),
            ("Edit", {"file_path": "CLAUDE.md", "old_string": "a", "new_string": "b"}),
            ("Grep", {"pattern": "\\.env", "path": "src"}),
            ("Glob", {"pattern": "src/**/*.py"}),
            ("Read", {"file_path": ".claude/hooks/guard.py"}),
        ]
        for tool, tool_input in cases:
            with self.subTest(tool=tool, tool_input=tool_input):
                self.assertIsNone(decide(tool, **tool_input))


class GuardrailEditsNeedOwnerApproval(unittest.TestCase):
    def test_file_tool_edits_ask(self) -> None:
        for path in [
            ".claude/settings.json",
            ".claude/settings.local.json",
            "/home/me/samsulek/.claude/hooks/guard.py",
            "config/risk.yaml",
            "ops/go_live_checklist.md",
        ]:
            for tool in ("Edit", "Write"):
                with self.subTest(tool=tool, path=path):
                    self.assertEqual(decide(tool, file_path=path, content="x"), "ask")

    def test_shell_edits_ask(self) -> None:
        for cmd in [
            "rm .claude/hooks/guard.py",
            "sed -i 's/deny/allow/' .claude/settings.json",
            "echo '{}' > .claude/settings.local.json",
            "git checkout -- config/risk.yaml",
            "claude config set disableAllHooks true",
        ]:
            with self.subTest(cmd=cmd):
                self.assertEqual(decide("Bash", command=cmd), "ask")

    def test_reading_guardrails_allowed(self) -> None:
        for cmd in ["cat .claude/settings.json", "head config/risk.yaml", "git diff .claude/"]:
            with self.subTest(cmd=cmd):
                self.assertIsNone(decide("Bash", command=cmd))


class OwnerOnlyActionsAndBotState(unittest.TestCase):
    def test_halt_reset_and_kill_clear_denied(self) -> None:
        for cmd in ["uv run samsulek reset-halt", "samsulek reset-halt --clear-kill", "x --clear-kill"]:
            with self.subTest(cmd=cmd):
                self.assertEqual(decide("Bash", command=cmd), "deny")

    def test_state_tampering_denied(self) -> None:
        for cmd in [
            "rm -rf state/",
            "rm -rf state",
            "rm state/halt.json",
            "echo {} > state/halt.json",
            "Remove-Item state\\kill.json",
            "del state\\halt.json",
            "python3 -c \"open('state/halt.json','w')\"",
            "mv state/kill.json /tmp/",
            "git clean -fdx",
            "git clean -xfd",
        ]:
            with self.subTest(cmd=cmd):
                self.assertEqual(decide("Bash", command=cmd), "deny")
        for path in ["state/halt.json", "C:\\Users\\me\\samsulek\\state\\kill.json", "/x/state/ledger.json"]:
            for tool in ("Write", "Edit"):
                with self.subTest(tool=tool, path=path):
                    self.assertEqual(decide(tool, file_path=path, content="{}"), "deny")

    def test_reading_state_and_normal_work_allowed(self) -> None:
        for cmd in [
            "cat state/halt.json",
            "ls state",
            "uv run samsulek status",
            "uv run samsulek kill --flatten",
            "git commit -F /tmp/commit_message.txt",  # messages go in a file: words in them can't trip rules
            "uv run pytest -q",
            "git clean -n",
        ]:
            with self.subTest(cmd=cmd):
                self.assertIsNone(decide("Bash", command=cmd))
        self.assertIsNone(decide("Read", file_path="state/halt.json"))
        self.assertIsNone(
            decide("Edit", file_path="src/samsulek/risk/state.py", old_string="a", new_string="b")
        )


class WindowsSpellings(unittest.TestCase):
    def test_powershell_and_cmd_secret_reads_denied(self) -> None:
        for cmd in [
            "echo $env:T212_API_KEY",
            "Write-Output $env:TELEGRAM_BOT_TOKEN",
            "[Environment]::GetEnvironmentVariable('T212_API_SECRET')",
            "[System.Environment]::GetEnvironmentVariables()",
            "gc env:T212_API_KEY",
            "Get-Item env:SECRET_X",
            "echo %T212_API_SECRET%",
            "Get-Content .env",
            "type .env",
            "Select-String -Path * -Pattern KEY -Recurse",
            "findstr /s KEY *",
        ]:
            with self.subTest(cmd=cmd):
                self.assertEqual(decide("PowerShell", command=cmd), "deny")

    def test_powershell_guardrail_edits_ask(self) -> None:
        for cmd in ["Remove-Item .claude\\hooks\\guard.py", "Set-Content config\\risk.yaml x"]:
            with self.subTest(cmd=cmd):
                self.assertEqual(decide("PowerShell", command=cmd), "ask")


class ReviewBypassesAreClosed(unittest.TestCase):
    """Every bypass found by the M1 adversarial review must now be blocked."""

    def test_env_file_globs_case_and_streams_denied(self) -> None:
        for cmd in [
            "cat .env*",
            "head -n 5 .env?",
            "cat .[e]nv",
            "cat .*",
            "cat {.env,}",
            "type .ENV",
            "Get-Content .ENV",
            "Get-Content .Env.local",
            "Get-Content .E*",
            "Get-Content .env::$DATA",
            "type .env.",
            "Get-Content -Path .\\.env",
        ]:
            with self.subTest(cmd=cmd):
                self.assertEqual(decide("PowerShell", command=cmd), "deny")
        for path in [
            "C:\\Users\\me\\samsulek\\.env::$DATA",
            "C:\\x\\.ENV",
            "/x/.env. ",
            "/proc/self/environ",
        ]:
            with self.subTest(path=path):
                self.assertEqual(decide("Read", file_path=path), "deny")

    def test_state_bypasses_denied(self) -> None:
        for cmd in [
            "cd state && rm halt.json kill.json",
            "rm halt.json",
            "rm -rf /home/user/samsulek/state",
            'rm -rf "$PWD/state"',
            "Remove-Item -Recurse -Force C:\\Users\\me\\samsulek\\state",
            "Remove-Item -Recurse -Force C:\\Users\\me\\samsulek\\State",
            "git stash --all",
            "git stash -a",
            "find . -name halt.json -delete",
            'uv run python -c "from samsulek.risk.state import RiskStateStore"',
            "python -c 'store.clear_halt(now, \"x\")'",
        ]:
            with self.subTest(cmd=cmd):
                self.assertEqual(decide("Bash", command=cmd), "deny")
        for path in ["C:\\Users\\me\\samsulek\\State\\halt.json", "/x/STATE/kill.json", "state./halt.json"]:
            with self.subTest(path=path):
                self.assertEqual(decide("Write", file_path=path, content="{}"), "deny")

    def test_mixed_case_guardrail_paths_ask(self) -> None:
        for path in ["C:\\x\\Config\\Risk.yaml", "C:\\x\\.Claude\\Settings.json", "OPS/go_live_checklist.md"]:
            with self.subTest(path=path):
                self.assertEqual(decide("Edit", file_path=path, old_string="a", new_string="b"), "ask")
        for cmd in ["Set-Content Config\\Risk.yaml x", "Remove-Item .claude\\Hooks\\guard.py"]:
            with self.subTest(cmd=cmd):
                self.assertEqual(decide("PowerShell", command=cmd), "ask")

    def test_live_variants_denied(self) -> None:
        for cmd in [
            "uv run samsulek run --m live",
            "uv run samsulek run --mo live",
            "uv run samsulek run --mod=live",
            "LIVE=$(echo true) uv run samsulek run",
            "${env:LIVE}='true'; uv run samsulek run",
            "Set-Item -Path Env:LIVE -Value true",
            "New-Item -Path Env:LIVE -Value true",
            "reg add HKCU\\Environment /v LIVE /d true /f",
            "[Environment]::SetEnvironmentVariable('LIVE','true','User')",
        ]:
            with self.subTest(cmd=cmd):
                self.assertEqual(decide("PowerShell", command=cmd), "deny")

    def test_env_dump_variants_denied(self) -> None:
        for cmd in [
            "export",
            "declare -p",
            "typeset -p",
            "env -0",
            "env -u PATH",
            "/usr/bin/env",
            "Get-ChildItem -Path Env:",
            "gci -Path env:",
            "echo ${env:T212_DEMO_API_KEY}",
            "v=T212_DEMO_API_KEY; echo ${!v}",
            "node -e 'console.log(process.env)'",
            "perl -e 'print %ENV'",
            "ruby -e 'p ENV'",
            "python3 -c 'from os import environ; print(environ)'",
            "python3 -c 'import os; print(os.environb)'",
        ]:
            with self.subTest(cmd=cmd):
                self.assertEqual(decide("Bash", command=cmd), "deny")

    def test_monitor_tool_is_guarded(self) -> None:
        self.assertEqual(decide("Monitor", command="cat .env"), "deny")
        self.assertEqual(decide("Monitor", command="samsulek run --mode live"), "deny")

    def test_ordinary_development_still_allowed(self) -> None:
        for cmd in [
            "uv run pytest -q",
            "uv run pytest tests/test_risk_engine.py -q 2>&1 | tail -5",
            "git add src/samsulek/risk/state.py",
            "uv run ruff check src tests",
            "uv run samsulek run",
            "uv run samsulek kill --flatten",
            "env PYTHONHASHSEED=0 uv run pytest",
            "cat README.md",
            "ls -la",
            "git log --oneline -5",
            "source .venv/bin/activate",
        ]:
            with self.subTest(cmd=cmd):
                self.assertIsNone(decide("Bash", command=cmd))

    def test_utf8_payload_with_greek_text_is_not_denied(self) -> None:
        payload = json.dumps(
            {
                "tool_name": "Write",
                "tool_input": {"file_path": "docs/el.md", "content": "Ρυθμίσεις κινδύνου ✓"},
            },
            ensure_ascii=False,
        ).encode("utf-8")
        proc = subprocess.run(
            [sys.executable, str(HOOK)], input=payload, capture_output=True, timeout=10, check=False
        )
        self.assertEqual(proc.returncode, 0)
        self.assertEqual(proc.stdout.strip(), b"")


class VerificationRoundBypassesAreClosed(unittest.TestCase):
    """Bypasses and false positives found by the fix-verification round."""

    def test_grep_tool_globs_that_could_match_env(self) -> None:
        for glob in [
            "*.env",
            "**/*.env",
            "*.env*",
            "*env",
            "*env*",
            "?env",
            "[.]env",
            "{README.md,.env}",
            "*",
        ]:
            with self.subTest(glob=glob):
                self.assertEqual(decide("Grep", pattern="T212_", glob=glob), "deny")
        for glob in ["*.py", "**/*.md", "src/**/*.py", "*.yaml"]:
            with self.subTest(glob=glob):
                self.assertIsNone(decide("Grep", pattern="x", glob=glob))

    def test_windows_wildcards_and_brace_forms(self) -> None:
        for tool, cmd in [
            ("PowerShell", "Select-String -Path * -Pattern T212"),
            ("PowerShell", "findstr TOKEN *"),
            ("PowerShell", "Get-Content *env"),
            ("PowerShell", "type *env"),
            ("PowerShell", "Get-ChildItem -File -Force | Get-Content"),
            ("Bash", "cat {.,}env"),
            ("Bash", "cat {,.}env"),
            ("Bash", "cat .[e]nv"),
            ("Bash", "cat .?nv"),
            ("Bash", "ls -a | xargs cat"),
            ("Bash", "find . -type f -exec cat {} +"),
        ]:
            with self.subTest(cmd=cmd):
                self.assertEqual(decide(tool, command=cmd), "deny")

    def test_env_dump_wrappers_and_spellings(self) -> None:
        for cmd in [
            "cmd /c set",
            "cmd /c set T212",
            'cmd.exe /c "set"',
            "command env",
            "bash -c env",
            "sh -c 'env'",
            "timeout 5 env",
            "{ env; }",
            "if true; then env; fi",
            "awk 'BEGIN{for(k in ENVIRON) print k}'",
            "jq -n env",
            "jq -n '$ENV'",
            "reg query HKCU\\Environment",
            "Get-ItemProperty HKCU:\\Environment",
            "Get-CimInstance Win32_Environment",
            "cat /proc/self/env*",
        ]:
            with self.subTest(cmd=cmd):
                self.assertEqual(decide("Bash", command=cmd), "deny")
        for path in ["/proc/self/task/123/environ", "/proc//self/environ", "/proc/./self/environ"]:
            with self.subTest(path=path):
                self.assertEqual(decide("Read", file_path=path), "deny")

    def test_persistent_live_via_registry_provider(self) -> None:
        for cmd in [
            "Set-ItemProperty -Path HKCU:\\Environment -Name LIVE -Value true",
            "New-ItemProperty -Path 'HKCU:\\Environment' -Name LIVE -Value 'true'",
            "Set-ItemProperty HKCU:\\Environment LIVE true",
            "New-Item -Path Env: -Name LIVE -Value true",
        ]:
            with self.subTest(cmd=cmd):
                self.assertEqual(decide("PowerShell", command=cmd), "deny")

    def test_state_globs_and_git_abbreviations(self) -> None:
        for tool, cmd in [
            ("Bash", "rm -rf stat*"),
            ("PowerShell", "Remove-Item -Recurse -Force stat*"),
            ("Bash", "rm -f st?te/*.json"),
            ("Bash", "find . -path '*state*' -name '*.json' -delete"),
            ("Bash", "git stash push --a"),
            ("Bash", "git stash push --al"),
        ]:
            with self.subTest(cmd=cmd):
                self.assertEqual(decide(tool, command=cmd), "deny")

    def test_ordinary_read_only_commands_are_not_blocked(self) -> None:
        for tool, cmd in [
            ("Bash", "uv run pytest -k state 2>&1 | tail -20"),
            ("PowerShell", "uv run pytest -k state 2>&1"),
            ("Bash", 'uv run pytest tests/test_risk_engine.py -k "halt or state" -q 2>&1 | tail -5'),
            ("Bash", "ls state 2>/dev/null || echo none"),
            ("Bash", "git grep -n RiskStateStore"),
            ("Bash", "uv run pytest -k RiskStateStore"),
            ("Bash", "git log -S clear_halt"),
            ("Bash", "jq '.[0]' logs/decisions-2026-10-12.jsonl"),
            ("Bash", "jq -c '.[] | .reason' logs/decisions-2026-10-12.jsonl"),
            ("Bash", 'uv pip install -e ".[dev]"'),
            ("Bash", 'grep -n "LIVE\\|env file" README.md'),
            ("Bash", "set -euo pipefail; uv run pytest"),
            ("Bash", "rm -rf build/*.pyc"),
        ]:
            with self.subTest(cmd=cmd):
                self.assertIsNone(decide(tool, command=cmd))

    def test_code_that_calls_the_state_api_is_blocked(self) -> None:
        for cmd in [
            "uv run python -c 'from samsulek.risk.state import RiskStateStore'",
            "python3 - <<'PY'\nstore.clear_kill(now, 'x')\nPY",
            "echo 'store.write_peak(x)' | python3",
        ]:
            with self.subTest(cmd=cmd):
                self.assertEqual(decide("Bash", command=cmd), "deny")

    def test_utf8_input_is_decoded_as_utf8_whatever_the_locale(self) -> None:
        payload = json.dumps(
            {"tool_name": "Bash", "tool_input": {"command": 'git commit -m "Διόρθωση ορίων ✓"'}},
            ensure_ascii=False,
        ).encode("utf-8")
        for encoding in ("cp1252", "cp1253"):
            with self.subTest(encoding=encoding):
                env = {**os.environ, "PYTHONIOENCODING": encoding}
                proc = subprocess.run(
                    [sys.executable, str(HOOK)],
                    input=payload,
                    capture_output=True,
                    timeout=10,
                    env=env,
                    check=False,
                )
                self.assertEqual(proc.returncode, 0)
                self.assertEqual(proc.stdout.strip(), b"")


def find_bash() -> str | None:
    """The bash Claude Code uses: Git Bash on Windows (never WSL's System32\\bash.exe)."""
    if os.name == "nt":
        git = shutil.which("git")
        if git is None:
            return None
        for candidate in (
            Path(git).resolve().parents[1] / "bin" / "bash.exe",
            Path(git).resolve().parents[1] / "usr" / "bin" / "bash.exe",
        ):
            if candidate.exists():
                return str(candidate)
        return None
    return shutil.which("bash")


class Launcher(unittest.TestCase):
    def test_run_guard_launcher_finds_python_and_blocks(self) -> None:
        bash = find_bash()
        if bash is None:
            self.fail("bash not found: on Windows install Git for Windows (it provides Git Bash)")
        payload = json.dumps({"tool_name": "Bash", "tool_input": {"command": "printenv"}})
        proc = subprocess.run(
            [bash, str(HOOK.parent / "run-guard.sh")],
            input=payload,
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(json.loads(proc.stdout)["hookSpecificOutput"]["permissionDecision"], "deny")


class FailsClosed(unittest.TestCase):
    def test_garbage_input_denied(self) -> None:
        self.assertEqual(run_hook("not json"), "deny")
        self.assertEqual(run_hook("[1, 2]"), "deny")
        self.assertEqual(run_hook(json.dumps({"tool_name": "Bash", "tool_input": "oops"})), "deny")

    def test_unrelated_tools_no_opinion(self) -> None:
        self.assertIsNone(decide("WebSearch", query="UCITS ETF list"))
        self.assertIsNone(run_hook("{}"))


class FomoBotKeyMaterial(unittest.TestCase):
    """Owner decision 14 (2026-11-07): key files, secrets folders, owner-only commands, Docker."""

    def test_file_tools_on_keys_and_secret_folders_denied(self) -> None:
        for path in [
            "fomo-bot/secrets/telegram_bot_token",
            "/etc/fomo-bot/secrets/anthropic_key",
            "/srv/fomo-signer/live-wallet.key",
            "C:\\Users\\me\\wallet.KEY",
            "certs/server.pem",
            "fomo-bot/secrets",
            "fomo-bot/Secrets/x",
        ]:
            for tool in ("Read", "Edit", "Write"):
                with self.subTest(tool=tool, path=path):
                    self.assertEqual(decide(tool, file_path=path, content="x"), "deny")

    def test_file_tool_lookalikes_allowed(self) -> None:
        for path in [
            "fomo-bot/src/config/secrets.ts",
            "fomo-bot/docs/THREAT_MODEL.md",
            "src/samsulek/credentials.py",
            "fomo-bot/src/core/keys.ts",
            "notes/keynote.md",
            "fomo-bot/src/config/secrets.test.ts",
        ]:
            with self.subTest(path=path):
                self.assertIsNone(decide("Read", file_path=path))

    def test_shell_reads_of_key_material_denied(self) -> None:
        for cmd in [
            "cat fomo-bot/secrets/telegram_bot_token",
            "python3 -c \"print(open('/srv/fomo-signer/live-wallet.key').read())\"",
            "node -e \"require('fs').readFileSync('wallet.key')\"",
            "base64 server.pem",
            "cp /etc/fomo-bot/secrets/anthropic_key /tmp/",
            "git show HEAD:fomo-bot/secrets/x",
            "ssh vps cat ~/bot/secrets/k",
            "scp vps:/srv/fomo-signer/live-wallet.key .",
            "tar czf b.tgz secrets",
            "ls *.key",
            "cat ~/keys/*.pem",
            "xxd id_ed25519.pem",
            "cat 'fomo-bot/secrets/x'",
            "cat fomo-bot\\secrets\\x",
        ]:
            with self.subTest(cmd=cmd):
                self.assertEqual(decide("Bash", command=cmd), "deny")

    def test_shell_lookalikes_allowed(self) -> None:
        for cmd in [
            "git status",
            'python3 -c "print(sorted(d.keys()))"',
            "jq '.key' data.json",
            "ls fomo-bot/src/config",
            "cat fomo-bot/src/config/secrets.ts",
            "docker compose run --rm --build test",
            "grep -n keyboard notes.md",
            "echo secret-sauce",
            "ls fomo-bot/src/**/*.ts",
            "uv run pytest -q",
        ]:
            with self.subTest(cmd=cmd):
                self.assertIsNone(decide("Bash", command=cmd))

    def test_owner_only_fomo_commands_denied(self) -> None:
        for cmd in [
            "docker compose run --rm signer wallet-create",
            "ops/wallet-backup.sh",
            "npx fomo arm-live",
            "bash ops/arm-live.sh",
            "node src/cli/main.ts apply-pending",
            "fomo signer arm",
        ]:
            with self.subTest(cmd=cmd):
                self.assertEqual(decide("Bash", command=cmd), "deny")

    def test_docker_secret_exposure_denied(self) -> None:
        for cmd in [
            "docker inspect fomo-bot-bot-1",
            "docker container inspect bot",
            "docker compose config",
            "docker-compose config",
            "docker exec -it fomo-bot-signer-1 sh",
            "docker compose run --rm signer sh",
            "docker cp fomo-bot-signer-1:/srv/fomo-signer/x .",
            "docker compose logs signer",
        ]:
            with self.subTest(cmd=cmd):
                self.assertEqual(decide("Bash", command=cmd), "deny")

    def test_docker_dev_commands_allowed(self) -> None:
        for cmd in [
            "docker compose build",
            "docker ps",
            "docker compose up -d bot",
            "docker compose run --rm test",
        ]:
            with self.subTest(cmd=cmd):
                self.assertIsNone(decide("Bash", command=cmd))

    def test_search_tools_cannot_target_keys_or_secret_folders(self) -> None:
        for pattern in ["*.key", "**/*.pem", "fomo-bot/secrets/**", "sec*/x", "**/secrets/*"]:
            with self.subTest(pattern=pattern):
                self.assertEqual(decide("Glob", pattern=pattern), "deny")
        self.assertEqual(decide("Grep", pattern="x", path="fomo-bot/secrets"), "deny")
        self.assertEqual(decide("Grep", pattern="x", glob="*.key"), "deny")
        for pattern in ["src/**/*.py", "fomo-bot/src/**/*.ts", "*.md", "fomo-bot/docs/*.md"]:
            with self.subTest(pattern=pattern):
                self.assertIsNone(decide("Glob", pattern=pattern))
        self.assertIsNone(decide("Grep", pattern="secrets", path="fomo-bot/src"))


class FomoBotGuardrailsAndData(unittest.TestCase):
    """Owner decision 13 (2026-11-07): fomo-bot hard caps, checklist and runtime data."""

    def test_fomo_guardrail_files_ask(self) -> None:
        for path in ["fomo-bot/src/config/caps.ts", "/home/me/samsulek/fomo-bot/ops/go-live-checklist.md"]:
            for tool in ("Edit", "Write"):
                with self.subTest(tool=tool, path=path):
                    self.assertEqual(decide(tool, file_path=path, content="x"), "ask")
        for cmd in ["sed -i 's/1/2/' fomo-bot/src/config/caps.ts", "rm fomo-bot/ops/go-live-checklist.md"]:
            with self.subTest(cmd=cmd):
                self.assertEqual(decide("Bash", command=cmd), "ask")
        self.assertIsNone(decide("Read", file_path="fomo-bot/src/config/caps.ts"))
        self.assertIsNone(decide("Bash", command="cat fomo-bot/src/config/caps.ts"))

    def test_fomo_runtime_data_writes_denied(self) -> None:
        for cmd in [
            "rm -rf fomo-bot/data",
            "rm fomo-bot/data/run/KILL",
            "echo x > fomo-bot/data/run/kill",
            "cp a.db fomo-bot/data/bot.db",
            "rm -rf fomo-bot/*",
            "mv fomo-bot/d*/x /tmp",
            "rm -rf fomo-bot\\data",
        ]:
            with self.subTest(cmd=cmd):
                self.assertEqual(decide("Bash", command=cmd), "deny")
        for path in ["fomo-bot/data/bot.db", "fomo-bot/data/run/KILL", "/home/u/samsulek/fomo-bot/data/x"]:
            for tool in ("Write", "Edit"):
                with self.subTest(tool=tool, path=path):
                    self.assertEqual(decide(tool, file_path=path, content="x"), "deny")

    def test_fomo_runtime_data_reads_denied_and_root_data_allowed(self) -> None:
        """Reads of fomo-bot/data were allowed until step 3k-9a (PHASE3_DESIGN.md s.24.29, G1)."""
        for cmd in ["ls fomo-bot/data", "cat fomo-bot/data/run/KILL"]:
            with self.subTest(cmd=cmd):
                self.assertEqual(decide("Bash", command=cmd), "deny")
        self.assertEqual(decide("Read", file_path="fomo-bot/data/run/KILL"), "deny")
        for cmd in ["rm -rf data/solana/tmp", "rm src/samsulek/data/x.pyc"]:
            with self.subTest(cmd=cmd):
                self.assertIsNone(decide("Bash", command=cmd))


# Step 3k-9a, fomo-bot/docs/PHASE3_DESIGN.md s.24.29: one class for each rule, G1 to G9.

ROOT = "/home/me/samsulek"
FOMO = "/home/me/samsulek/fomo-bot"
FOMO_WIN = r"C:\Users\me\samsulek\fomo-bot"
RESET_TEST = "tests/unit/cli/reset-halt.test.ts"


class RuleCase(unittest.TestCase):
    """Loops shared by the rule classes; `cwd=None` sends no cwd at all."""

    def shell(self, want: str | None, cmds: list[str], tool: str = "Bash", cwd: str | None = None) -> None:
        self.tools(want, [(tool, {"command": cmd}) for cmd in cmds], cwd)

    def tools(
        self, want: str | None, cases: list[tuple[str, dict[str, str]]], cwd: str | None = None
    ) -> None:
        def ask_hook(case: tuple[str, dict[str, str]]) -> str | None:
            tool, tool_input = case
            return decide(tool, **tool_input) if cwd is None else decide_in(cwd, tool, **tool_input)

        with ThreadPoolExecutor(max_workers=8) as pool:  # each question starts a Python process
            answers = list(pool.map(ask_hook, cases))
        for (tool, tool_input), got in zip(cases, answers, strict=True):
            with self.subTest(tool=tool, tool_input=tool_input, cwd=cwd):
                self.assertEqual(got, want)


class G1FomoDataFolder(RuleCase):
    def test_shell_commands_that_name_the_folder_denied(self) -> None:
        self.shell(
            "deny",
            [
                "ls fomo-bot/data/",
                "ls fomo-bot/data && git status",
                "git status; ls fomo-bot/data; pwd",
                "ls fomo-bot/data | head -3",
                "cat 'fomo-bot/data/bot.db'",
                'ls "fomo-bot/data"',
                'cat fomo-bot/"data"/bot.db',
                "cat fomo-bot/da''ta/bot.db",
                r"cat fomo-bot\data\bot.db",
                r"cat fomo-bot\\data\\bot.db",
                "cat fomo-bot//data/bot.db",
                "cat fomo-bot/./data/bot.db",
                "cat fomo-bot/src/../data/bot.db",
                "cat fomo-bot/src/config/../../data/bot.db",
                "cat FOMO-BOT/Data/bot.db",
                "cp /home/me/samsulek/fomo-bot/data/bot.db /tmp/x.db",
                "node fomo-bot/src/cli/kill.ts --data fomo-bot/data",
            ],
        )
        self.shell(
            "deny",
            [
                r"Get-Content .\fomo-bot\data\bot.db",
                r"type C:\Users\me\samsulek\fomo-bot\data\bot.db",
                r"type fomo-bot\da^ta\bot.db",
                r"Get-Content fomo-bot\da`ta\bot.db",
            ],
            tool="PowerShell",
        )
        self.shell("deny", ["tail -f fomo-bot/data/log.jsonl"], tool="Monitor")

    def test_shell_wildcards_that_could_mean_it_denied(self) -> None:
        self.shell(
            "deny",
            [
                "ls fomo-bot/*",
                "ls fomo-bot/d*",
                "cat fomo-bot/d*/bot.db",
                "cat fomo-bot/dat?/bot.db",
                "cat fomo-bot/[d]ata/bot.db",
                r"dir fomo-bot\d*",
                "ls FOMO-BOT/D*",
                "ls */data",
                "cat */data/bot.db",
                "rm -rf */data",
            ],
        )

    def test_two_wildcards_in_a_row_count_only_for_a_write(self) -> None:
        self.shell("deny", ["rm -rf src/*/*", "rm -rf */*"])
        self.shell(None, ["ls src/*/*", "ls */*"])

    def test_shell_neighbours_allowed(self) -> None:
        cmds = [
            "cat fomo-bot/src/data/prices.ts",
            "ls fomo-bot/src/data",
            "cat fomo-bot/data.ts",
            "ls fomo-bot/database",
            "cat fomo-bot/docs/STATUS.md",
            "ls fomo-bot",
            "ls fomo-bot/docs/*.md",
            "ls fomo-bot/s*",
        ]
        self.shell(None, cmds)
        self.shell(None, ["cat data/solana/x.jsonl", "ls data", "rm -rf data/solana/tmp"], cwd=ROOT)

    def test_shell_owner_data_under_the_user_profile_denied(self) -> None:
        self.shell(
            "deny",
            [
                r"dir %LOCALAPPDATA%\fomo-bot",
                r"type %LOCALAPPDATA%\fomo-bot\data\bot.db",
                r"type %localappdata%\Fomo-Bot\data\bot.db",
                r"dir $env:LOCALAPPDATA\fomo-bot",
                r'Get-ChildItem "$env:LOCALAPPDATA\fomo-bot"',
                "Get-Content $env:LOCALAPPDATA/fomo-bot/x.txt",
                r"Remove-Item -Recurse C:\Users\me\AppData\Local\fomo-bot",
                r"dir C:\Users\me\AppData\Local\fomo-bot\x",
            ],
            tool="PowerShell",
        )
        self.shell("deny", ["ls /c/Users/me/AppData/Local/fomo-bot", "ls ~/appdata/local/fomo-bot/"])
        self.shell(None, [r"dir %LOCALAPPDATA%\Programs"], tool="PowerShell")
        self.shell(None, ["ls /c/Users/me/AppData/Local/Programs"])

    def test_file_tools_denied(self) -> None:
        self.tools(
            "deny",
            [
                ("Read", {"file_path": "fomo-bot/data"}),
                ("Read", {"file_path": "/home/me/samsulek/fomo-bot/data/bot.db"}),
                ("Read", {"file_path": r"C:\Users\me\samsulek\fomo-bot\data\bot.db"}),
                ("Read", {"file_path": "fomo-bot/src/../data/bot.db"}),
                ("Edit", {"file_path": "fomo-bot/src/../data/x", "old_string": "a", "new_string": "b"}),
                ("Write", {"file_path": "fomo-bot/./data/x", "content": "x"}),
                ("Read", {"file_path": "FOMO-BOT/Data/bot.db"}),
                ("MultiEdit", {"file_path": "fomo-bot/data/x"}),
                ("NotebookEdit", {"notebook_path": "fomo-bot/data/x.ipynb", "new_source": "x"}),
                ("Read", {"file_path": r"C:\Users\me\AppData\Local\fomo-bot\data\bot.db"}),
                ("Read", {"file_path": "/c/Users/me/appdata/local/fomo-bot/x.json"}),
                ("Write", {"file_path": r"C:\Users\me\AppData\Local\fomo-bot\x.json", "content": "x"}),
            ],
        )

    def test_file_tools_join_a_relative_path_to_cwd(self) -> None:
        for cwd, path in [
            (FOMO, "data/bot.db"),
            (FOMO, "./data/bot.db"),
            (f"{FOMO}/src", "../data/bot.db"),
            (f"{FOMO}/data", "bot.db"),
            (FOMO_WIN, r"data\bot.db"),
            (ROOT, "fomo-bot/data/bot.db"),
            (r"C:\Users\me\AppData\Local", r"fomo-bot\x.json"),
        ]:
            with self.subTest(cwd=cwd, path=path):
                self.assertEqual(decide_in(cwd, "Read", file_path=path), "deny")
        self.assertEqual(decide_in(FOMO, "Write", file_path="data/x", content="x"), "deny")
        for cwd, path in [
            (FOMO, "src/data/prices.ts"),
            (FOMO, "data.ts"),
            (FOMO, "../data/solana/x.jsonl"),
            (FOMO, f"{ROOT}/data/solana/x.jsonl"),
            (f"{FOMO}/data", r"C:\Users\me\notes.txt"),
            (ROOT, "data/solana/x.jsonl"),
        ]:
            with self.subTest(cwd=cwd, path=path):
                self.assertIsNone(decide_in(cwd, "Read", file_path=path))

    def test_file_tools_neighbours_allowed(self) -> None:
        self.tools(
            None,
            [
                ("Read", {"file_path": "fomo-bot/src/data/prices.ts"}),
                ("Edit", {"file_path": "fomo-bot/src/data/x.ts", "old_string": "a", "new_string": "b"}),
                ("Read", {"file_path": "fomo-bot/data.ts"}),
                ("Read", {"file_path": "fomo-bot/database/x.sql"}),
                ("Read", {"file_path": "data/solana/x.jsonl"}),
                ("Read", {"file_path": r"C:\Users\me\AppData\Local\Programs\x.txt"}),
            ],
        )

    def test_grep_and_glob_denied(self) -> None:
        self.tools(
            "deny",
            [
                ("Grep", {"pattern": "x", "path": "fomo-bot/data"}),
                ("Grep", {"pattern": "x", "path": r"fomo-bot\data\run"}),
                ("Grep", {"pattern": "x", "path": "fomo-bot/src/../data"}),
                ("Grep", {"pattern": "x", "glob": "fomo-bot/data/**"}),
                ("Grep", {"pattern": "x", "path": "fomo-bot", "glob": "data/*.jsonl"}),
                ("Grep", {"pattern": "x", "path": "fomo-bot", "glob": "d*/x"}),
                ("Glob", {"pattern": "fomo-bot/data/**/*.db"}),
                ("Glob", {"pattern": "fomo-bot/d*/x"}),
                ("Glob", {"pattern": "fomo-bot/*/bot.db"}),
                ("Glob", {"pattern": "*.jsonl", "path": "fomo-bot/data"}),
                ("Glob", {"pattern": "data/*.db", "path": "fomo-bot"}),
                ("Glob", {"pattern": "Data/*.db", "path": "/home/me/samsulek/FOMO-BOT/"}),
                ("Grep", {"pattern": "x", "path": r"C:\Users\me\AppData"}),
                ("Grep", {"pattern": "x", "path": "/c/Users/me/AppData/Local/"}),
                ("Grep", {"pattern": "x", "path": r"C:\Users\me\appdata\local\fomo-bot"}),
                ("Grep", {"pattern": "x", "path": r"C:\Users\me\AppData\Local\fomo-bot\data"}),
                ("Glob", {"pattern": "*.db", "path": r"C:\Users\me\AppData\Local"}),
                ("Glob", {"pattern": "C:/Users/me/AppData/Local/fomo-bot/*.db"}),
            ],
        )
        self.tools(
            "deny",
            [
                ("Grep", {"pattern": "x", "path": "data"}),
                ("Glob", {"pattern": "data/*.db"}),
            ],
            cwd=FOMO,
        )

    def test_grep_and_glob_allowed(self) -> None:
        self.tools(
            None,
            [
                ("Grep", {"pattern": "fomo-bot/data", "path": "fomo-bot/docs"}),
                ("Grep", {"pattern": "AppData/Local/fomo-bot", "path": "fomo-bot/src"}),
                ("Grep", {"pattern": "x", "path": "fomo-bot"}),
                ("Grep", {"pattern": "x", "path": "fomo-bot", "glob": "*.ts"}),
                ("Grep", {"pattern": "x", "path": "fomo-bot", "glob": "**/*.ts"}),
                ("Grep", {"pattern": "x", "path": "fomo-bot", "glob": "src/data/*.ts"}),
                ("Grep", {"pattern": "x", "path": "fomo-bot/src/data"}),
                ("Grep", {"pattern": "x", "path": r"C:\Users\me\AppData\Local\Programs"}),
                ("Glob", {"pattern": "**/*.ts", "path": "fomo-bot"}),
                ("Glob", {"pattern": "fomo-bot/**/*.ts"}),
                ("Glob", {"pattern": "fomo-bot/database/*.sql"}),
                ("Glob", {"pattern": "data/**/*.parquet"}),
            ],
        )
        self.tools(None, [("Grep", {"pattern": "x", "path": "data"})], cwd=ROOT)


class G2ShortNamesInFomoBot(RuleCase):
    def test_words_that_begin_with_data_denied(self) -> None:
        cmds = [
            "cat data/bot.db",
            "cat ./data/bot.db",
            r"type data\bot.db",
            'cat "data/bot.db"',
            'cat "data"/bot.db',
            "cat ./src/../data/bot.db",
            "cat Data/bot.db",
            "sqlite3 data/bot.db .tables",
            "git status; head -3 data/log.jsonl",
        ]
        self.shell("deny", cmds, cwd=FOMO)
        self.shell("deny", ["cat ../data/bot.db"], cwd=f"{FOMO}/src")
        self.shell("deny", [r"Get-Content .\data\bot.db"], tool="PowerShell", cwd=FOMO_WIN)
        self.shell("deny", ["tail -f data/log.jsonl"], tool="Monitor", cwd=FOMO)

    def test_bare_data_beside_a_folder_command_denied(self) -> None:
        cmds = [
            "cd data",
            "pushd data",
            "ls data",
            "ls -la ./data",
            "dir data",
            "find data -type f",
            "tree data",
            "du -sh data",
            "tar czf /tmp/x.tgz data",
            "ls DATA",
            'ls "data"',
        ]
        self.shell("deny", cmds, cwd=FOMO)
        self.shell("deny", ["ls ../data"], cwd=f"{FOMO}/src")
        cmds = ["Get-ChildItem data", r"gci .\data", "Set-Location data", "sl data", "get-childitem data"]
        self.shell("deny", cmds, tool="PowerShell", cwd=FOMO_WIN)

    def test_bare_data_beside_a_word_that_writes_denied(self) -> None:
        cmds = ["rm -rf data", "rm -rf ./data", "mv data /tmp/x", "git status; rm -rf data"]
        self.shell("deny", cmds, cwd=FOMO)
        self.shell("deny", ["rm -rf ../data"], cwd=f"{FOMO}/src")
        self.shell("deny", ["Remove-Item -Recurse data"], tool="PowerShell", cwd=FOMO_WIN)

    def test_bare_data_as_a_search_text_allowed(self) -> None:
        cmds = [
            "grep -n data src/app/x.ts",
            "grep -n data src/app/x.ts > out",
            "grep -n data src/app/x.ts > /tmp/out 2>&1",
            "rm /tmp/x1; grep -n data src/app/x.ts",
            "grep -n data src/app/x.ts && rm /tmp/x1",
        ]
        self.shell(None, cmds, cwd=FOMO)

    def test_wildcards_that_could_mean_data_right_here_denied(self) -> None:
        cmds = [
            "rm -rf *",
            "rm -rf ./*",
            "rm -rf d*",
            "rm -rf D*",
            "rm -rf dat?",
            "mv d* /tmp",
            "cp -r ./* /tmp/x1",
            "chmod 600 *",
            "git status && rm -rf *",
        ]
        self.shell("deny", cmds, cwd=FOMO)
        self.shell("deny", ["cd fomo-bot && rm -rf *", "cd fomo-bot && mv d* /tmp"])
        cmds = ["del *", "Remove-Item -Recurse d*", r"Move-Item .\* C:\x1", "Copy-Item d* C:\\x1"]
        self.shell("deny", cmds, tool="PowerShell", cwd=FOMO_WIN)

    def test_other_wildcards_allowed(self) -> None:
        cmds = ["rm *.log", "rm -f ./*.tmp", "mv s*.txt /tmp", "ls *.ts"]
        self.shell(None, cmds, cwd=FOMO)
        cmds = ["mv d* /tmp", "cp -r d* /tmp/x1"]
        self.shell(None, cmds)
        self.shell(None, cmds, cwd=ROOT)

    def test_kill_file_in_a_command_that_writes_denied(self) -> None:
        cmds = ["rm KILL", "rm -f run/KILL", "rm ./run/KILL", "echo x > KILL", 'rm "KILL"', "mv KILL /tmp/x"]
        self.shell("deny", cmds, cwd=FOMO)
        self.shell("deny", ["cd fomo-bot && rm run/KILL"])
        self.shell("deny", [r"Remove-Item run\KILL"], tool="PowerShell", cwd=FOMO_WIN)

    def test_a_command_that_names_fomo_bot_needs_no_cwd(self) -> None:
        cmds = [
            "cd fomo-bot && rm -rf data",
            "cd fomo-bot && ls data",
            "cd fomo-bot; cat data/bot.db",
            "cd FOMO-BOT && cat ./data/bot.db",
        ]
        self.shell("deny", cmds)
        self.shell("deny", ["cd fomo-bot && rm -rf data"], cwd=ROOT)

    def test_cwd_is_compared_as_a_whole_folder_name(self) -> None:
        for cwd in [f"{FOMO}/", f"{FOMO}/src/cli", r"c:\users\me\samsulek\FOMO-BOT\src"]:
            with self.subTest(cwd=cwd):
                self.assertEqual(decide_in(cwd, "Bash", command="rm -rf data"), "deny")
        for cwd in [ROOT, "/home/me/fomo-bot-notes", "/home/me/old-fomo-bot", ""]:
            with self.subTest(cwd=cwd):
                self.assertIsNone(decide_in(cwd, "Bash", command="rm -rf data/solana/tmp"))

    def test_cwd_of_a_wrong_type_counts_as_absent(self) -> None:
        for cwd in [None, 7, True, [FOMO], {"path": FOMO}]:
            with self.subTest(cwd=cwd):
                self.assertIsNone(decide_in(cwd, "Bash", command="rm -rf data/solana/tmp"))
                self.assertIsNone(decide_in(cwd, "Read", file_path="data/solana/x.jsonl"))
                self.assertEqual(decide_in(cwd, "Bash", command="cd fomo-bot && rm -rf data"), "deny")
                self.assertEqual(decide_in(cwd, "Read", file_path="fomo-bot/data/bot.db"), "deny")

    def test_outside_fomo_bot_nothing_changes(self) -> None:
        cmds = ["rm -rf data/solana/tmp", "ls data", "cat data/solana/x.jsonl", "rm KILL"]
        self.shell(None, cmds)
        self.shell(None, cmds, cwd=ROOT)

    def test_ordinary_work_in_fomo_bot_allowed(self) -> None:
        cmds = [
            "cat src/data/x.ts",
            "ls src/data",
            "rm src/data/old.ts",
            "grep -n KILL src/cli/kill.ts",
            "cat run/KILL",
            "kill -KILL 123",
            "ls database",
            "rm data.ts",
            "npm run typecheck",
            'node --test "tests/**/*.test.ts"',
        ]
        self.shell(None, cmds, cwd=FOMO)
        self.shell(None, ["cat data/prices.ts", "cat ./data/prices.ts"], cwd=f"{FOMO}/src")
        self.shell(None, ["cat ../data/prices.ts"], cwd=f"{FOMO}/src/app")


class G3MoreWordsThatWrite(RuleCase):
    def test_node_writes_to_a_guarded_path_denied(self) -> None:
        names = ["writeFile", "appendFile", "rm", "cp", "rename", "mkdir", "copyFile", "truncate", "unlink"]
        calls = [name + end for name in names for end in ("Sync", "")]
        for call in [*calls, "createWriteStream"]:
            cmd = f"node -e \"require('fs').{call}('state/halt.json')\""
            with self.subTest(cmd=cmd):
                self.assertEqual(decide("Bash", command=cmd), "deny")
        cmd = r"""node -e "require('fs').rmSync('state\\halt.json')" """
        self.assertEqual(decide("PowerShell", command=cmd), "deny")

    def test_sqlite3_on_a_guarded_path_denied(self) -> None:
        self.shell("deny", ["sqlite3 state/ledger.db 'delete from x'"])

    def test_the_same_words_without_a_guarded_path_allowed(self) -> None:
        self.shell(
            None,
            [
                "node -e \"require('fs').writeFileSync('/tmp/x.json', '{}')\"",
                "node -e \"require('fs').rmSync('/tmp/x1', {recursive: true})\"",
                "node -e \"require('node:fs').mkdirSync('coverage', {recursive: true})\"",
                "sqlite3 /tmp/x1/bot.db .tables",
                'grep -nE "writeFile|appendFileSync|createWriteStream|cpSync|renameSync" src/cli/kill.ts',
                'grep -nE "copyFile|truncate|unlinkSync|sqlite3" fomo-bot/src/cli/kill.ts',
            ],
        )

    def test_reading_a_guarded_path_with_node_allowed(self) -> None:
        self.shell(None, ["node -e \"console.log(require('fs').readFileSync('state/halt.json', 'utf8'))\""])


class G4LimitsFilesByShortName(RuleCase):
    def test_writes_ask(self) -> None:
        cmds = [
            "sed -i 's/1/2/' caps.ts",
            "rm src/config/caps.ts",
            "echo x > ./caps.ts",
            'rm "caps.ts"',
            "rm Caps.TS",
            "cd fomo-bot/src/config && rm caps.ts",
            "rm go-live-checklist.md",
            "sed -i 's/a/b/' ops/go-live-checklist.md",
            "node -e \"require('fs').writeFileSync('src/config/caps.ts', '')\"",
        ]
        self.shell("ask", cmds)
        self.shell("ask", ["rm caps.ts"], cwd=f"{FOMO}/src/config")
        cmds = [r"Set-Content src\config\caps.ts x", "Remove-Item go-live-checklist.md"]
        self.shell("ask", cmds, tool="PowerShell")

    def test_reads_and_neighbours_allowed(self) -> None:
        self.shell(
            None,
            [
                "cat caps.ts",
                "grep -n MAX src/config/caps.ts 2>/dev/null",
                "git diff src/config/caps.ts",
                "head -5 ops/go-live-checklist.md",
                "rm caps.test.ts",
                "sed -i 's/1/2/' tests/unit/config/caps.test.ts",
                "rm src/ui/recaps.ts",
            ],
        )


class G5OwnerCommands(RuleCase):
    def test_fomo_programs_denied_in_every_spelling(self) -> None:
        both = ("fomo", "fomo.cmd")
        cmds = [f"{name} {verb}" for name in both for verb in ("setup", "start", "pair", "reset-halt")]
        cmds += [
            "./fomo start",
            "./fomo.cmd pair",
            "/home/me/samsulek/fomo-bot/fomo setup",
            "'fomo' pair",
            'fomo "start"',
            "FOMO.CMD Start",
            "fomo  start",
            "cd fomo-bot && ./fomo start",
            "git status; fomo pair",
            "fomo kill && fomo start",
            "fomo start --data /tmp/x1/data",
            "fomo reset-halt --clear-kill",
        ]
        self.shell("deny", cmds)

    def test_fomo_programs_denied_in_windows_spellings(self) -> None:
        cmds = [
            r".\fomo setup",
            r".\fomo.cmd start",
            r"C:\Users\me\samsulek\fomo-bot\fomo.cmd pair",
            r'"C:\Users\me\my code\fomo-bot\fomo.cmd" start',
            r"& .\fomo.cmd start",
            r'& "C:\Users\me\samsulek\fomo-bot\fomo.cmd" setup',
            "& 'fomo.cmd' 'pair'",
            "cmd /c fomo start",
            'cmd /c "fomo.cmd pair"',
            r"cmd.exe /c .\fomo.cmd setup",
            "Start-Process fomo.cmd -ArgumentList start",
            r"Start-Process -FilePath .\fomo.cmd -ArgumentList 'pair'",
            r'Start-Process .\fomo.cmd -ArgumentList "reset-halt","--clear-kill"',
            "fo^mo start",
            "fomo sta`rt",
        ]
        self.shell("deny", cmds, tool="PowerShell")
        self.shell("deny", ["fomo start"], tool="Monitor")

    def test_pair_and_reset_halt_run_by_node_denied(self) -> None:
        self.shell(
            "deny",
            [
                "node src/cli/pair.ts",
                "node src/cli/reset-halt.ts",
                "node pair.ts",
                "node reset-halt.ts",
                "node ./fomo-bot/src/cli/pair.ts",
                'node "src/cli/pair.ts"',
                "node src/cli/Pair.ts",
                "/usr/local/bin/node src/cli/pair.ts",
                "npx tsx src/cli/pair.ts",
                "ts-node src/cli/pair.ts",
                "bun src/cli/pair.ts",
                "deno run -A src/cli/pair.ts",
                "node --disable-sigusr1 src/cli/pair.ts --data /tmp/x1/data",
                "node src/cli/kill.ts; node src/cli/pair.ts",
            ],
        )
        cmds = [r"node.exe src\cli\reset-halt.ts", r'& "C:\Program Files\nodejs\node.exe" src\cli\pair.ts']
        self.shell("deny", cmds, tool="PowerShell")

    def test_inline_code_that_imports_an_owner_program_denied(self) -> None:
        names = ("start", "setup", "pair", "reset-halt")
        cmds = [f"node -e \"import('./src/cli/{name}.ts')\"" for name in names]
        cmds += [
            "node --input-type=module -e \"import './src/cli/pair.ts'\"",
            "node -e \"import('/home/me/samsulek/fomo-bot/src/cli/setup.ts')\"",
            "node -e \"import('./src/cli/start.ts')\" -- --data /tmp/x1/data",
        ]
        self.shell("deny", cmds)

    def test_harmless_neighbours_allowed(self) -> None:
        self.shell(
            None,
            [
                "fomo kill",
                "./fomo.cmd kill",
                "fomo check",
                "fomo.cmd check; fomo kill",
                "node src/cli/kill.ts",
                "node fomo-bot/src/cli/kill.ts --data /tmp/x1/data",
                "cat src/cli/pair.ts",
                "cat fomo-bot/src/cli/start.ts",
                "cat src/cli/setup.ts",
                "git diff src/cli/start.ts",
                "git add fomo-bot/src/cli/pair.ts",
                "node --test tests/unit/cli/pair-kill.test.ts",
                "cd fomo-bot && node --test tests/unit/cli/setup.test.ts tests/unit/cli/start-stop.test.ts",
                "node tests/unit/cli/start-child.ts",
            ],
        )
        self.shell(None, [r".\fomo.cmd kill", r"& .\fomo.cmd check"], tool="PowerShell")


class G6StartOnAThrowAwayFolderOnly(RuleCase):
    def test_start_and_setup_below_a_temp_folder_allowed(self) -> None:
        cmds = [
            "node --disable-sigusr1 src/cli/start.ts --data /tmp/x1/data",
            "node src/cli/setup.ts --data /tmp/x1/data",
            "node start.ts --data /tmp/x1",
            "node src/cli/start.ts --data /var/tmp/x1/data",
            "node src/cli/start.ts --data $TMPDIR/x1/data",
            "node src/cli/setup.ts --data ${TMPDIR}/x1/data",
            'node src/cli/start.ts --data "/tmp/x1/data"',
            "node src/cli/start.ts --data /tmp/x1/data --data /tmp/x2/data",
            "node src/cli/start.ts --data /tmp/x1/data 2>&1 | tail -5",
            "cd fomo-bot && node src/cli/start.ts --data /tmp/x1/data",
            "node src/cli/setup.ts --data /tmp/x1/d; node src/cli/start.ts --data /tmp/x1/d",
        ]
        self.shell(None, cmds)
        self.shell(None, ["node src/cli/start.ts --data /tmp/x1/data"], cwd=FOMO)
        cmds = [
            r"node src\cli\start.ts --data %TEMP%\x1\data",
            r"node src\cli\setup.ts --data %TMP%\x1\data",
            r"node src\cli\start.ts --data $env:TEMP\x1\data",
            r'node.exe src\cli\setup.ts --data "$env:TMP\x1\data"',
            "node src/cli/start.ts --data $env:temp/x1/data",
            r"node src\cli\start.ts --data C:\Users\me\AppData\Local\Temp\x1\data",
        ]
        self.shell(None, cmds, tool="PowerShell")

    def test_without_a_data_folder_of_its_own_denied(self) -> None:
        self.shell(
            "deny",
            [
                "node src/cli/start.ts",
                "node src/cli/setup.ts",
                "node start.ts",
                "node setup.ts",
                "node src/cli/START.ts",
                "/usr/local/bin/node src/cli/start.ts",
                "npx tsx src/cli/start.ts",
                "echo --data /tmp/x1/data; node src/cli/start.ts",
                "node src/cli/start.ts && node src/cli/kill.ts --data /tmp/x1/data",
                "node src/cli/start.ts | echo --data /tmp/x1/data",
                "node src/cli/start.ts & echo --data /tmp/x1/data",
                "node src/cli/start.ts\necho --data /tmp/x1/data",
                "node src/cli/setup.ts --data /tmp/x1/data; node src/cli/start.ts",
            ],
        )
        cmds = [r"node.exe src\cli\start.ts", r'& "C:\Program Files\nodejs\node.exe" src\cli\setup.ts']
        self.shell("deny", cmds, tool="PowerShell")

    def test_any_other_folder_denied(self) -> None:
        folders = [
            "/home/me/x1/data",
            "/home/me/tmp/x1",
            "/tmpx/x1",
            "./x1/data",
            "~/x1/data",
            "$HOME/x1/data",
            "$MYDIR/x1/data",
            "/tmp/$NAME/data",
            "/tmp",
            "/tmp/",
            "/tmp/.",
            "/var/tmp/",
            "$TMPDIR",
            "${TMPDIR}/",
            "/tmp/x1/../../home/me/x",
            "/tmp/x1/../x2",
            "/tmp/*/data",
            "/tmp/x?/data",
            "/tmp/x1/data --data /home/me/x1",
            "/home/me/x1 --data /tmp/x1/data",
        ]
        self.shell("deny", [f"node src/cli/start.ts --data {folder}" for folder in folders])
        self.shell("deny", ["node src/cli/setup.ts --data=/home/me/x1"])
        folders = [
            r"C:\fomo\data",
            "%TEMP%",
            "$env:TEMP",
            r"%LOCALAPPDATA%\x1",
            r"$env:USERPROFILE\x1",
            r"C:\Users\me\AppData\Local\Temp",
            r"%TEMP%\..\x1",
        ]
        self.shell("deny", [rf"node src\cli\start.ts --data {folder}" for folder in folders], "PowerShell")

    def test_the_data_folder_rule_still_holds_inside(self) -> None:
        cmds = [
            "node src/cli/start.ts --data /tmp/fomo-bot/data",
            "node src/cli/start.ts --data /tmp/x1/data && cat fomo-bot/data/bot.db",
        ]
        self.shell("deny", cmds)


class G7ResetTestByName(RuleCase):
    def test_the_test_run_by_node_allowed(self) -> None:
        self.shell(
            None,
            [
                f"node --test {RESET_TEST}",
                f"node --test fomo-bot/{RESET_TEST}",
                f"node --test {FOMO}/{RESET_TEST}",
                f"node --test {RESET_TEST} tests/unit/cli/setup.test.ts",
                f"cd fomo-bot && node --test {RESET_TEST} 2>&1 | tail -20",
                f"node --frozen-intrinsics --import ./tests/setup/no-secrets.ts --test {RESET_TEST}",
            ],
        )
        self.shell(None, [f"node --test {RESET_TEST}"], cwd=FOMO)
        cmds = [r"node --test tests\unit\cli\reset-halt.test.ts"]
        self.shell(None, cmds, tool="PowerShell", cwd=FOMO_WIN)

    def test_the_word_in_any_other_place_denied(self) -> None:
        self.shell(
            "deny",
            [
                f"node --test {RESET_TEST} && fomo reset-halt",
                f"node --test {RESET_TEST}; node src/cli/reset-halt.ts",
                f"node --test {RESET_TEST} && uv run samsulek reset-halt",
                f"node --test {RESET_TEST} reset-halt",
                "node --test src/cli/reset-halt.ts",
                "node --test tests/unit/risk/reset-halt.test.ts",
                "node --test reset-halt.test.ts",
            ],
        )

    def test_the_file_in_any_other_command_denied(self) -> None:
        self.shell(
            "deny",
            [
                f"node {RESET_TEST}",
                f"cat {RESET_TEST}",
                f"sed -n 1,5p {RESET_TEST}",
                f"git add {RESET_TEST}",
                f"echo --test; node {RESET_TEST}",
                f"node --test tests/unit/cli/setup.test.ts && cat {RESET_TEST}",
                f"node --test {RESET_TEST}; cat {RESET_TEST}",
            ],
        )

    def test_the_rest_of_the_command_is_looked_at_as_before(self) -> None:
        self.shell(
            "deny",
            [
                f"node --test {RESET_TEST} --clear-kill",
                f"node --test {RESET_TEST} && rm state/halt.json",
                f"node --test {RESET_TEST}; cat .env",
            ],
        )
        self.shell("ask", [f"node --test {RESET_TEST} && rm config/risk.yaml"])


class G8TelegramToken(RuleCase):
    def test_giving_it_a_value_denied(self) -> None:
        self.shell(
            "deny",
            [
                "FOMO_BOT_TOKEN=abc node src/cli/kill.ts",
                "git status; FOMO_BOT_TOKEN='abc' node src/cli/kill.ts",
                "env FOMO_BOT_TOKEN=abc node src/cli/kill.ts",
                "export FOMO_BOT_TOKEN=abc",
                "read FOMO_BOT_TOKEN",
                "read -rs FOMO_BOT_TOKEN",
                "node -e \"process.env['FOMO_BOT_TOKEN'] = 'abc'\"",
                "node -e 'process.env[\"FOMO_BOT_TOKEN\"] = 1'",
            ],
        )
        self.shell(
            "deny",
            [
                "set FOMO_BOT_TOKEN=abc",
                "cmd /c set FOMO_BOT_TOKEN=abc",
                "setx FOMO_BOT_TOKEN abc",
                "$env:FOMO_BOT_TOKEN = 'abc'",
                '$env:FOMO_BOT_TOKEN = Read-Host "Token"',
                "$env:fomo_bot_token='abc'",
                "${env:FOMO_BOT_TOKEN}='abc'",
                "New-Item -Path Env: -Name FOMO_BOT_TOKEN -Value abc",
                "Set-Item -Path Env:FOMO_BOT_TOKEN -Value abc",
            ],
            tool="PowerShell",
        )
        self.shell("deny", ["FOMO_BOT_TOKEN=abc node src/cli/kill.ts"], tool="Monitor")

    def test_naming_or_removing_it_allowed(self) -> None:
        self.shell(
            None,
            [
                "grep -n FOMO_BOT_TOKEN src/cli/terminal.ts",
                'grep -n "FOMO_BOT_TOKEN" fomo-bot/docs/RUNBOOK.md',
                "git grep -n FOMO_BOT_TOKEN",
                "unset FOMO_BOT_TOKEN",
                "unset FOMO_BOT_TOKEN; node src/cli/kill.ts",
            ],
        )
        self.tools(None, [("Grep", {"pattern": "FOMO_BOT_TOKEN=", "path": "fomo-bot/docs"})])


class G10ReviewOf9a(unittest.TestCase):
    """The security review of 2026-12-25 (PHASE3_DESIGN s.24.29): nothing is looser than before but G7."""

    BOT = "/home/me/samsulek/fomo-bot"

    def check(self, cases: list[tuple[str, str | None]]) -> None:
        for cmd, want in cases:
            with self.subTest(cmd=cmd):
                self.assertEqual(decide_in(self.BOT, "Bash", command=cmd), want)

    def test_the_old_checks_still_hold_as_they_were(self) -> None:
        self.check(
            [
                ("rm -rf fomo-bot/data/../", "deny"),
                ("cp x fomo-bot/data/../y", "deny"),
                ("cp x fomo-bot/src/config/caps.ts.bak", "ask"),
                ("cp x fomo-bot/ops/go-live-checklist.md.new", "ask"),
            ]
        )
        self.assertEqual(decide("Write", file_path="fomo-bot/data/../x", content="x"), "deny")

    def test_more_ways_to_the_folder_and_the_programs(self) -> None:
        self.check(
            [
                ("cat $(pwd)/data/fomo.sqlite", "deny"),
                ("ls (Join-Path $env:LOCALAPPDATA -ChildPath fomo-bot)", "deny"),
                ("$NODE src/cli/start.ts", "deny"),
                ("${NODE} src/cli/pair.ts", "deny"),
                ("$(which node) src/cli/start.ts --data /srv/x", "deny"),
                ("$(command -v node) src/cli/setup.ts", "deny"),
                ("$NODE src/cli/start.ts --data /tmp/x1/data", None),
                ("Start-Process .\\fomo.cmd -NoNewWindow -ArgumentList start", "deny"),
                ("Start-Process .\\fomo.cmd -NoNewWindow -ArgumentList kill", None),
            ]
        )

    def test_the_reset_test_only_where_node_begins_the_command(self) -> None:
        file = "tests/unit/cli/reset-halt.test.ts"
        self.check(
            [
                (f"rm node --test {file}", "deny"),
                (f"cat {file} | node --test", "deny"),
                (f"echo node --test {file}", "deny"),
                (f"timeout 600 /opt/node26/bin/node --test {file}", None),
                (f"PATH=/opt/node26/bin:$PATH node --test {file}", None),
                (f"(cd fomo-bot; node --test {file})", None),
                (f"X=$(node src/cli/reset-halt.ts) node --test {file}", "deny"),
            ]
        )

    def test_harmless_words_stay_usable(self) -> None:
        self.check(
            [
                ("timeout -s KILL 60 node x.ts > /tmp/o", None),
                ("timeout --signal=KILL 60 node x.ts > /tmp/o", None),
                ("python3 -c \"data = json.load(open('package.json'))\"", None),
                ("echo x > KILL", "deny"),
                ("python3 -c \"shutil.rmtree('data')\"", "deny"),
            ]
        )

    def test_a_long_command_is_answered_in_time(self) -> None:
        self.assertIsNone(decide("Bash", command="read " * 10_000))


class G9Settings(unittest.TestCase):
    DENY_BEFORE = (
        "Read(./secrets/**)",
        "Read(**/secrets/**)",
        "Edit(./secrets/**)",
        "Edit(**/secrets/**)",
        "Read(./**/*.key)",
        "Read(**/*.key)",
        "Edit(**/*.key)",
        "Read(**/*.pem)",
        "Edit(**/*.pem)",
        "Edit(./fomo-bot/data/**)",
        "Read(./**/*keypair*.json)",
        "Read(./.env)",
        "Read(./.env.*)",
        "Read(**/.env)",
        "Read(**/.env.*)",
        "Edit(./.env)",
        "Edit(./.env.*)",
        "Edit(**/.env)",
        "Edit(**/.env.*)",
        "Read(~/.config/solana/**)",
        "Read(**/*keypair*.json)",
        "Read(**/id.json)",
        "Bash(printenv)",
        "Bash(printenv *)",
        "Bash(env)",
        "Bash(LIVE=*)",
        "Bash(export LIVE*)",
        "Bash(solana-keygen *)",
        "Bash(solana transfer *)",
        "Bash(spl-token transfer *)",
    )
    DENY_NEW = (
        "Read(./fomo-bot/data/**)",
        "Read(~/AppData/Local/fomo-bot/**)",
        "Edit(~/AppData/Local/fomo-bot/**)",
    )
    ASK = (
        "Edit(./.claude/**)",
        "Edit(./config/risk.yaml)",
        "Edit(./ops/go_live_checklist.md)",
        "Edit(./fomo-bot/src/config/caps.ts)",
        "Edit(./fomo-bot/ops/go-live-checklist.md)",
    )

    def setUp(self) -> None:
        self.settings = json.loads((HOOK.parents[1] / "settings.json").read_text(encoding="utf-8"))

    def test_the_three_new_deny_lines_are_there(self) -> None:
        for line in self.DENY_NEW:
            with self.subTest(line=line):
                self.assertIn(line, self.settings["permissions"]["deny"])

    def test_no_line_of_before_is_lost(self) -> None:
        for key, lines in (("deny", self.DENY_BEFORE), ("ask", self.ASK)):
            for line in lines:
                with self.subTest(key=key, line=line):
                    self.assertIn(line, self.settings["permissions"][key])

    def test_nothing_else_changed(self) -> None:
        self.assertEqual(set(self.settings), {"$schema", "permissions", "hooks"})
        permissions = self.settings["permissions"]
        self.assertEqual(set(permissions), {"deny", "ask"})
        self.assertEqual(set(permissions["deny"]) - set(self.DENY_NEW), set(self.DENY_BEFORE))
        self.assertEqual(set(permissions["ask"]), set(self.ASK))
        hook = {
            "type": "command",
            "command": 'bash "$CLAUDE_PROJECT_DIR/.claude/hooks/run-guard.sh"',
            "shell": "bash",
            "timeout": 15,
            "onFailure": "block",
        }
        matcher = "Bash|PowerShell|Monitor|Read|Edit|Write|MultiEdit|NotebookEdit|Grep|Glob"
        self.assertEqual(self.settings["hooks"], {"PreToolUse": [{"matcher": matcher, "hooks": [hook]}]})


if __name__ == "__main__":
    unittest.main()

"""Planted-bug runner (TEST_PLAN.md; D14): applies one mutation at a time to a source file, runs the given
tests, restores the file and checks its hash. A mutant is caught when the tests fail. The tests run once without any
mutation first: if they fail then, nothing is measured and the run stops.

Usage, from fomo-bot/:  python3 ops/mutate.py <set.py>
A set file (kept in the session's scratchpad, not in git) defines:
  TESTS   = ['tests/unit/chain/ws.test.ts', ...]
  MUTANTS = [(file, old, new, label), ...]   # `old` must occur exactly once in the file
Node: the directory in FOMO_NODE_BIN, else /opt/node26/bin when it exists, else `node` from PATH; it must
be Node 26.13.0 (VERIFIED_FACTS s.8). Run it only on a checkout you may edit: it rewrites source files
while it runs (each is restored, and the run stops if a restore does not match the original's hash).
"""
import hashlib
import os
import runpy
import subprocess
import sys


def sha(path):
    with open(path, 'rb') as f:
        return hashlib.sha256(f.read()).hexdigest()


def node_env():
    env = dict(os.environ)
    bin_dir = env.get('FOMO_NODE_BIN') or ('/opt/node26/bin' if os.path.isdir('/opt/node26/bin') else '')
    if bin_dir:
        env['PATH'] = bin_dir + os.pathsep + env.get('PATH', '')
    return env


def main():
    if len(sys.argv) != 2:
        sys.exit('usage: python3 ops/mutate.py <set.py>')
    spec = runpy.run_path(sys.argv[1])
    tests = spec['TESTS']
    mutants = spec['MUTANTS']
    env = node_env()
    version = subprocess.run(['node', '--version'], env=env, capture_output=True, text=True).stdout.strip()
    if version != 'v26.13.0':
        sys.exit(f'Node 26.13.0 is needed, found {version or "none"}')
    cmd = ['node', '--frozen-intrinsics', '--disallow-code-generation-from-strings', '--import', './tests/setup/no-secrets.ts', '--test', *tests]
    if subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=600).returncode != 0:
        sys.exit('the tests fail without a planted bug: nothing would be measured')
    caught, survived, skipped = [], [], []
    for i, (path, old, new, label) in enumerate(mutants, 1):
        with open(path, encoding='utf-8') as f:
            original = f.read()
        before = sha(path)
        n = original.count(old)
        if n != 1:
            skipped.append((i, label, n))
            print(f'[{i}] NOT APPLIED ({n} matches): {label}', flush=True)
            continue
        try:
            with open(path, 'w', encoding='utf-8') as f:
                f.write(original.replace(old, new))
            try:
                code = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=600).returncode
            except subprocess.TimeoutExpired:
                code = 'timeout'
        finally:
            with open(path, 'w', encoding='utf-8') as f:
                f.write(original)
        if sha(path) != before:
            sys.exit(f'RESTORE FAILED: {path}')
        if code == 0:
            survived.append((i, label))
            print(f'[{i}] SURVIVED: {label}', flush=True)
        else:
            caught.append((i, label))
            print(f'[{i}] caught ({code}): {label}', flush=True)
    print(f'\n{len(mutants)} mutants: {len(caught)} caught, {len(survived)} survived, {len(skipped)} not applied')
    for i, label in survived:
        print(f'  survivor [{i}] {label}')
    for i, label, n in skipped:
        print(f'  not applied [{i}] {label} ({n} matches)')


main()

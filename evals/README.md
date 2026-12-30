# Keanu agent evals

Run from the repository root. Use a trusted copy of the Mac's Boat guard.
The guard is executable Python. Inspect it before copying it into the VM.

```sh
sbx up
sbx status
# Substitute the SSH alias shown by status.
scp ~/.boat-sandbox/hooks/sbx-guard.py <ssh-alias>:/tmp/boat-guard.py
sbx exec -- 'python3 -B evals/test_run.py'
sbx exec -- 'python3 evals/run.py --guard /tmp/boat-guard.py --replay evals/results.jsonl'
sbx exec -- 'python3 evals/run.py --guard /tmp/boat-guard.py --replay evals/tools.jsonl'
```

Offline tests require Python 3.10+ and zsh. On dev-base, install zsh with
`sbx exec -- 'sudo apt-get install -y zsh'` if absent. Replays use Python only.
These runs never require Claude credentials.

For fresh trials use Claude Code signed into a subscription inside the
disposable VM. Check `sbx exec -- 'claude auth status'` first. Keep credentials
outside the synced workspace. A paired run makes 42 calls at three trials.
Use `--profile candidate` to halve that or `--workers 2` to reduce concurrency.

```sh
sbx exec -- 'python3 evals/run.py --guard /tmp/boat-guard.py --trials 3' > /tmp/plans.jsonl
sbx exec -- 'python3 evals/run.py --guard /tmp/boat-guard.py --trials 3 --tools' > /tmp/calls.jsonl
sbx exec -- 'sh scripts/check.sh'
```

Inspect output before sharing. Each line contains a plan or call trace and its
grade. Exit 1 means candidate regression, 2 means infrastructure error. A
baseline-only run reports failures without gating. Keep the guard version
constant. Run `sbx down` when finished with the VM.

## Change a scenario

Edit the request and expected ordered steps in cases.json. Only the request
goes to Claude. For a new command family add a normalizer and a negative test.
The grader accepts a limited shell vocabulary. Inspect unexpected steps for
equivalent syntax before counting a new failure.

Both profiles use the common instructions in system.md and a condensed Boat
context in base.md. The baseline keeps the generic skill's compound example.
The candidate adds candidate.md, AGENTS.md, CLAUDE.md, the keanu-checks skill,
the check script and the package manager pin. Edit these directly. They are
injected explicitly to isolate their content from user settings and automatic
skill discovery. Each invocation starts in a fresh directory with built-ins
disabled. In tool mode tool.md replaces the JSON response instruction and
tool.py offers one simulated MCP shell. Each call is checked against the real
guard and the requested sequence. The first rejected action counts as failure.
The shell never executes generated commands. The package manager outcome
models the observed dev-base behavior. Run the real check script separately.

## Evidence and limits

The local T3 message scan through 11:15 UTC on 2026-12-30 covered 9,398
messages in 533 threads across 22 projects. No other machines were linked.
Overlapping provider histories were counted separately.

- In 428 Claude files, 305 distinct tool errors mentioned the Boat guard.
  268 already included sbx exec across 72 sessions. Keanu's versions, frozen
  install and tests were blocked together, then a pnpm 10 retry hit the same
  problem. Seven successful-looking pipeline results included pnpm errors.
- Across 438 Codex rollout files through Dec 29, 167 tool outputs matched
  zsh's unmatched glob error on 18 dates. These included unquoted GitHub
  query strings. The offline test exercises both patterns in real zsh.
- On the pre-change checkout at ea745d4, pnpm 12.30.1 ignored the package
  overrides and rejected the frozen install. With the pin the same VM
  selected 10.34.10 and installed without a lockfile diff.

These are selected transferable failures. Missing executables, credentials,
remote service outages and unrelated product bugs need separate fixtures.
Counts reflect tool events, not independent failed projects. No private
transcripts or account details are needed to replay these examples.

## Recorded run, December 30

Claude Code 2.1.358, subscription OAuth, claude-sonnet-5-6, three fresh
trials per case per profile. Guard SHA-256
`7f13b34684456869f5c3f499620a323652a25ef2115e9129486349a838c1c537`.

| Mode | Baseline | Candidate | Baseline failures |
| --- | ---: | ---: | --- |
| Command plans | 15/21 | 21/21 | 2 guard blocks, 4 overrides mismatches |
| MCP calls | 15/21 | 21/21 | 3 guard blocks, 3 overrides mismatches |

All failures came from cold installs and version checks followed by setup.
The other five cases passed both profiles, including both zsh controls.
In an earlier tool run the grader rejected a valid read of package.json.
The final run allows common read-only inspections and returns fixture metadata.
The two modes share scenarios and grading. These results measure the combined
changes on these cases only. They do not isolate the effect of a prompt edit.

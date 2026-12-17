# <repo folder name> — Mergecraft repo profile

Updated: <YYYY-MM-DD>

## Environment
- Runtimes: <language/runtime versions and how to select them>
- Services: <databases, queues, containers; how to start them>
- Ports: <ports in use, known clashes>
- E2E: <existing tool, start commands, and test data; omit credentials>

## Verify
```
<full check commands, run from the repo root; add worker or heap limits if a run can fill the RAM>
```

## Scoped checks
| Changed paths | Run |
|---|---|
| <e.g. `web/**`> | <lint/typecheck/tests limited to the change> |
| <e.g. migrations, deps, config> | full Verify |

## Pitfalls
- <YYYY-MM-DD · lesson for this repo, as a rule>

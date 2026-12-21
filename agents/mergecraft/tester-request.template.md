Read ~/.agents/mergecraft/tester.md before anything else.

# Tester request — <task>

Plan: <plan-path or none>
Mode: <e2e or reproduce>
SHA: <commit-to-test>
How to start the app: <commands or none>
Tools and device: <web: pw (Playwright CLI) | Puppeteer harness + reason | mobile: Maestro on <simulator ID or AVD>; <reuse running device (leave running) | boot for this run (shut down by ID after)>>
Test data: <fixtures or setup>
Allowed environments: <local by default, with any user-approved exceptions>
Previous report: <report-path or none>

## Cases

1. <T-ID and applicable A-ID, steps, expected result and environment for this case>

For a partial rerun, list the T-IDs to run and identify the untouched cases in Previous report. For standalone reproduction, describe the reported bug, steps and expected result without a plan or A-ID.

For Android reuse, include the running emulator serial with the AVD name.

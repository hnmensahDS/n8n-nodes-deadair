# n8n-nodes-deadair

An [n8n](https://n8n.io) community node for [Deadair](https://deadair.dev), heartbeat
monitoring for scheduled workflows.

n8n's Error Trigger only fires when a run crashes. It stays silent when a schedule stops firing, a run hangs, or a
run "succeeds" after processing nothing. With this node, each run checks in with Deadair, and you get a Slack,
Discord or webhook alert when a check-in is late, a run doesn't finish in time, a run fails, or it processes
fewer items than expected.

## Install

In n8n, go to **Settings > Community Nodes**, choose **Install**, and enter `n8n-nodes-deadair`.
See n8n's [community nodes guide](https://docs.n8n.io/integrations/community-nodes/installation/) for other options.

## Operations

**Heartbeat** (no credential needed, just the monitor's ping URL)
- **Report Success**: put at the end of your workflow. Sends the number of input items, so Deadair can alert on empty runs.
- **Report Start**: put right after the trigger. Together with a max run time on the monitor, this catches runs that hang.
- **Report Failure**: use in an error workflow for an immediate alert.

The node pings once per run (not once per item) and passes its input items through unchanged. If Deadair can't be
reached it retries for up to about a minute and then lets the workflow carry on, unless you turn on
**Fail Workflow If Deadair Is Unreachable**.

**Monitor** (needs the Deadair API credential)
- **Create**: name, period (for example `1h`), grace time, and optionally a max run time and minimum item count.
- **Get Many**: list your monitors with their status.
- **Delete**: remove a monitor by ID.

## Credentials

Create a free Deadair account. Your API key is shown once at sign-up, and you can generate a new one from your
dashboard. In n8n, create a **Deadair API** credential and paste the key. Leave the base URL as it is unless you
run Deadair yourself.

## Tips

- If the node before **Report Success** can output zero items, n8n won't run the next node, so no ping is sent and
  Deadair alerts that the run is late. To get an explicit "0 items" report instead, turn on **Always Output Data**
  in that previous node's settings.
- Set the monitor's grace time to cover normal variation in run length.

## Compatibility

Built with @n8n/node-cli 1.4.3 against n8n-workflow 3.x; passes `n8n-node lint` with n8n Cloud checks on. Tested end to end in n8n 3.4.4 (Docker): a workflow created a monitor with the stored credential, sent start and success pings, and listed monitors; the monitor went up with the run duration and item count recorded. A second workflow sent a failure ping (the monitor went down with reason "failed") and deleted the monitor. Version 0.1.1 was also installed from npm the way n8n's community package installer does it, and the same workflow ran successfully.

## Development

```bash
npm ci
npm run lint
npm run build
npm test
```

The tests run the node against a small in-memory stand-in for the Deadair API (`test/fake-deadair.mjs`).

## License

[MIT](LICENSE.md)

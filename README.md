# n8n-nodes-deadair

An [n8n](https://n8n.io) community node for [Deadair](https://deadair.dev), heartbeat
monitoring for scheduled workflows.

n8n's Error Trigger only fires when a run crashes. It stays silent when a schedule stops firing, a run hangs, or a
run "succeeds" after processing nothing. With this node, each run checks in with Deadair, and you get an email,
Slack, Discord or webhook alert when a check-in is late, a run doesn't finish in time, a run fails, or it processes
fewer items than expected.

## Install

This is a verified n8n community node, so it installs from the nodes panel on n8n Cloud and self-hosted n8n:
open the nodes panel in a workflow, search for **Deadair** and choose **Install**. The instance owner or an admin
installs it once; everyone on the instance can then use it.

On self-hosted n8n you can also go to **Settings > Community Nodes**, choose **Install**, and enter
`n8n-nodes-deadair`. See n8n's [guide to installing verified community nodes](https://docs.n8n.io/integrations/community-nodes/installation/verified-install/)
for details, including how an instance can turn verified nodes off.

## Operations

**Heartbeat** (no credential needed, just the monitor's ping URL)
- **Report Success**: put at the end of your workflow. Sends the number of input items, so Deadair can alert on empty runs
  (turn off **Report Item Count** under Options to leave it out).
- **Report Start**: put right after the trigger. Together with a max run time on the monitor, this catches runs that hang.
- **Report Failure**: use in an error workflow for an immediate alert.

The node pings once per run (not once per item) and passes its input items through unchanged. If Deadair can't be
reached it retries for up to about a minute and then lets the workflow carry on, unless you turn on
**Fail Workflow If Deadair Is Unreachable**.

**Monitor** (needs the Deadair API credential)
- **Create**: name, how often it runs (an interval like `1h`, or a cron schedule like `0 9 * * 1-5` with a time
  zone), and optionally a grace time (5 minutes if you leave it out), a max run time, a minimum item count and tags.
- **Get**: one monitor and its status.
- **Get Many**: your monitors with their status, optionally only those with a given tag.
- **Update**: change only the fields you add. A minimum of 0 or an empty max run time removes that rule.
- **Pause** and **Resume**: a paused monitor expects no pings and sends no alerts.
- **Delete**: remove a monitor.

Pick the monitor from a searchable list, or give its ID (a pasted monitor page URL works too). **Get** and
**Get Many** return the most used fields by default; turn off **Simplify** for every field.

## Example workflows

Two ready-made workflows to import, each with setup notes:

- [Scheduled workflow with a Deadair heartbeat](https://deadair.dev/integrations/n8n/scheduled-workflow-heartbeat.json):
  a start ping after the trigger and a success ping with the item count at the end.
- [Error workflow that reports failures](https://deadair.dev/integrations/n8n/error-workflow-alert.json): set it as
  the error workflow of the workflows you monitor.

More on each rule, with examples, at [deadair.dev/integrations/n8n](https://deadair.dev/integrations/n8n).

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

Built with @n8n/node-cli 1.4.3 against n8n-workflow 3.x; passes `n8n-node lint` with n8n Cloud checks on. Tested end to end in n8n 3.4.4 (Docker): a workflow created a monitor with the stored credential, sent start and success pings, and listed monitors; the monitor went up with the run duration and item count recorded. A second workflow sent a failure ping (the monitor went down with reason "failed") and deleted the monitor. Version 0.1.1 was also installed from npm the way n8n's community package installer does it, and the same workflow ran successfully. Version 0.2.0 ran in n8n 3.4.4 against a local Deadair: Create with a cron schedule, time zone and tags, then Get, Update, Pause, Resume, Get Many filtered by tag, Delete given a plain ID as saved by 0.1.x, and Get of the deleted monitor (the not-found message).

## Version history

- **0.2.1**: node version 1.1, in line with n8n's guidelines: Grace Time is under Additional Fields on Create,
  and Report Item Count is under Options on Report Success. Workflows saved with earlier versions keep working.
- **0.2.0**: Get, Update, Pause and Resume for monitors; cron schedules, time zones and tags on Create; a tag
  filter and Simplify on Get Many; a searchable monitor list; clearer messages when Deadair turns a request down.
  Get Many now returns simplified monitors unless you turn off Simplify. Workflows saved with 0.1.x keep working.
- **0.1.3**: pings retry for about a minute when Deadair can't be reached.
- **0.1.0**: Heartbeat (start, success, failure) and Monitor (create, get many, delete).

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

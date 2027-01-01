# Alerts to email with n8n

`bench/ops_jobs.py` POSTs a JSON alert to `ALERT_WEBHOOK` when `JOB=engines` finds a failing engine, when `JOB=drift`
finds changed results (on Yahoo, unless `DRIFT_ENGINE` names another engine), and when any job stops with an error. This folder holds an n8n workflow that turns those alerts
into email.

1. In n8n, create a workflow and use **Import from URL** (or paste the file) with
   [`n8n-serpvet-alerts.workflow.json`](n8n-serpvet-alerts.workflow.json).
2. In **SerpVet alert webhook**, replace the path with a random UUID. The full production URL is a secret: anyone who
   has it can send you email.
3. In **Email**, pick your Gmail credential and replace `you@example.com` with the address to alert.
4. Activate the workflow, then set `ALERT_WEBHOOK` to its production URL (in Komodo, as a secret variable).

The email subject is `[SerpVet <status>] <summary>`. The body lists the job, status, time and output folder, then
`failing` (engines), `changed` (drift) or `error`. Payloads whose `source` is not `serpvet` are ignored.

# Evening "Tomorrow" reminder schedule

`reminder-logicapp.json` calls `/api/tomorrow-reminder` every half hour from 5:00 to 8:30 PM Seattle time.

Without it the reminder is best effort: it goes out only if the Smartsheet sync or an open board happens to
call the server between 4 and 9 PM.

Deploy: Azure portal → "Deploy a custom template" → "Build your own template in the editor" → paste the file →
pick the crew calendar's resource group → enter the sync secret (the `SYNC_SECRET` setting of the Static Web
App) → Create. Never put the secret in this repository.

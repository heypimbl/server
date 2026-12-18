# PIMBL server

## Installing
```bash
npm i
npx playwright install
```

## Running
```bash
npm run dev
```

## Testing
```bash
npm run test
```

## Dry runs and submission stats

`npm run dev` starts in dry-run mode (`PIMBL_NO_SUBMIT=1`). It fills the NYC311 form
through Review but never clicks Complete and Submit or Continue, requests a CAPTCHA
solution, or uploads an attachment. A dry run returns `dryRun: true`, not a 311 number.

`POST /problem` returns a 311 service request number only after confirmation.
Failed requests return an error and a request ID for looking up the failed step in the logs.
Do not automatically retry a submission that could not be confirmed: 311 may have received it.

`GET /stats` reports counts and the latest 20 outcomes (success, failure, or dry run).
Attempts are recorded in `PIMBL_STATE_DIR/submissions.jsonl`; the public stats response
omits coordinates, raw errors, and service request numbers.

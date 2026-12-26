# Operator runbook

A short checklist for running sediment day to day. It complements the setup and deployment notes in this repository.

## Daily checks

- Confirm that feeds are updating and that the newest items look current.
- Check backend and frontend error logs for repeated failures.
- Confirm that Supabase is reachable and that no migration is left half applied.

## When content looks stale

1. Note the time of the newest visible item and the feed it came from.
2. Check whether the source feed itself has published anything newer.
3. Look for fetch or parsing errors before changing stored data.
4. Record what you changed, so the next operator can tell a source outage from a local fix.

## Before a deployment

Review pending migrations, back up production data where the platform allows it, and keep the previous release available until the new one has served real traffic.

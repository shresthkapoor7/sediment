# Troubleshooting

This guide covers common problems when running Sediment, the research canvas for mapping papers, lineages and ideas with an AI agent.

## The frontend cannot reach the backend

- Start the FastAPI backend before starting the Next.js frontend.
- Check that backend/.env contains the values listed in docs/development.md.
- Read the backend terminal output for the first error and fix that error before retrying.

## The agent does not reply

- Confirm that your Anthropic key is present in backend/.env and has not expired.
- Check that your Supabase project values and ACTOR_KEY_SECRET are set.
- Try a new chat on a small canvas to rule out a problem with one board.

## Papers or canvas changes do not load

- Reload the page and check whether the canvas loads in a private browser window.
- Check the browser console and backend output for failed requests.
- Confirm that the Supabase migrations have been applied to the project you configured.

## Still stuck

Follow [SUPPORT.md](SUPPORT.md) and include your operating system, browser, the steps you took and the relevant frontend and backend error messages. Do not include API keys or other secrets.

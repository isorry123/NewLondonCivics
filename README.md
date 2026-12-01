# New London Civic Action

- `index.html`: the public page. Reads its data from `data/agendas.js`.
- `data/agendas.js`: the "database" (a plain JS file listing PDF links per board).
- `scripts/update-agendas.mjs`: opens newlondonct.gov/agendas-minutes in a headless browser, picks each board, and adds any new PDF links to the database.
- `.github/workflows/update-agendas.yml`: runs the script every weekday and commits changes.

## Setup
1. Put this folder in a GitHub repo.
2. Settings > Actions > General > Workflow permissions: choose "Read and write".
3. Actions tab > "Update meeting list" > Run workflow, to test it.

## Adding a board
Add it to `BOARDS` in `scripts/update-agendas.mjs` and to `BOARDS` (with an email) in `index.html`.

## Adding a link by hand
Paste the PDF URL into the right list in `data/agendas.js`.

## If the run fails with "No links found"
Download the `debug` artifact from the failed run. The screenshot shows what the browser saw.
The most likely fix is the drop-down or paging selector in `scrapeBoard()`.

# Contributing to Cümle

For a small bug fix, open a pull request with a reproduction and test results. For a larger feature or schema change, open an issue first so we can agree on scope.

## Getting started

Follow the [README](README.md) to seed the synthetic demo dataset and run the local Worker. Development and tests run completely offline without access to any private subtitle library, production D1 database, or API keys.

## Checks

Run the full local gate before opening a pull request:

```sh
bun run check
```

This runs TypeScript checks for both the Worker (`tsconfig.json`) and browser bundle (`tsconfig.client.json`), executes the full Bun + Miniflare test suite, and builds `dist/`.

Add or update tests when fixing a bug or changing Turkish text splitting, grammar detection, `i+1` scoring, or D1 query behavior. Use only synthetic Turkish sentences in tests and fixtures.

## Pull requests

Explain the problem, the resulting behavior, and what you verified. Keep unrelated formatting and generated files out of your diff.

Never commit `.dev.vars`, API keys, personal subtitle corpora, `data/` artifacts, or media files. Inspect `git diff --cached` before committing.

By submitting a contribution, you agree to license your original contribution under this project's [MIT license](LICENSE).

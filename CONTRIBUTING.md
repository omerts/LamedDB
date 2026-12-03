# Contributing to LamedDB

Thanks for helping out. This page is the short version. See [README.md](README.md) for what LamedDB does and how to use the API. See [AGENTS.md](AGENTS.md) for the project rules that reviews apply.

## Setup

You need Node.js 20 or newer.

```bash
npm ci
```

## Common commands

```bash
npm run dev        # run the server locally on http://127.0.0.1:8080
npm run typecheck  # type-check src and test
npm test           # run the full test suite
npm run build      # compile to dist/
```

## Before you open a pull request

- Run `npm run typecheck`, `npm test` and `npm run build`. All three should pass.
- Add tests for failure paths (invalid input, missing resources, precondition failures, limits) along with the happy path.
- Follow the rules in [AGENTS.md](AGENTS.md), for example rejecting unsupported headers, query parameters and options with `400` instead of ignoring them.
- Keep the change focused and describe what changed and why in the pull request.

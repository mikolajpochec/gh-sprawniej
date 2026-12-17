# gh-sprawniej

Use [Sprawniej](https://mikolajpochec.github.io/sprawniej/) with the GitHub CLI's sign-in, without a GitHub key in the
browser.

```sh
gh extension install mikolajpochec/gh-sprawniej
gh sprawniej            # connect a browser; the first time it asks whether to start by itself at login
gh sprawniej stop       # stop the connector running in the background
gh sprawniej setup      # the questions again
gh sprawniej forget     # disconnect every browser
```

`gh sprawniej` starts the connector in the background, so the terminal can be closed. Without starting at login
(Windows, or if you said no), run it again after a restart. To remove it, run `gh sprawniej setup`, answer no to
starting at login, run `gh sprawniej stop`, then `gh extension remove sprawniej`. How it works and
what it allows is in [docs/gh-connector.md](https://github.com/mikolajpochec/sprawniej/blob/main/docs/gh-connector.md),
and setting it up step by step in
[docs/connector-setup.md](https://github.com/mikolajpochec/sprawniej/blob/main/docs/connector-setup.md).

## Development

Sprawniej includes this repository as a git submodule at `connector/gh-sprawniej`, and the app imports
`protocol.ts` from it, so the page and the connector always share one copy. Paths like `src/github/api.ts` in
comments are in the [Sprawniej repository](https://github.com/mikolajpochec/sprawniej).

```sh
bun install
bun test               # the connector's own tests (tests/)
bun run typecheck
gh extension install . # run this checkout as `gh sprawniej` (needs Bun)
```

The tests of the page talking to the connector are in Sprawniej (`tests/connector.test.ts`).

## Releasing

Push a tag (`v1.2.0`). The Release workflow tests, builds one program per system with `build.sh` and a pinned Bun,
attests them and publishes them as a release, which `gh extension install` and `gh extension upgrade` pick up.
Release the connector before the version of Sprawniej that needs it, then point the submodule in Sprawniej at the
released commit.


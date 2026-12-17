# gh-sprawniej

Use [Sprawniej](https://mikolajpochec.github.io/sprawniej/) with the GitHub CLI's sign-in, without a GitHub key in the
browser.

```sh
gh sprawniej            # connect a browser; the first time it asks whether to start by itself at login
gh sprawniej setup      # the questions again
gh sprawniej forget     # disconnect every browser
```

Without starting at login (Windows, or if you said no), keep `gh sprawniej` open while you use Sprawniej. To remove
it, run `gh sprawniej setup`, answer no to starting at login, then `gh extension remove sprawniej`. How it works and
what it allows is in [docs/gh-connector.md](../../docs/gh-connector.md).

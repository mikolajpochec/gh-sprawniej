# gh-sprawniej

Use [Sprawniej](https://mikolajpochec.github.io/sprawniej/) with the GitHub CLI's sign-in, without a GitHub key in the
browser.

```sh
gh sprawniej            # connect a browser; the first time it asks whether to start by itself at login
gh sprawniej stop       # stop the connector running in the background
gh sprawniej setup      # the questions again
gh sprawniej forget     # disconnect every browser
```

`gh sprawniej` starts the connector in the background, so the terminal can be closed. Without starting at login
(Windows, or if you said no), run it again after a restart. To remove it, run `gh sprawniej setup`, answer no to
starting at login, run `gh sprawniej stop`, then `gh extension remove sprawniej`. How it works and
what it allows is in [docs/gh-connector.md](../../docs/gh-connector.md).

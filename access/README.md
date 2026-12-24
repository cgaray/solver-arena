# Login screen

solver-arena sits behind Cloudflare Access, so Cloudflare serves the login screen. Nothing in this folder is deployed with the site. It has to be applied in Cloudflare.

## Custom page (Zero Trust Pay-as-you-go or Enterprise)

`login.html` is an [Access custom page](https://developers.cloudflare.com/cloudflare-one/reusable-components/custom-pages/access-custom-pages/) template. Cloudflare puts its own sign-in form where `<cf-access-authbox>` is. That element must appear exactly once, and scripts are not allowed.

```sh
cf zero-trust access custom-pages validate --type login --template="$(cat access/login.html)"
cf zero-trust access custom-pages create --name "solver-arena login" --type login \
  --custom-html="$(cat access/login.html)" --contract-version 2
```

Use the contract version that `validate` returns. Then assign the page to the solver-arena application only, under Custom block pages. Try it on a test application first: validation does not show a preview.

## Built-in page (any plan)

On the Free plan only the organization name, logo, header, footer and colors can change, under Zero Trust > Reusable components > Custom pages > Access login page. **These settings apply to every Access application in the account**, not just solver-arena.

| Setting | Value |
|---|---|
| Logo | A public URL for `site/favicon.svg`. The copy on the site is itself behind the login, so it won't load there. |
| Header text | Use the email address you were invited with |
| Background color | `#1747d1` |

## Google sign-in

The header currently says "Sign in with your invited Google account", but only the emailed code is offered. Either change the text as above, or add Google under Zero Trust > Integrations > Identity providers and allow it on the application.

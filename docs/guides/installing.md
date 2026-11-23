# Installing the packages

Xonava's packages are proprietary and published privately to **GitHub Packages**, not to npmjs.org. Install them
from the `@xonava` scope on `https://npm.pkg.github.com`. Every read requires authentication, even for a member of
the `xonava` organization.

| Package | Contains | Peer dependencies |
| --- | --- | --- |
| `@xonava/core` | Zero-dependency framework core | none |
| `@xonava/adapters` | PostgreSQL, MySQL and D1 persistence, HTTP bindings, cache and storage | the ones you use, from the list below |
| `@xonava/testing` | Conformance contracts and test kit for adapters | `vitest` |

## 1. Point the `@xonava` scope at GitHub Packages

Add to the project's `.npmrc` (commit it; it contains no secret):

```ini
@xonava:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}
```

npm expands `${NODE_AUTH_TOKEN}` from the environment, so the token never enters the file.

## 2. Authenticate locally

Create a **classic** personal access token with the `read:packages` scope (GitHub's fine-grained tokens do not
support GitHub Packages for npm). If the `xonava` organization requires SSO, authorize the token for it. Then:

```sh
export NODE_AUTH_TOKEN=<your token>
npm install @xonava/core @xonava/adapters
```

Keep the token in your shell profile or a password manager, not in the repository.

## 3. Authenticate in CI

Consumer repositories use the workflow's own `GITHUB_TOKEN`; no personal token is needed.

1. A maintainer of `xonava` opens each package on GitHub (**Packages**, then the package, then **Package settings**)
   and grants your repository under **Manage Actions access**, with read role. Do this for every package you install.
2. Grant the job read access to packages and wire the token into `setup-node`:

```yaml
permissions:
  contents: read
  packages: read

jobs:
  test:
    runs-on: ubuntu-latest
    env:
      NODE_AUTH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm
          registry-url: https://npm.pkg.github.com
          scope: "@xonava"
      - run: npm ci
```

Without step 1, `npm ci` fails with a 403 on `@xonava` packages even though the `.npmrc` is correct.

## 4. Install the peer dependencies

`@xonava/adapters` declares its database drivers and HTTP frameworks as optional peer dependencies. Install only the
ones you use, at the versions in the adapters' `package.json`:

| You use | Install |
| --- | --- |
| `@xonava/adapters/drizzle-pg` | `drizzle-orm pg @types/pg` |
| `@xonava/adapters/drizzle-mysql` | `drizzle-orm mysql2` |
| `@xonava/adapters/drizzle-d1` | `drizzle-orm` |
| `@xonava/adapters/express` | `express @types/express` |
| `@xonava/adapters/fastify` | `fastify` |
| `@xonava/adapters/hono` | `hono` |
| `@xonava/testing` | `vitest` |

For example: `npm install drizzle-orm pg @types/pg`.

## Certificates

`@xonava/adapters` ships guarantee certificate sets for PostgreSQL, MySQL and D1 under
`@xonava/adapters/pg-certificate`, `@xonava/adapters/mysql-certificate` and `@xonava/adapters/d1-certificate`. Each
set is built and verified by the release check for one exact adapter build; see [release checks](release-checks.md).

## Related

- [Getting started](getting-started.md) for the first application.
- [Release checks](release-checks.md#publishing) for how packages are published and why they never go to npmjs.org.

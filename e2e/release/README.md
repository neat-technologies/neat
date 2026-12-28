# e2e/release, is main releasable?

Proves the **artifact**, not the source tree: packs every publishable package from the current build, installs the tarballs together into an empty directory the way a user's `npm i` would (install scripts on, so tree-sitter and other native modules build for that Node), and runs [`e2e/phase0`](../phase0/README.md) against the installed `neat` / `neat-mcp`. Nothing is published.

```bash
npx turbo build --concurrency=1
./e2e/release/run.sh                     # with the node on PATH
NODE_DIRS="$HOME/node-v20.0.0-darwin-arm64/bin $HOME/node-v22.12.0-darwin-arm64/bin" ./e2e/release/run.sh
```

Each `NODE_DIRS` entry is a Node `bin` directory (its own `node` and `npm`), from a nodejs.org tarball, nvm, or Homebrew. A version fails on a non-zero install, any `EBADENGINE`, or any failing phase0 case. The exit code is the number of failing versions; logs stay in the printed directory.

Run it before tagging a release: it covers what `publish.yml`'s post-publish umbrella smoke can only find after the versions are already on npm.

Then [`e2e/start-path-images`](../start-path-images/run.sh): it runs `neat init --apply` on a pnpm workspace (pnpm's default isolated layout), an npm workspace and a single package, each with a per-service Dockerfile. It builds each image with this build's `@neat.is/otel-node`, installed by the fixture's own package manager with a frozen install, and passes when the container keeps running and an OTLP sink receives the service's spans. It needs Docker. Nightly runs it after this one. Run it before tagging too: a start path that only fails inside an image is invisible to every other check.

Then the sandbox's own layers: `NEAT_DOCKER_E2E=1 npx vitest run test/sandbox-layers-e2e.test.ts` in `packages/core`. It builds the browser base and the OTel attach layer for real, launches Chromium offline as the unprivileged user, and checks that a pnpm workspace app's http and pg spans reach a sink. It needs Docker and network for the builds. `test/sandbox-matches-ci-e2e.test.ts` runs the same way: small repos whose tests pass in an ordinary CI must pass in the sandbox, and fail there when a test is broken. These and every other test file that reads `NEAT_DOCKER_E2E` run every night in [`docker-tests.yml`](../../.github/workflows/docker-tests.yml), which publishes nothing and opens an issue when one fails.

#!/usr/bin/env bash
# Publishes one release everywhere: run by softwarity/release-flow (its `publish`
# input) once the release commit and tag exist on the runner, before anything is
# pushed. A failure here pushes nothing - no tag, no GitHub Release, no commit.
#
# Maven Central first: it is the registry that validates what it is given
# (signatures, javadoc, pom metadata) and can refuse, and the deploy waits for that
# validation. npm takes whatever it is handed, and no registry gives a version back.
set -euo pipefail

echo "Publishing ${RELEASE_VERSION} (${RELEASE_TAG})"

# The parent pom and quarkus-livewire, signed, with sources and javadoc; the
# conformance fixture is excluded in the pom. Already tested by the workflow.
(cd quarkus && ./mvnw -B -Prelease -DskipTests deploy)

# The Rust crate, when the organisation has a crates.io token. Without one it is
# fetched from git under the release tag (cargo finds it in rust/ by its name),
# which needs nothing published - so a missing token is said, not failed on.
if [ -n "${CARGO_REGISTRY_TOKEN:-}" ]; then
  (cd rust && cargo publish --locked)
else
  echo "No CARGO_REGISTRY_TOKEN: softwarity-livewire is not sent to crates.io; it is fetched from git under ${RELEASE_TAG}."
fi

# npm, in dependency order: the protocol first, since every other one names it.
#
# The first three carry `main`/`types` pointing into their own `dist`, so the
# workspace root is the package. The Angular one does not: ng-packagr writes the
# real manifest into `dist`, and that directory *is* the package.
npm publish --workspace @softwarity/livewire-protocol
npm publish --workspace @softwarity/livewire-mock
npm publish --workspace @softwarity/nestjs-livewire
npm publish ./packages/angular/dist

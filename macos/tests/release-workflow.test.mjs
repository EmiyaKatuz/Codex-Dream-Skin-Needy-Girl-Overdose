import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const workflowPath = path.resolve(here, "../../.github/workflows/release.yml");
const workflow = await fs.readFile(workflowPath, "utf8");

assert.match(
  workflow,
  /^\s+ref: \$\{\{ github\.sha \}\}\s*$/m,
  "The release guard must check out the immutable event commit.",
);
assert.doesNotMatch(
  workflow,
  /^\s+ref: main\s*$/m,
  "The release guard must not check out moving main.",
);
assert.match(
  workflow,
  /^\s+event_sha="\$\(git rev-parse HEAD\)"\s*$/m,
  "The release candidate must derive from the checked-out event commit.",
);
assert.match(workflow, /^\s+release_sha="\$event_sha"\s*$/m);
assert.doesNotMatch(
  workflow,
  /main_sha="\$\(git rev-parse origin\/main\)"/,
  "The release candidate must not be rebound to a later origin/main tip.",
);
assert.match(
  workflow,
  /if \[\[ "\$EVENT_NAME" == "workflow_dispatch" \|\| "\$version_unchanged" == "true" \]\]; then\s+release_sha="\$tag_commit"/,
  "A manual retry must resume an incomplete release from its immutable existing tag commit.",
);

assert.match(workflow, /guard:\s+name: Prepare release candidate\s+if: github\.ref == 'refs\/heads\/main'/);
assert.match(workflow, /if \[\[ "\$EVENT_NAME" == "workflow_dispatch" && -z "\$tag_sha" \]\]; then\s+echo [^\n]+\s+exit 1/);
assert.match(workflow, /git merge-base --is-ancestor "\$tag_commit" "\$event_sha"/);
assert.match(workflow, /\[\[ "\$GITHUB_EVENT_NAME" == "push" && "\$GITHUB_REF" == "refs\/heads\/main" \]\] \|\| \{[^}]+exit 1/);
assert.match(workflow, /cat "docs\/releases\/v\$\{VERSION\}\.md" > release-notes\.md/,
  "Version-specific changes and contributor credits must reach the public release notes.");

assert.match(
  workflow,
  /if \[\[ "\$previous_version" == "\$version" \]\]; then\s+version_unchanged="true"\s+should_release="false"/,
  "A main push with no version change must never rebuild or retry a release.",
);

console.log("PASS: Release workflow binds assets and tag to the exact event commit.");

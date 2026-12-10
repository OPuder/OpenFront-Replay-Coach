import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const workflowDir = path.resolve(".github/workflows");
const workflows = fs.readdirSync(workflowDir).filter(name => name.endsWith(".yml"));
const expected = new Map([
  ["actions/checkout", "v7.0.1"],
  ["actions/setup-node", "v7.1.0"],
  ["actions/cache", "v6.1.0"],
  ["actions/upload-artifact", "v7.0.2"],
  ["actions/download-artifact", "v8.0.2"],
  ["actions/setup-java", "v6.3.0"],
  ["actions/github-script", "v9.0.0"],
  ["softprops/action-gh-release", "v3.0.4"],
  ["android-actions/setup-android", "v4.0.4"],
  ["reactivecircus/android-emulator-runner", "v2.38.0"],
  ["gradle/actions/setup-gradle", "v6.4.1"],
]);

let checked = 0;
for (const name of workflows) {
  const content = fs.readFileSync(path.join(workflowDir, name), "utf8");
  for (const match of content.matchAll(/^\s*uses:\s*([^\s]+)\s*$/gm)) {
    const uses = match[1];
    const separator = uses.lastIndexOf("@");
    if (separator < 0) continue;
    const action = uses.slice(0, separator);
    if (!expected.has(action)) continue;
    const version = uses.slice(separator + 1);
    assert.equal(version, expected.get(action), name + " must use the reviewed Node-24-compatible version of " + action);
    checked++;
  }
}
assert.ok(checked >= 30, "The workflow inventory should check all relevant action pins; checked " + checked);
for (const name of workflows) {
  const content = fs.readFileSync(path.join(workflowDir, name), "utf8");
  assert.doesNotMatch(content, /actions\/(?:checkout|setup-node|cache|upload-artifact|download-artifact|setup-java)@v4\b|actions\/github-script@v7\b|softprops\/action-gh-release@v2\b/,
    name + " must not keep the deprecated Node 20 action majors.");
}
const gradleWorkflow = fs.readFileSync(path.join(workflowDir, "update-validation.yml"), "utf8");
assert.match(gradleWorkflow, /gradle\/actions\/setup-gradle@v6\.4\.1[\s\S]*?cache-provider: basic/,
  "Gradle cache must remain on the open-source GitHub cache provider after the v6 migration.");
console.log("GitHub Actions runtime contract passed: " + checked + " action pins use reviewed Node-24-compatible releases.");

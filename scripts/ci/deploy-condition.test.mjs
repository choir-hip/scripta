// Pins the staging deploy's job condition (.github/workflows/deploy-staging.yml).
// A green CI run deploys only when it ran on this repository's own `main` and
// was a push or a manual dispatch of CI: a pull request whose head branch is
// named `main` (from this repository or a fork) also reports head_branch
// "main", and deploying its green run would ship main's tip even while main's
// own run is red. Each clause is checked on its own so the failure names the
// one removed, and the whole expression is compared so a clause cannot be
// widened with an `||`.
//
//   node --test scripts/ci/deploy-condition.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const WORKFLOW = new URL("../../.github/workflows/deploy-staging.yml", import.meta.url);

export const REQUIRED = [
    "github.event.workflow_run.conclusion == 'success'",
    "github.event.workflow_run.head_branch == 'main'",
    "github.event.workflow_run.event == 'push'",
    "github.event.workflow_run.event == 'workflow_dispatch'",
    "github.event.workflow_run.head_repository.full_name == github.repository",
];

export const EXPECTED =
    "github.event_name == 'workflow_dispatch' || " +
    "(github.event.workflow_run.conclusion == 'success' && " +
    "github.event.workflow_run.head_branch == 'main' && " +
    "(github.event.workflow_run.event == 'push' || github.event.workflow_run.event == 'workflow_dispatch') && " +
    "github.event.workflow_run.head_repository.full_name == github.repository)";

/** The deploy job's `if:` (a folded `>-` block), with whitespace collapsed and parentheses tightened. */
export function deployCondition(text) {
    const lines = text.split("\n");
    const start = lines.findIndex((line) => /^ {4}if: >-\s*$/.test(line));
    if (start < 0) throw new Error("no folded `if: >-` on the deploy job");
    const body = [];
    for (const line of lines.slice(start + 1)) {
        if (!/^ {6}/.test(line)) break;
        body.push(line.trim());
    }
    return body.join(" ").replace(/\s+/g, " ").replace(/\( /g, "(").replace(/ \)/g, ")").trim();
}

const condition = deployCondition(readFileSync(WORKFLOW, "utf8"));

for (const clause of REQUIRED) {
    test(`the deploy condition requires ${clause}`, () => {
        assert.ok(condition.includes(clause), `missing from the deploy condition: ${clause}\n${condition}`);
    });
}

test("the deploy condition is exactly the reviewed expression (no clause widened)", () => {
    assert.equal(condition, EXPECTED);
});

test("the parser reads a folded condition and stops at the next key", () => {
    const sample = ["  deploy:", "    if: >-", "      a == 'b' ||", "      (c &&", "       d)", "    runs-on: x"].join("\n");
    assert.equal(deployCondition(sample), "a == 'b' || (c && d)");
    assert.throws(() => deployCondition("    if: a"), /no folded/);
});

// Pins the staging deploy's job condition (.github/workflows/deploy-staging.yml).
// A green CI run deploys only when it ran on this repository's own `main` and
// was a push or a manual dispatch of CI: a pull request whose head branch is
// named `main` (from this repository or a fork) also reports head_branch
// "main", and deploying its green run would ship main's tip even while main's
// own run is red. Each clause is checked on its own so the failure names the
// one removed, and the whole expression is compared so a clause cannot be
// widened with an `||`. The job list and the trigger are pinned too, so a
// second job without the condition, or another workflow's completion, cannot
// deploy. This is a tripwire, not a lock: a workflow_run deploy runs the
// workflow as it is on main, so a push that widens it turns its own CI red
// but the widened file already applies to the next completion (docs/ci.md).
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

/** The top-level `on:` block's lines (comments and blank lines dropped), as written. */
export function triggerBlock(text) {
    const lines = text.split("\n");
    const start = lines.findIndex((line) => line === "on:");
    if (start < 0) throw new Error("no top-level `on:`");
    const body = [];
    for (const line of lines.slice(start + 1)) {
        if (/^\S/.test(line)) break;
        if (line.trim() && !line.trim().startsWith("#")) body.push(line.replace(/\s+$/, ""));
    }
    return body;
}

/** The names of the jobs under the top-level `jobs:`. */
export function jobNames(text) {
    const lines = text.split("\n");
    const start = lines.findIndex((line) => line === "jobs:");
    if (start < 0) throw new Error("no top-level `jobs:`");
    const names = [];
    for (const line of lines.slice(start + 1)) {
        if (/^\S/.test(line)) break;
        const m = /^ {2}([^\s#:][^:]*):\s*(#.*)?$/.exec(line);
        if (m) names.push(m[1]);
    }
    return names;
}

export const TRIGGER = ["  workflow_run:", "    workflows: [CI]", "    types: [completed]", "    branches: [main]", "  workflow_dispatch:"];

const text = readFileSync(WORKFLOW, "utf8");
const condition = deployCondition(text);

for (const clause of REQUIRED) {
    test(`the deploy condition requires ${clause}`, () => {
        assert.ok(condition.includes(clause), `missing from the deploy condition: ${clause}\n${condition}`);
    });
}

test("the deploy condition is exactly the reviewed expression (no clause widened)", () => {
    assert.equal(condition, EXPECTED);
});

test("the workflow has exactly the one job the condition guards", () => {
    assert.deepEqual(jobNames(text), ["deploy"]);
    assert.equal((text.match(/^ {4}if:/gm) ?? []).length, 1, "one job-level if:");
});

test("the trigger is exactly CI completing on main, or a manual dispatch", () => {
    assert.deepEqual(triggerBlock(text), TRIGGER);
});

test("the job and trigger readers see a second job and a widened trigger (controls)", () => {
    assert.deepEqual(jobNames("jobs:\n  deploy:\n    if: x\n  other: # c\n    runs-on: y\nnext:\n  z:\n"), ["deploy", "other"]);
    assert.notDeepEqual(triggerBlock("on:\n  workflow_run:\n    workflows: [CI, Other]\n    types: [completed]\n  # c\n\n  workflow_dispatch:\njobs:\n"), TRIGGER);
    assert.deepEqual(triggerBlock(`on:\n${TRIGGER.join("\n")}\n  # a comment\n\njobs:\n`), TRIGGER);
    assert.throws(() => jobNames("on:\n"), /no top-level/);
    assert.throws(() => triggerBlock("jobs:\n"), /no top-level/);
});

test("the parser reads a folded condition and stops at the next key", () => {
    const sample = ["  deploy:", "    if: >-", "      a == 'b' ||", "      (c &&", "       d)", "    runs-on: x"].join("\n");
    assert.equal(deployCondition(sample), "a == 'b' || (c && d)");
    assert.throws(() => deployCondition("    if: a"), /no folded/);
});

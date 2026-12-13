// A rule is a check run twice: against the real code, where it must pass,
// and against each control (the code with that rule's enforcement taken
// out, or its limit set to the unsafe value), where the same check must
// FAIL with an assertion. A control that passes means the check does not
// test the rule. `M` is whatever a control replaces: a driver factory in
// rules.test.ts, an owner-lock factory in ownership.test.ts.

import assert from "node:assert/strict";
import { describe } from "node:test";
import { bounded, test } from "./bounded.ts";

/** A `rule(name, check, controls)` whose real case runs `check(real)`. */
export function ruleOf<M>(real: M): (name: string, check: (make: M) => Promise<void>, controls: Record<string, M>) => void {
    return (name, check, controls) => {
        describe(name, () => {
            test("holds with the real code", () => check(real));
            for (const [label, make] of Object.entries(controls)) {
                test(`fails without it: ${label}`, async (t) => {
                    const failure = await bounded(check(make)).then(
                        () => null,
                        (e: unknown) => e,
                    );
                    assert.ok(failure instanceof assert.AssertionError, `the control was not caught by the check (${String(failure)})`);
                    // What the check caught, shown in the report so a reader can see it is the rule.
                    t.diagnostic(failure.message.split("\n")[0] ?? "");
                });
            }
        });
    };
}

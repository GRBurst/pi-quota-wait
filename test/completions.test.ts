import { test } from "node:test";
import assert from "node:assert/strict";
import { completeArgument, type ArgumentSlot } from "../extensions/quota-wait/core/completions.ts";

const OFFERS_CANCEL = [{ value: "cancel", label: "cancel", description: "end every wait in this process" }];
const ONE: readonly ArgumentSlot[] = [{ value: "cancel", description: "end every wait in this process" }];
const TWO: readonly ArgumentSlot[] = [{ value: "first" }, { value: "second" }];

test("an empty argument is offered every slot", () => {
  assert.deepEqual(completeArgument("", ONE), OFFERS_CANCEL);
});

test("a whitespace-only argument is an empty one", () => {
  assert.deepEqual(completeArgument("   ", ONE), OFFERS_CANCEL);
  assert.deepEqual(completeArgument("\t ", TWO), [{ value: "first", label: "first" }]);
});

test("what is typed matches a slot from its start, whatever the case", () => {
  for (const typed of ["c", "ca", "CAN", "CaN"]) assert.deepEqual(completeArgument(typed, ONE), OFFERS_CANCEL, typed);
  assert.deepEqual(completeArgument("first se", TWO), [{ value: "first second", label: "second" }]);
});

test("a slot without a description offers none", () => {
  assert.deepEqual(completeArgument("", [{ value: "cancel" }]), [{ value: "cancel", label: "cancel" }]);
});

test("a slot that cannot be typed is not offered", () => {
  const slots: readonly ArgumentSlot[] = [{ value: "  " }, { value: "cancel" }];
  assert.deepEqual(completeArgument("", slots), [{ value: "cancel", label: "cancel" }]);
});

test("the typed argument is replaced whole: the value keeps the committed slots, the label does not", () => {
  assert.deepEqual(completeArgument("first ", TWO), [{ value: "first second", label: "second" }]);
  // Several spaces between the slots are one: the value is what the command reads.
  assert.deepEqual(completeArgument("first   second", TWO), [{ value: "first second", label: "second" }]);
});

test("a slot typed in full is still offered; a space after it offers nothing", () => {
  assert.deepEqual(completeArgument("cancel", ONE), OFFERS_CANCEL);
  assert.equal(completeArgument("cancel ", ONE), null);
  assert.equal(completeArgument("cancel  ", ONE), null);
});

test("nothing that matches offers nothing, never an empty list", () => {
  assert.equal(completeArgument("zzz", ONE), null);
  assert.equal(completeArgument("first zzz", TWO), null);
  assert.equal(completeArgument("first second third", TWO), null);
});
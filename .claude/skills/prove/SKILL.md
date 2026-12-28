---
name: prove
description: Show that a change works in the real app, with screenshots, using this repo's feature map. Use before opening or updating a pull request that a user could notice, and when asked whether something really works.
---

# Prove it

A proof is a repeatable run where the real app does what a user would do, and leaves evidence someone else can look at. Unit tests don't count, and neither does reading the code.

1. **Find the feature** in `docs/factory/features/`. The README there says how to run a proof here.
2. **Update the map before the code is done.** New behaviour gets a new row and a proof. Changed behaviour changes its proof. Something you can't prove gets `Not proven: ` and the reason, never silence.
3. **Write the proof the way a user would do it.** Click what they click, and find things by the words on the screen. Work out the expected values by hand and write how in the test. Capture the state after the action, not only the last page.
4. **See it fail** without your change, for the reason you expect. If only CI can run it, push a commit that undoes the change, wait for that run to finish, then push one that puts it back.
5. **Run it, then open every screenshot and look.** Cut-off text, an empty panel or a wrong label passes most checks. If you can't open them, say that nobody has looked yet.
6. **Say what you saw** in the pull request: the feature IDs, the numbers, where the evidence is, and what stays unproven.

A proof that fails is information. Find out why. Never retry it into a pass, stretch a timeout to hide it, or change an expected value to match what the app printed.

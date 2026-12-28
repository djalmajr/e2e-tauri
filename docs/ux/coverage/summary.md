# What the tests use in 0.10.0

Written by `node tools/coverage-summary.mjs` on 2026-12-28. [How to read it](https://github.com/djalmajr/e2e-tauri/blob/main/docs/ux/coverage/README.md).

Measured on Linux: code that runs only on another system is listed as never run, also when CI tests it there.

```text
measured coverage: app 5e663c6f573b

ways to open the app:
  source   last measured     used          outcomes      only: used  only: outcomes
  example  2026-12-28 13:48  3/3 100%      3/6 50.0%     3           3
  explore  2026-12-27 23:47  not measured  not measured  -           -
  sum                        3/3 100%      3/6 50.0%
  explore: expired: all of it is of another content of the files

actions of a test:
  source   last measured     used          outcomes      only: used  only: outcomes
  example  2026-12-28 13:48  17/17 100%    21/34 61.7%   17          21
  explore  2026-12-27 23:47  not measured  not measured  -           -
  sum                        17/17 100%    21/34 61.7%
  explore: expired: all of it is of another content of the files

tauri fixture:
  source   last measured     used          outcomes      only: used  only: outcomes
  example  2026-12-28 13:48  5/5 100%      8/10 80.0%    5           8
  explore  2026-12-27 23:47  not measured  not measured  -           -
  sum                        5/5 100%      8/10 80.0%
  explore: expired: all of it is of another content of the files

engine (Node):
  source  last measured     functions  lines            branches  only: functions  only: lines  only: branches
  unit    2026-12-28 13:55  -          2323/2478 93.7%  -         0                2323         0
  sum                       -          2323/2478 93.7%  -

scripts in the page:
  not measured: almost all of it is text that runs inside the page of the app, where the coverage of Bun does not reach; see the actions of a test

declared as not measured, and in no total:
  scripts in the page: src/frame-box.ts, src/perform.ts, src/reach.ts, src/reader.ts (almost all of it is text that runs inside the page of the app, where the coverage of Bun does not reach; see the actions of a test)
  actions of a test: hover at a point, keyboard press, secondaryTap at a point (no locator or screen method calls them: the CLI sends the hover and the key only in the steps of a model, and never the secondary tap; the unit tests cover them)

sources without a run here:
  explore (optional): last measured 2026-12-27 23:47, from its record in Git

cannot know whether what ran was built from the present source: example, explore (see "built" in the configuration)

expired (explore), left out because the files changed:
  action doubleTap at a point
  action doubleTap
  action fill
  action focus
  action hover
  action keyboard type
  action press
  action screenshot
  action scrollIntoView
  action secondaryTap
  action selectOption
  action session reset
  action session restart
  action swipe
  action tap at a point
  action tap
  fixture emit
  fixture evalJs
  fixture invoke
  fixture press
  fixture resize
  opening app
  opening attach
  opening launch

by journey, every source together:
  journey             ways to open the app used  ways to open the app outcomes  actions of a test used  actions of a test outcomes  tauri fixture used  tauri fixture outcomes  engine (Node) functions  engine (Node) lines  engine (Node) branches
  prepare-project     -                          -                              -                       -                           -                   -                       -                        248/260 95.3%        -
  run-tests           3/3 100%                   3/6 50.0%                      -                       -                           -                   -                       -                        2320/2475 93.7%      -
  understand-failure  3/3 100%                   3/6 50.0%                      -                       -                           -                   -                       -                        2323/2478 93.7%      -
  write-test          -                          -                              17/17 100%              21/34 61.7%                 5/5 100%            8/10 80.0%              -                        1253/1327 94.4%      -

explorations recorded:
  prepare-project: expired: explored 2026-12-27 23:47, and changed since: package.json
  run-tests: expired: explored 2026-12-27 23:44, and changed since: src/index.ts
  understand-failure: expired: explored 2026-12-27 23:45, and changed since: src/index.ts
  write-test: expired: explored 2026-12-27 23:44, and changed since: src/index.ts

never used (18):
  opening app: never ended with refused
  opening attach: never ended with refused
  opening launch: never ended with refused
  action clear: never ended with refused
  action doubleTap: never ended with refused
  action doubleTap at a point: never ended with refused
  action focus: never ended with refused
  action hover: never ended with refused
  action keyboard type: never ended with refused
  action screenshot: never ended with refused
  action scrollIntoView: never ended with refused
  action secondaryTap: never ended with refused
  action session reset: never ended with refused
  action session restart: never ended with refused
  action swipe: never ended with refused
  action tap at a point: never ended with refused
  fixture emit: never ended with refused
  fixture resize: never ended with refused

functions that never ran, where the data names them (0):

lines that never ran, in files whose data names no function (155):
  src/bridge.ts: 183-184,205,224-226,229-233,247-249,297-300,357-359,402
  src/index.ts: 273,432,435,514-518,604-607,609-616,618-621,623,799-805,817,829,833,861,968-973,1069-1073,1082-1085,1126
  src/lifecycle.ts: 124-125,147,235-238,315-316,354-355
  src/managed-app.ts: 175,361-362,439,463,465-466
  src/options.ts: 278-281,327-330,334-337
  src/process-group.ts: 89-90,112,159,286-287,301,312-316,323,333-354,357-358
  src/teardown.ts: 66-72,216-219,221-222,224

explorations to do (4):
  prepare-project (expired)
  run-tests (expired)
  understand-failure (expired)
  write-test (expired)
```

# What the tests use in 0.9.0

Written by `node tools/coverage-summary.mjs` on 2026-12-27. [How to read it](https://github.com/djalmajr/e2e-tauri/blob/main/docs/ux/coverage/README.md).

Measured on Linux: code that runs only on another system is listed as never run, also when CI tests it there.

```text
measured coverage: app 154212699795

ways to open the app:
  source   last measured     used          outcomes      only: used  only: outcomes
  example  2026-12-27 19:51  3/3 100%      3/6 50.0%     3           3
  explore  never             not measured  not measured  -           -
  sum                        3/3 100%      3/6 50.0%
  explore: optional, and absent here

actions of a test:
  source   last measured     used          outcomes      only: used  only: outcomes
  example  2026-12-27 19:51  16/16 100%    19/32 59.3%   16          19
  explore  never             not measured  not measured  -           -
  sum                        16/16 100%    19/32 59.3%
  explore: optional, and absent here

tauri fixture:
  source   last measured     used          outcomes      only: used  only: outcomes
  example  2026-12-27 19:51  5/5 100%      8/10 80.0%    5           8
  explore  never             not measured  not measured  -           -
  sum                        5/5 100%      8/10 80.0%
  explore: optional, and absent here

engine (Node):
  source  last measured     functions  lines            branches  only: functions  only: lines  only: branches
  unit    2026-12-27 19:42  -          2242/2399 93.4%  -         0                2242         0
  sum                       -          2242/2399 93.4%  -

scripts in the page:
  not measured: almost all of it is text that runs inside the page of the app, where the coverage of Bun does not reach; see the actions of a test

declared as not measured, and in no total:
  scripts in the page: src/frame-box.ts, src/perform.ts, src/reach.ts, src/reader.ts (almost all of it is text that runs inside the page of the app, where the coverage of Bun does not reach; see the actions of a test)
  actions of a test: hover at a point, keyboard press, secondaryTap at a point (no locator or screen method calls them: the CLI sends the hover and the key only in the steps of a model, and never the secondary tap; the unit tests cover them)

sources without a run here:
  explore (optional): never measured; run --only explore --journey <id> -- <command of the exploration>

cannot know whether what ran was built from the present source: example (see "built" in the configuration)

by journey, every source together:
  journey             ways to open the app used  ways to open the app outcomes  actions of a test used  actions of a test outcomes  tauri fixture used  tauri fixture outcomes  engine (Node) functions  engine (Node) lines  engine (Node) branches
  prepare-project     -                          -                              -                       -                           -                   -                       -                        232/252 92.0%        -
  run-tests           3/3 100%                   3/6 50.0%                      -                       -                           -                   -                       -                        2239/2396 93.4%      -
  understand-failure  3/3 100%                   3/6 50.0%                      -                       -                           -                   -                       -                        2242/2399 93.4%      -
  write-test          -                          -                              16/16 100%              19/32 59.3%                 5/5 100%            8/10 80.0%              -                        1227/1302 94.2%      -

explorations recorded:
  prepare-project: never explored
  run-tests: never explored
  understand-failure: never explored
  write-test: never explored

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

lines that never ran, in files whose data names no function (157):
  src/bridge.ts: 180-181,202,221-223,226-230,244-246,294-297,354-356,399
  src/index.ts: 265,423,426,505-509,595-598,600-607,609-612,614,781-787,799,811,815,847,947,953-958,1053-1057,1066-1069,1110
  src/lifecycle.ts: 124-125,235-238,315-316,354-355
  src/managed-app.ts: 321-322,394,413,415-416
  src/options.ts: 276-279,321-324,328-331,335-338,342-345
  src/process-group.ts: 89-90,112,159,286-287,301,323,333-354,357-358
  src/teardown.ts: 66-72,197-200,202-203,205

explorations to do (4):
  prepare-project (never)
  run-tests (never)
  understand-failure (never)
  write-test (never)
```

---
id: write-test
name: Write a test that acts like a person
goal: read what the app shows and act on it, or call its Rust side
start: a project where `e2e run` passes
result: the test passes, and the effect is seen in the app
entry: a file in tests/
files: [src/index.ts, src/perform.ts, src/reader.ts, src/frame-box.ts, src/connect.ts, src/webdriver.ts, src/screenshot.ts, src/bridge.ts]
surfaces:
  - action:tap
  - action:doubleTap
  - action:secondaryTap
  - action:fill
  - action:clear
  - action:press
  - action:focus
  - action:hover
  - action:scrollIntoView
  - action:swipe
  - action:tap at a point
  - action:doubleTap at a point
  - action:secondaryTap at a point
  - action:hover at a point
  - action:keyboard type
  - action:keyboard press
  - action:session restart
  - action:session reset
  - action:screenshot
  - fixture:evalJs
  - fixture:invoke
  - fixture:emit
  - fixture:press
  - fixture:resize
---

## Steps (each step is a CALL in the test + what is seen)

1. Find an element by its role, name or text → the one that a person sees.
2. Tap, type, press keys, scroll and hover → the app reacts as to a person.
3. Tap a point of the page, or send a key to the focus → what is there gets it.
4. Call a command, send an event or resize the window with the `tauri` fixture → the app answers.
5. Take a screenshot → a picture of the page in the results, with no password in it.
6. Restart the page or clear its state → it opens at its first address.
7. Act on what cannot be touched, or send a key that has no faithful equivalent → the test fails with `ACTION_FAILED` or `UNSUPPORTED_CAPABILITY`.

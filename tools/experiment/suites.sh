# Experiment (issue 48): the example over each transport, on the binary that is
# already built. WebDriver, bridge, bridge, WebDriver: neither is always first.
cd "$(dirname "$0")/../.." || exit 9
export E2E_TAURI_MODE=launch E2E_TAURI_WEBDRIVER_REPORT="$PWD/examples/minimal/.tmp/webdriver.txt"
failed=0
for transport in webdriver bridge bridge webdriver; do
  rm -rf examples/minimal/.tmp/e2e-tauri "$E2E_TAURI_WEBDRIVER_REPORT"
  E2E_TAURI_TRANSPORT=$transport bun run test:example
  code=$?
  echo "SUITE over $transport: exit $code"
  if [ $code != 0 ]; then
    failed=1
    tail -n 60 examples/minimal/.tmp/e2e-tauri/*/run.log
  fi
  if [ $transport = webdriver ]; then
    cat "$E2E_TAURI_WEBDRIVER_REPORT"
    # Only the macOS side of the plugin loses answers, and says so in its log.
    if [ "$(uname)" = Darwin ] && grep -q "WebDriver server listening" examples/minimal/.tmp/e2e-tauri/*/run.log; then
      echo "WebKit lost $(cat examples/minimal/.tmp/e2e-tauri/*/run.log | grep -c 'completion reclaimed') answers"
    fi
  fi
done
exit $failed

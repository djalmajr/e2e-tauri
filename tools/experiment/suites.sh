# Experiment (issue 48): the example over each transport, on the binary that is
# already built. WebDriver, bridge, bridge, WebDriver: neither is always first.
cd "$(dirname "$0")/../.." || exit 9
export E2E_TAURI_MODE=launch E2E_TAURI_WEBDRIVER_REPORT="$PWD/examples/minimal/.tmp/webdriver.txt"
failed=0
for transport in webdriver bridge bridge webdriver; do
  rm -rf examples/minimal/.tmp/e2e-tauri
  E2E_TAURI_TRANSPORT=$transport bun run test:example || failed=1
  if [ "$transport" = webdriver ]; then
    echo "the plugin lost an answer $(cat examples/minimal/.tmp/e2e-tauri/*/run.log | grep -c 'completion reclaimed') times"
    tail -n 1 "$E2E_TAURI_WEBDRIVER_REPORT"
  fi
done
exit $failed

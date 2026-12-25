import { BridgeError, TauriBridgeClient } from "./bridge.ts";
import { WebDriverClient, type PageClient } from "./webdriver.ts";

/**
 * Connects to whichever plugin listens on the port, WebDriver first. Neither
 * server takes the first question of the other for its own.
 */
export async function connectPage(
  host: string,
  port: number,
  timeoutMs: number,
  windowLabel: string,
): Promise<PageClient> {
  let refusal: string;
  try {
    return await WebDriverClient.connect(host, port, timeoutMs, windowLabel);
  } catch (err) {
    refusal = (err as Error).message;
  }
  try {
    return await TauriBridgeClient.connect(host, port, timeoutMs, windowLabel);
  } catch (err) {
    throw new BridgeError(`WebDriver: ${refusal}; bridge: ${(err as Error).message}`);
  }
}

/** Whether a WebDriver server answers there, within `timeoutMs`. */
export async function answersWebDriver(
  host: string,
  port: number,
  timeoutMs: number,
): Promise<boolean> {
  try {
    (await WebDriverClient.connect(host, port, timeoutMs)).close();
    return true;
  } catch {
    return false;
  }
}

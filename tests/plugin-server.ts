import { type AddressInfo, createServer, type Socket } from "node:net";

/** What a request of the page gives back, or that no answer comes. */
export type PluginAnswer = { status: number; body: unknown } | "drop" | "silence";
export interface PluginRequest {
  script: string;
  timeout_ms: number;
  [key: string]: unknown;
}

/**
 * The part that hears a request over a socket and sends the answer, and
 * nothing else. What the page does with a script is the caller's.
 */
export class PluginServer {
  readonly #evaluate: (request: PluginRequest) => Promise<PluginAnswer> | PluginAnswer;
  readonly #server = createServer((socket) => this.#hear(socket));

  constructor(evaluate: (request: PluginRequest) => Promise<PluginAnswer> | PluginAnswer) {
    this.#evaluate = evaluate;
  }

  async listen(): Promise<number> {
    await new Promise<void>((resolve) => this.#server.listen(0, "127.0.0.1", resolve));
    return (this.#server.address() as AddressInfo).port;
  }

  close(): void {
    this.#server.close();
  }

  #hear(socket: Socket): void {
    let text = "";
    socket.on("error", () => {});
    socket.on("data", async (part) => {
      text += part;
      const [head, body] = text.split("\r\n\r\n");
      if (body === undefined || body.length < Number(/content-length: (\d+)/i.exec(head!)?.[1] ?? 0)) return;
      const path = head!.split(" ")[1] ?? "";
      if (path === "/status") {
        const json = JSON.stringify({ value: { ready: true } });
        return void socket.end(`HTTP/1.1 200 OK\r\ncontent-length: ${json.length}\r\nconnection: close\r\n\r\n${json}`);
      }
      if (path === "/session") {
        const json = JSON.stringify({ value: { sessionId: "s1" } });
        return void socket.end(`HTTP/1.1 200 OK\r\ncontent-length: ${json.length}\r\nconnection: close\r\n\r\n${json}`);
      }
      if (path.startsWith("/session/")) {
        const json = JSON.stringify({ value: null });
        return void socket.end(`HTTP/1.1 200 OK\r\ncontent-length: ${json.length}\r\nconnection: close\r\n\r\n${json}`);
      }
      const answer = await this.#evaluate(JSON.parse(body));
      if (answer === "silence") return;
      if (answer === "drop") return void socket.destroy();
      const json = JSON.stringify(answer.body);
      socket.end(`HTTP/1.1 ${answer.status} -\r\ncontent-length: ${json.length}\r\nconnection: close\r\n\r\n${json}`);
    });
  }
}

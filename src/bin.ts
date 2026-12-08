#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { main } from "./cli.js";
import { createServer } from "./mcp.js";

process.exitCode = await main(process.argv.slice(2), {
  stdout: (s) => process.stdout.write(`${s}\n`),
  stderr: (s) => process.stderr.write(`${s}\n`),
  env: process.env,
  cwd: process.cwd(),
  isTTY: Boolean(process.stdout.isTTY),
  stdin: async () => {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  },
  serve: async (deps) => {
    const server = createServer(deps);
    const transport = new StdioServerTransport();
    // Resolves when the client disconnects.
    const closed = new Promise<void>((resolve) => {
      transport.onclose = () => resolve();
      process.stdin.on("end", () => resolve());
    });
    await server.connect(transport);
    await closed;
  },
});

#!/usr/bin/env node
import { sanitizeSecret } from './client.js';
import { createMcpServer, SERVER_NAME, SERVER_VERSION } from './server.js';

function printHelp(): void {
  const help = [
    `${SERVER_NAME} v${SERVER_VERSION}`,
    '',
    'Official Model Context Protocol (MCP) stdio server for LLMFork (https://llmfork.com).',
    '',
    'Usage:',
    '  llmfork-mcp [--help] [--version]',
    '',
    'Environment variables:',
    '  LLMFORK_API_KEY   Optional virtual API key (sk-lfrk-v1-...) for $0.00 llmfork_ping probes',
    '  LLMFORK_SITE_URL  Storefront base URL (default: https://llmfork.com)',
    '  LLMFORK_API_URL   Gateway base URL (default: https://api.llmfork.com)',
    '',
    'Tools: llmfork_list_models, llmfork_estimate_savings, llmfork_compare_models, llmfork_ping, llmfork_gateway_status',
    'Resources: llmfork://llms.txt, llmfork://models.json',
    '',
  ].join('\n');
  process.stdout.write(help);
}

function main(): void {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    printHelp();
    process.exit(0);
  }
  if (args.includes('--version') || args.includes('-v')) {
    process.stdout.write(`${SERVER_VERSION}\n`);
    process.exit(0);
  }

  const apiKey = process.env['LLMFORK_API_KEY'];
  const siteUrl = process.env['LLMFORK_SITE_URL'];
  const apiUrl = process.env['LLMFORK_API_URL'];

  process.on('uncaughtException', (err: Error) => {
    process.stderr.write(`${SERVER_NAME} uncaught error: ${sanitizeSecret(err.message, apiKey)}\n`);
    process.exit(1);
  });

  process.on('unhandledRejection', (reason: unknown) => {
    const rawMsg = reason instanceof Error ? reason.message : String(reason);
    process.stderr.write(
      `${SERVER_NAME} unhandled rejection: ${sanitizeSecret(rawMsg, apiKey)}\n`,
    );
    process.exit(1);
  });

  const server = createMcpServer({
    clientConfig: {
      siteUrl,
      apiUrl,
      apiKey,
    },
  });

  server.startStdio(process.stdin, process.stdout);
}

main();

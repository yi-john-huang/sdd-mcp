#!/usr/bin/env node

import 'reflect-metadata';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Container } from 'inversify';
import { createContainer } from './infrastructure/di/container.js';
import { TYPES } from './infrastructure/di/types.js';
import type { LoggerPort } from './domain/ports.js';
import { MCPServer } from './infrastructure/mcp/MCPServer.js';

export interface SDDMCPRuntime {
  container: Container;
  logger: LoggerPort;
  mcpServer: MCPServer;
  initialize(): Promise<void>;
  close(): Promise<void>;
}

export async function createMCPServer(): Promise<SDDMCPRuntime> {
  const container = createContainer();
  const logger = container.get<LoggerPort>(TYPES.LoggerPort);
  const mcpServer = container.get<MCPServer>(TYPES.MCPServer);

  return {
    container,
    logger,
    mcpServer,
    async initialize() {},
    async close() {
      await mcpServer.stop();
    },
  };
}

export async function startMCPServer(): Promise<SDDMCPRuntime> {
  const runtime = await createMCPServer();
  await runtime.mcpServer.start();
  return runtime;
}

export function isDirectExecution(
  argv1: string | undefined = process.argv[1],
  moduleUrl: string = import.meta.url,
): boolean {
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  startMCPServer().catch((error: unknown) => {
    process.stderr.write(`Failed to start MCP server: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}

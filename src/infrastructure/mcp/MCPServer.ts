import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { injectable, inject } from 'inversify';
import { v4 as uuidv4 } from 'uuid';
import { LoggerPort } from '../../domain/ports.js';
import { TYPES } from '../di/types.js';
import { CapabilityNegotiator } from './CapabilityNegotiator.js';
import { ToolRegistry } from './ToolRegistry.js';
import { SDDToolAdapter } from '../../adapters/cli/SDDToolAdapter.js';
import { serializeToolError } from '../../application/services/WorkflowErrors.js';
import { PACKAGE_VERSION } from '../../shared/version.js';

interface MCPServerConfig {
  [x: string]: unknown;
  name: string;
  version: string;
  description: string;
}

@injectable()
export class MCPServer {
  private readonly server: Server;
  private readonly logger: LoggerPort;
  private readonly sessionId: string;
  private readonly capabilityNegotiator: CapabilityNegotiator;
  private readonly toolRegistry: ToolRegistry;
  private readonly sddToolAdapter: SDDToolAdapter;

  constructor(
    @inject(TYPES.LoggerPort) logger: LoggerPort,
    @inject(TYPES.CapabilityNegotiator) capabilityNegotiator: CapabilityNegotiator,
    @inject(TYPES.ToolRegistry) toolRegistry: ToolRegistry,
    @inject(TYPES.SDDToolAdapter) sddToolAdapter: SDDToolAdapter
  ) {
    this.logger = logger;
    this.sessionId = uuidv4();
    this.capabilityNegotiator = capabilityNegotiator;
    this.toolRegistry = toolRegistry;
    this.sddToolAdapter = sddToolAdapter;
    
    const config: MCPServerConfig = {
      name: 'sdd-mcp-server',
      version: PACKAGE_VERSION,
      description: 'MCP server for spec-driven development workflows'
    };

    // Negotiate capabilities
    const negotiated = this.capabilityNegotiator.negotiate();

    this.server = new Server(config, {
      capabilities: negotiated.server
    });

    this.setupRequestHandlers();
  }

  async start(): Promise<void> {
    try {
      this.logger.info('Starting MCP server', { 
        sessionId: this.sessionId
      });

      // Initialize tool registry with SDD tools
      await this.toolRegistry.initialize(this.sddToolAdapter);

      const transport = new StdioServerTransport();
      await this.server.connect(transport);

      this.logger.info('MCP server started successfully', { 
        sessionId: this.sessionId,
        registeredTools: this.toolRegistry.getToolStats().totalTools
      });
    } catch (error) {
      this.logger.error('Failed to start MCP server', error as Error, { 
        sessionId: this.sessionId 
      });
      throw error;
    }
  }

  async stop(): Promise<void> {
    try {
      this.logger.info('Stopping MCP server', { sessionId: this.sessionId });
      await this.server.close();
      this.logger.info('MCP server stopped successfully', { sessionId: this.sessionId });
    } catch (error) {
      this.logger.error('Error stopping MCP server', error as Error, { 
        sessionId: this.sessionId 
      });
      throw error;
    }
  }

  registerTool(tool: Tool, handler: (args: Record<string, unknown>) => Promise<unknown>): void {
    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const correlationId = uuidv4();
      
      if (request.params.name !== tool.name) {
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ code: 'UnknownTool', message: `Tool ${request.params.name} is not registered here.` }) }],
          isError: true as const
        };
      }

      this.logger.info('Executing tool', {
        sessionId: this.sessionId,
        correlationId,
        toolName: tool.name,
        arguments: request.params.arguments
      });

      try {
        const result = await handler(request.params.arguments ?? {});
        
        this.logger.info('Tool executed successfully', {
          sessionId: this.sessionId,
          correlationId,
          toolName: tool.name
        });

        return {
          content: [
            {
              type: 'text',
              text: typeof result === 'string' ? result : JSON.stringify(result)
            }
          ]
        };
      } catch (error) {
        this.logger.error('Tool execution failed', error as Error, {
          sessionId: this.sessionId,
          correlationId,
          toolName: tool.name
        });

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(serializeToolError(error))
            }
          ],
          isError: true
        };
      }
    });
  }

  private setupRequestHandlers(): void {
    // Tool handlers
    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      const correlationId = uuidv4();
      
      this.logger.debug('Listing available tools', {
        sessionId: this.sessionId,
        correlationId
      });

      return {
        tools: this.toolRegistry.listTools()
      };
    });

    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const correlationId = uuidv4();
      const { name, arguments: args } = request.params;

      const result = await this.toolRegistry.executeTool({
        sessionId: this.sessionId,
        toolName: name,
        arguments: args ?? {},
        correlationId
      });

      if (result.success) {
        return {
          content: [
            {
              type: 'text',
              text: typeof result.data === 'string' ? result.data : JSON.stringify(result.data)
            }
          ]
        };
      }
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(result.error)
          }
        ],
        isError: true
      };
    });
  }

  getSessionId(): string {
    return this.sessionId;
  }
}
// Dependency injection container using Inversify

import "reflect-metadata";
import { Container } from "inversify";
import { TYPES } from "./types.js";

// Domain ports
import type {
  FileSystemPort,
  LoggerPort,
  ValidationPort,
  JevHttpPort,
  GitPort,
  Clock,
} from "../../domain/ports.js";

// Infrastructure adapters
import { NodeFileSystemAdapter } from "../adapters/NodeFileSystemAdapter.js";
import { ConsoleLoggerAdapter } from "../adapters/ConsoleLoggerAdapter.js";
import { AjvValidationAdapter } from "../adapters/AjvValidationAdapter.js";
import { FetchJevHttpAdapter } from "../adapters/FetchJevHttpAdapter.js";
import { NodeGitAdapter } from "../adapters/NodeGitAdapter.js";
import { SystemClockAdapter } from "../adapters/SystemClockAdapter.js";

// MCP components
import { MCPServer } from "../mcp/MCPServer.js";
import { CapabilityNegotiator } from "../mcp/CapabilityNegotiator.js";
import { ToolRegistry } from "../mcp/ToolRegistry.js";

// Component managers
import { AgentManager } from "../../agents/AgentManager.js";
import * as path from "path";
import { fileURLToPath } from "url";

// Application services
import { WorkflowEngineService } from "../../application/services/WorkflowEngineService.js";
import { JevAdvisoryService } from "../../application/services/JevAdvisoryService.js";
import { bindEvidence } from "./evidence-bindings.js";
import { WorkflowValidationService } from "../../application/services/WorkflowValidationService.js";
import { CodebaseAnalysisService } from "../../application/services/CodebaseAnalysisService.js";
import { SteeringDocumentService } from "../../application/services/SteeringDocumentService.js";
import { ContextCompactionService } from "../../application/services/ContextCompactionService.js";
import { GateService } from "../../application/services/GateService.js";
import { ReviewRoundService } from "../../application/services/ReviewRoundService.js";
import { RequirementsClarificationService } from "../../application/services/RequirementsClarificationService.js";
import { SteeringContextLoader } from "../../application/services/SteeringContextLoader.js";
import { DescriptionAnalyzer } from "../../application/services/DescriptionAnalyzer.js";
import { QuestionGenerator } from "../../application/services/QuestionGenerator.js";
import { AnswerValidator } from "../../application/services/AnswerValidator.js";
import { DescriptionEnricher } from "../../application/services/DescriptionEnricher.js";
import { SDDToolAdapter } from "../../adapters/cli/SDDToolAdapter.js";

export function createContainer(): Container {
  const container = new Container();

  // Bind domain ports to infrastructure adapters
  container
    .bind<FileSystemPort>(TYPES.FileSystemPort)
    .to(NodeFileSystemAdapter);
  container.bind<LoggerPort>(TYPES.LoggerPort).to(ConsoleLoggerAdapter);
  container.bind<ValidationPort>(TYPES.ValidationPort).to(AjvValidationAdapter);

  // JEV advisory checks: HTTPS and git are ports so tests can replace them.
  container.bind<JevHttpPort>(TYPES.JevHttpPort).to(FetchJevHttpAdapter);
  container.bind<GitPort>(TYPES.GitPort).to(NodeGitAdapter);
  // The server reads the clock offset one time, here at its start.
  container
    .bind<Clock>(TYPES.Clock)
    .toConstantValue(SystemClockAdapter.fromEnvironment(process.env, (line) => console.error(line)));
  // Verified execution evidence: the process port, the runner, and the environment JEV shares.
  bindEvidence(container, process.env);

  // Bind component managers
  // Calculate paths relative to package root
  const currentFileUrl = import.meta.url;
  const currentFilePath = fileURLToPath(currentFileUrl);
  const packageRoot = path.resolve(path.dirname(currentFilePath), "..", "..", "..");

  container.bind<AgentManager>(TYPES.AgentManager).toDynamicValue(() => {
    return new AgentManager(path.join(packageRoot, "agents"));
  }).inSingletonScope();

  // Bind MCP components
  container.bind<MCPServer>(TYPES.MCPServer).to(MCPServer);
  container
    .bind<CapabilityNegotiator>(TYPES.CapabilityNegotiator)
    .to(CapabilityNegotiator);
  container.bind<ToolRegistry>(TYPES.ToolRegistry).to(ToolRegistry);

  // Bind application services
  container
    .bind<WorkflowEngineService>(TYPES.WorkflowEngineService)
    .to(WorkflowEngineService);
  container.bind<ReviewRoundService>(ReviewRoundService).toSelf();
  container.bind<GateService>(GateService).toSelf();
  container
    .bind<JevAdvisoryService>(TYPES.JevAdvisoryService)
    .to(JevAdvisoryService);
  container
    .bind<WorkflowValidationService>(TYPES.WorkflowValidationService)
    .to(WorkflowValidationService);
  container
    .bind<CodebaseAnalysisService>(TYPES.CodebaseAnalysisService)
    .to(CodebaseAnalysisService);
  container
    .bind<SteeringDocumentService>(TYPES.SteeringDocumentService)
    .to(SteeringDocumentService);
  container
    .bind<ContextCompactionService>(TYPES.ContextCompactionService)
    .to(ContextCompactionService);
  container
    .bind<RequirementsClarificationService>(
      TYPES.RequirementsClarificationService,
    )
    .to(RequirementsClarificationService);
  container
    .bind<SteeringContextLoader>(TYPES.SteeringContextLoader)
    .to(SteeringContextLoader);
  container
    .bind<DescriptionAnalyzer>(TYPES.DescriptionAnalyzer)
    .to(DescriptionAnalyzer);
  container
    .bind<QuestionGenerator>(TYPES.QuestionGenerator)
    .to(QuestionGenerator);
  container.bind<AnswerValidator>(TYPES.AnswerValidator).to(AnswerValidator);
  container
    .bind<DescriptionEnricher>(TYPES.DescriptionEnricher)
    .to(DescriptionEnricher);

  // Bind adapters
  container.bind<SDDToolAdapter>(TYPES.SDDToolAdapter).to(SDDToolAdapter);

  return container;
}

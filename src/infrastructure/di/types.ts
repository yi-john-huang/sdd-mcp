// Dependency injection type identifiers

export const TYPES = {
  // Domain ports
  FileSystemPort: Symbol.for("FileSystemPort"),
  LoggerPort: Symbol.for("LoggerPort"),
  ValidationPort: Symbol.for("ValidationPort"),
  JevHttpPort: Symbol.for("JevHttpPort"),
  GitPort: Symbol.for("GitPort"),
  Clock: Symbol.for("Clock"),
  /** Kept only so wiring tests can assert the old binding is gone. */
  JevEnvironment: Symbol.for("JevEnvironment"),
  ProcessPort: Symbol.for("ProcessPort"),
  ProcessEnvironment: Symbol.for("ProcessEnvironment"),
  EvidenceRunner: Symbol.for("EvidenceRunner"),

  // Application services
  WorkflowEngineService: Symbol.for("WorkflowEngineService"),
  JevAdvisoryService: Symbol.for("JevAdvisoryService"),
  WorkflowValidationService: Symbol.for("WorkflowValidationService"),
  CodebaseAnalysisService: Symbol.for("CodebaseAnalysisService"),
  SteeringDocumentService: Symbol.for("SteeringDocumentService"),
  ContextCompactionService: Symbol.for("ContextCompactionService"),
  RequirementsClarificationService: Symbol.for(
    "RequirementsClarificationService",
  ),
  SteeringContextLoader: Symbol.for("SteeringContextLoader"),
  DescriptionAnalyzer: Symbol.for("DescriptionAnalyzer"),
  QuestionGenerator: Symbol.for("QuestionGenerator"),
  AnswerValidator: Symbol.for("AnswerValidator"),
  DescriptionEnricher: Symbol.for("DescriptionEnricher"),

  // MCP components
  MCPServer: Symbol.for("MCPServer"),
  CapabilityNegotiator: Symbol.for("CapabilityNegotiator"),
  ToolRegistry: Symbol.for("ToolRegistry"),
  SDDToolAdapter: Symbol.for("SDDToolAdapter"),

  // Component managers
  AgentManager: Symbol.for("AgentManager"),
} as const;

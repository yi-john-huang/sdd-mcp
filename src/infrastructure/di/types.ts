// Dependency injection type identifiers

export const TYPES = {
  // Domain ports
  FileSystemPort: Symbol.for("FileSystemPort"),
  TemplateEngine: Symbol.for("TemplateEngine"),
  LoggerPort: Symbol.for("LoggerPort"),
  ValidationPort: Symbol.for("ValidationPort"),
  QualityAnalyzer: Symbol.for("QualityAnalyzer"),
  TemplateRendererPort: Symbol.for("TemplateRendererPort"),
  TemplateManagerPort: Symbol.for("TemplateManagerPort"),
  FileGeneratorPort: Symbol.for("FileGeneratorPort"),
  CodeQualityAnalyzerPort: Symbol.for("CodeQualityAnalyzerPort"),
  JevHttpPort: Symbol.for("JevHttpPort"),
  GitPort: Symbol.for("GitPort"),
  /** Kept only so wiring tests can assert the old binding is gone. */
  JevEnvironment: Symbol.for("JevEnvironment"),
  ProcessPort: Symbol.for("ProcessPort"),
  ProcessEnvironment: Symbol.for("ProcessEnvironment"),
  EvidenceRunner: Symbol.for("EvidenceRunner"),

  // Application services
  TemplateService: Symbol.for("TemplateService"),
  QualityService: Symbol.for("QualityService"),
  QualityGateService: Symbol.for("QualityGateService"),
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
  RulesManager: Symbol.for("RulesManager"),
  ContextManager: Symbol.for("ContextManager"),
  AgentManager: Symbol.for("AgentManager"),
  HookLoader: Symbol.for("HookLoader"),
} as const;

# Basis for /research

Researched 2026-12-07. "Read" means the full text was read. "Abstract/snippet" means only that part was. Snippet-level items shaped the rules but are weaker evidence.

## Orchestration
- Anthropic, "How we built our multi-agent research system" (read). Covers:
  - plan to memory first;
  - effort-scaling tiers (1 / 2-4 / 10+ agents);
  - four-part briefs;
  - 3-5 parallel subagents, each with 3 or more parallel tool calls;
  - broad-then-narrow queries;
  - artifacts instead of the telephone game;
  - a separate CitationAgent;
  - about 15x token cost;
  - an Opus lead with Sonnet workers beat single-agent Opus by 90.2%;
  - failure modes;
  - a 20-query LLM-judge eval.

  https://www.anthropic.com/engineering/multi-agent-research-system
- Anthropic, "Effective context engineering for AI agents" (read): condensed returns, notes files, just-in-time retrieval, compaction. https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents
- LangChain, open_deep_research (read):
  - scope first, then a single research brief;
  - one sub-topic per isolated agent;
  - research in parallel, write once (parallel section writers gave disjointed reports).

  https://www.langchain.com/blog/open-deep-research
- STORM and Co-STORM (abstracts): perspective-guided question asking; +25% organisation and +10% coverage over a RAG baseline. https://arxiv.org/abs/2402.14207 and https://arxiv.org/abs/2408.15232
- Gemini Deep Research (product pages): a plan the user can edit, iterative gap finding, and shared task state for recovery. https://gemini.google/overview/deep-research/
- GPT-Researcher (docs): a planner plus one executor per sub-query. https://docs.gptr.dev/docs/gpt-researcher/getting-started/introduction
- LiveResearchBench (abstract): multi-agent systems lead on average; most systems are "deep searchers" rather than researchers; citation accuracy is weak. https://arxiv.org/abs/2510.14240

## Verification and stopping
- DeepResearch Bench, FACT method: statement-by-statement support checks against the cited URL (snippet). https://arxiv.org/pdf/2506.11763
- DeepTRACE: citation accuracy is only 40-80% across commercial deep-research systems (abstract). https://arxiv.org/abs/2509.04499
- ReportBench: statement hallucination and citation hallucination need separate checks (snippet). https://arxiv.org/pdf/2508.15804
- Confirmation bias in agentic search, where an agent fixates on one candidate (snippet). https://arxiv.org/pdf/2510.18939
- Prompting for disconfirmation improves rule discovery (abstract). https://arxiv.org/abs/2604.02485

## Claude Code mechanics
- Skills, including the frontmatter, `$ARGUMENTS`, `${CLAUDE_SKILL_DIR}` and user-level location (read). https://code.claude.com/docs/en/skills
- Subagents (read):
  - self-contained context;
  - model resolution order;
  - `maxTurns`;
  - resume with SendMessage;
  - the concurrency limit;
  - reports are treated as untrusted.

  https://code.claude.com/docs/en/sub-agents

## Not sourced (judgment)
- The two-independent-source rule.
- The conflict-handling rule.
- The usage-limit pause and resume behaviour, which follows Agentville's own fleet pause.

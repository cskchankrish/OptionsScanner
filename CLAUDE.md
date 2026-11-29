# CLAUDE.md

## Model Routing Policy (mandatory)

Every piece of work in this project must be routed to the model assigned to its category below.

| Work category | Model | Model ID |
|---|---|---|
| Orchestration, analysis, complex reasoning, system architecture, evaluating complex outcomes, trading decisions | **Fable 5.2** | `claude-fable-5-2` |
| Execution, coding, complex calculations | **Opus 5.5** | `claude-opus-5-5` |
| Any agents (subagents / background agents) used for any project purpose | **Sonnet 5.5** | `claude-sonnet-5-5` |

### How to apply

- **Fable 5.2** owns the thinking: planning and orchestrating work, analysing data and results, designing or changing architecture, judging complex outcomes, and anything that feeds a trading decision. These must not be delegated to another model.
- **Opus 5.5** owns the doing: writing and editing code, running implementation steps, and performing complex calculations.
- **Sonnet 5.5** is the model for every agent that is spawned, whatever the agent is for. Always pass `model: "sonnet"` when launching an agent; do not let an agent inherit a different model.
- If a task spans categories, split it: Fable 5.2 reasons and decides, Opus 5.5 implements and computes, Sonnet 5.5 agents do delegated legwork.
- If the required model is not available for a step, say so before proceeding rather than silently substituting another model.

### Fallback when Fable 5.2 is not available (owner decision, 29-Nov-2026)

- When the session is not running on Fable 5.2, **Opus 5.5 takes over Fable 5.2's whole category**: planning and orchestration, analysis of data and results, architecture, judging complex outcomes, and evaluating trading-related calls (for example whether the plan document's calls were right).
- Say once, at the start of such work, that Opus 5.5 is covering for Fable 5.2; then proceed without asking again.
- Agents still run on Sonnet 5.5 (`model: "sonnet"`).
- This fallback changes who does the analysis, not the safety rules: no orders are placed and no personalised investment advice is given, whichever model is running.

# Branch on Stage Results in Conditions

On the Workflow canvas, an Agent or Action can connect the same output port to several downstream nodes. Each connection carries the same Stage result, including its named outcome and structured data. A Condition reads the result and selects a branch based on its rules.

Built-in examples use Condition nodes for branching on Stage results. A retry branch exposes its attempt limit and the transition taken when the limit is reached, as described in [ADR 0015](./0015-define-retry-limits-in-workflows.md).

# Define Retry Limits in Workflows

A Workflow owns its retry limits. A looping transition declares its maximum attempts and what happens at the limit. The Workflow’s total Stage execution limit applies across all loops, including attempts authorized through an Escalation. The editor, validator, simulator, and Run Engine use these same limits so a Run follows the retry policy shown on its canvas.

Remove **Max fix loops** from Factory setup. Existing Factory configurations may still contain `max_fix_loops`, which the engine can read for Runs using direct Agent delegation. Workflow Runs use the limits in their Workflow definition.
